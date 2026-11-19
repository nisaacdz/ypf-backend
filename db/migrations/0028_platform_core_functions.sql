-- Platform core: triggers, SQL functions, constraints and seed rows that
-- Drizzle can't express. Pairs with 0027_platform_core.sql.
-- See modules/core/README.md for what each piece guarantees.

-- ─── Integrity constraints ──────────────────────────────────────────────────
ALTER TABLE "core"."idempotency_keys"
  ADD CONSTRAINT "idempotency_keys_status_check"
  CHECK (status IN ('IN_PROGRESS', 'COMPLETED'));
--> statement-breakpoint
ALTER TABLE "core"."audit_events"
  ADD CONSTRAINT "audit_events_actor_type_check"
  CHECK (actor_type IN ('USER', 'SYSTEM'));
--> statement-breakpoint
ALTER TABLE "core"."role_assignments"
  ADD CONSTRAINT "role_assignments_scope_shape_check"
  CHECK ((scope_type = 'global') = (scope_id IS NULL));
--> statement-breakpoint
ALTER TABLE "core"."role_assignments"
  ADD CONSTRAINT "role_assignments_validity_check"
  CHECK (valid_until IS NULL OR valid_until > valid_from);
--> statement-breakpoint
ALTER TABLE "core"."audit_chain_head"
  ADD CONSTRAINT "audit_chain_head_singleton_check" CHECK (id = 1);
--> statement-breakpoint

-- ─── Audit chain ────────────────────────────────────────────────────────────
-- Genesis: the first event's prev_hash is 64 zeros.
INSERT INTO "core"."audit_chain_head" (id, last_seq, last_hash)
VALUES (1, 0, repeat('0', 64))
ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint

-- Canonical text that each row's hash covers. jsonb text output is
-- deterministic, and jsonb_build_array escapes every field unambiguously.
CREATE OR REPLACE FUNCTION core.audit_event_payload(e core.audit_events)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT jsonb_build_array(
    e.seq,
    e.prev_hash,
    to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    e.id,
    e.actor_id,
    e.actor_type,
    e.actor_label,
    e.module,
    e.action,
    e.resource_type,
    e.resource_id,
    e.before,
    e.after,
    e.metadata,
    e.reason,
    e.ip,
    e.user_agent,
    e.request_id
  )::text
$$;
--> statement-breakpoint

-- Assigns seq / prev_hash / occurred_at / hash. The head row is locked FOR
-- UPDATE, so inserts are strictly ordered. Under REPEATABLE READ or
-- SERIALIZABLE, a concurrent insert raises a serialization failure (the caller
-- retries) instead of forking the chain.
CREATE OR REPLACE FUNCTION core.audit_events_chain()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  h_seq  bigint;
  h_hash text;
BEGIN
  SELECT h.last_seq, h.last_hash INTO h_seq, h_hash
  FROM core.audit_chain_head h
  WHERE h.id = 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'AUDIT_CHAIN_HEAD_MISSING';
  END IF;

  NEW.seq         := h_seq + 1;
  NEW.prev_hash   := h_hash;
  NEW.occurred_at := clock_timestamp();
  NEW.hash        := encode(sha256(convert_to(core.audit_event_payload(NEW), 'UTF8')), 'hex');

  UPDATE core.audit_chain_head
     SET last_seq = NEW.seq, last_hash = NEW.hash
   WHERE id = 1;

  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER audit_events_chain
BEFORE INSERT ON core.audit_events
FOR EACH ROW EXECUTE FUNCTION core.audit_events_chain();
--> statement-breakpoint

-- Append-only: no UPDATE, DELETE or TRUNCATE, for anyone (including the app
-- role). Disabling these triggers needs table ownership, and the periodic
-- verification plus off-site anchors detect any tampering that does happen.
CREATE OR REPLACE FUNCTION core.audit_events_block_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'AUDIT_EVENTS_APPEND_ONLY: % on core.audit_events is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER audit_events_no_update_delete
BEFORE UPDATE OR DELETE ON core.audit_events
FOR EACH ROW EXECUTE FUNCTION core.audit_events_block_mutation();
--> statement-breakpoint
CREATE TRIGGER audit_events_no_truncate
BEFORE TRUNCATE ON core.audit_events
FOR EACH STATEMENT EXECUTE FUNCTION core.audit_events_block_mutation();
--> statement-breakpoint

-- The head may only change from inside the chain trigger (trigger depth ≥ 2).
CREATE OR REPLACE FUNCTION core.audit_chain_head_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'AUDIT_CHAIN_HEAD_PROTECTED: % on core.audit_chain_head is not allowed', TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER audit_chain_head_guard
BEFORE UPDATE OR DELETE ON core.audit_chain_head
FOR EACH ROW EXECUTE FUNCTION core.audit_chain_head_guard();
--> statement-breakpoint
CREATE TRIGGER audit_chain_head_no_truncate
BEFORE TRUNCATE ON core.audit_chain_head
FOR EACH STATEMENT EXECUTE FUNCTION core.audit_events_block_mutation();
--> statement-breakpoint

-- Recomputes the chain over [p_from, p_to] and reports the first problem.
CREATE OR REPLACE FUNCTION core.verify_audit_chain(p_from bigint DEFAULT 1, p_to bigint DEFAULT NULL)
RETURNS TABLE (
  ok            boolean,
  checked       bigint,
  last_seq      bigint,
  last_hash     text,
  first_bad_seq bigint,
  reason        text
)
LANGUAGE plpgsql
STABLE
AS $$
#variable_conflict use_column
DECLARE
  r             core.audit_events;
  expected_prev text;
  expected_seq  bigint := p_from;
  n             bigint := 0;
  v_last_seq    bigint := NULL;
  v_last_hash   text   := NULL;
  head_seq      bigint;
BEGIN
  IF p_from IS NULL OR p_from < 1 THEN
    RAISE EXCEPTION 'p_from must be >= 1';
  END IF;

  IF p_from = 1 THEN
    expected_prev := repeat('0', 64);
  ELSE
    SELECT e.hash INTO expected_prev FROM core.audit_events e WHERE e.seq = p_from - 1;
    IF NOT FOUND THEN
      RETURN QUERY SELECT false, 0::bigint, NULL::bigint, NULL::text, p_from - 1, 'predecessor row is missing';
      RETURN;
    END IF;
  END IF;

  FOR r IN
    SELECT * FROM core.audit_events e
    WHERE e.seq >= p_from AND (p_to IS NULL OR e.seq <= p_to)
    ORDER BY e.seq
  LOOP
    IF r.seq <> expected_seq THEN
      RETURN QUERY SELECT false, n, v_last_seq, v_last_hash, expected_seq, 'row is missing (gap in sequence)';
      RETURN;
    END IF;
    IF r.prev_hash <> expected_prev THEN
      RETURN QUERY SELECT false, n, v_last_seq, v_last_hash, r.seq, 'prev_hash does not match the previous row';
      RETURN;
    END IF;
    IF r.hash <> encode(sha256(convert_to(core.audit_event_payload(r), 'UTF8')), 'hex') THEN
      RETURN QUERY SELECT false, n, v_last_seq, v_last_hash, r.seq, 'row contents changed (hash mismatch)';
      RETURN;
    END IF;

    n             := n + 1;
    expected_prev := r.hash;
    expected_seq  := r.seq + 1;
    v_last_seq    := r.seq;
    v_last_hash   := r.hash;
  END LOOP;

  -- Open-ended checks must reach the head; rows deleted from the tail show up here.
  IF p_to IS NULL THEN
    SELECT h.last_seq INTO head_seq FROM core.audit_chain_head h WHERE h.id = 1;
    IF head_seq IS DISTINCT FROM COALESCE(v_last_seq, p_from - 1) THEN
      RETURN QUERY SELECT false, n, v_last_seq, v_last_hash, COALESCE(v_last_seq, p_from - 1) + 1,
        'chain head is ahead of the last row (rows removed from the end)';
      RETURN;
    END IF;
  END IF;

  RETURN QUERY SELECT true, n, v_last_seq, v_last_hash, NULL::bigint, NULL::text;
END
$$;
--> statement-breakpoint

-- ─── Row-level security helpers ─────────────────────────────────────────────
-- Set per transaction by modules/core/db/context.ts (set_config(..., true)).
-- With no context set, has_scope() returns false: deny by default.
CREATE OR REPLACE FUNCTION core.current_actor_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.actor_id', true), '')::uuid
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION core.has_scope(p_type text, p_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    (
      SELECT bool_or(
        s->>'type' = 'global'
        OR (p_id IS NOT NULL AND s->>'type' = p_type AND s->>'id' = p_id::text)
      )
      FROM jsonb_array_elements(
        COALESCE(NULLIF(current_setting('app.scopes', true), ''), '[]')::jsonb
      ) AS s
    ),
    false
  )
$$;
