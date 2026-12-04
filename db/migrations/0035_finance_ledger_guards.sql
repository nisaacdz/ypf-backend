-- YPF Finance ledger: integrity rules enforced by the database itself.
-- Pairs with 0032_finance_ledger.sql. See modules/finance/README.md.

-- ─── Value constraints ──────────────────────────────────────────────────────
ALTER TABLE "fin"."journal_lines"
  ADD CONSTRAINT "journal_lines_one_side_check"
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0));
--> statement-breakpoint
ALTER TABLE "fin"."journal_entries"
  ADD CONSTRAINT "journal_entries_status_check"
  CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'POSTED', 'CANCELLED'));
--> statement-breakpoint
ALTER TABLE "fin"."journal_entries"
  ADD CONSTRAINT "journal_entries_type_check"
  CHECK (journal_type IN ('MANUAL', 'SYSTEM', 'REVERSAL', 'OPENING'));
--> statement-breakpoint
ALTER TABLE "fin"."journal_entries"
  ADD CONSTRAINT "journal_entries_posted_fields_check"
  CHECK (status <> 'POSTED' OR (number IS NOT NULL AND posted_at IS NOT NULL AND period_id IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "fin"."fiscal_periods"
  ADD CONSTRAINT "fiscal_periods_status_check"
  CHECK (status IN ('OPEN', 'SOFT_CLOSED', 'HARD_CLOSED'));
--> statement-breakpoint
ALTER TABLE "fin"."fiscal_periods"
  ADD CONSTRAINT "fiscal_periods_dates_check" CHECK (end_date >= start_date);
--> statement-breakpoint
ALTER TABLE "fin"."accounts"
  ADD CONSTRAINT "accounts_type_check"
  CHECK (type IN ('ASSET', 'LIABILITY', 'NET_ASSETS', 'REVENUE', 'EXPENSE'));
--> statement-breakpoint
ALTER TABLE "fin"."accounts"
  ADD CONSTRAINT "accounts_normal_balance_check" CHECK (normal_balance IN ('DEBIT', 'CREDIT'));
--> statement-breakpoint
ALTER TABLE "fin"."accounts"
  ADD CONSTRAINT "accounts_parent_fk" FOREIGN KEY ("parent_id") REFERENCES "fin"."accounts"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "fin"."funds"
  ADD CONSTRAINT "funds_restriction_check"
  CHECK (restriction IN ('UNRESTRICTED', 'TEMP_PURPOSE', 'TEMP_TIME', 'PERMANENT'));
--> statement-breakpoint
ALTER TABLE "fin"."journal_entries"
  ADD CONSTRAINT "journal_entries_reversal_of_fk" FOREIGN KEY ("reversal_of_id") REFERENCES "fin"."journal_entries"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "fin"."journal_entries"
  ADD CONSTRAINT "journal_entries_reversed_by_fk" FOREIGN KEY ("reversed_by_id") REFERENCES "fin"."journal_entries"("id") ON DELETE RESTRICT;
--> statement-breakpoint

-- ─── Journal entries ────────────────────────────────────────────────────────
-- * Entries are born DRAFT (their lines don't exist yet).
-- * Becoming POSTED requires a balanced entry with ≥ 2 lines on postable,
--   active accounts of the same entity, dated inside a period of that entity
--   that isn't HARD_CLOSED. The period row is share-locked so it can't close
--   underneath a posting.
-- * A posted entry is frozen. The only change ever allowed is marking it
--   reversed, once. Posted entries can't be deleted.
CREATE OR REPLACE FUNCTION fin.journal_entries_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  p_id       uuid;
  p_status   text;
  n_lines    integer;
  sum_debit  numeric;
  sum_credit numeric;
  bad_lines  integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'POSTED' THEN
      RAISE EXCEPTION 'POSTED_ENTRY_IMMUTABLE: posted journal % cannot be deleted', OLD.number
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'POSTED' THEN
      RAISE EXCEPTION 'JOURNAL_MUST_START_AS_DRAFT: insert the entry as DRAFT, add its lines, then post it';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF OLD.status = 'POSTED' THEN
    IF OLD.reversed_by_id IS NULL
       AND NEW.reversed_by_id IS NOT NULL
       AND (to_jsonb(NEW) - 'reversed_by_id' - 'reversed_at' - 'updated_at')
           = (to_jsonb(OLD) - 'reversed_by_id' - 'reversed_at' - 'updated_at') THEN
      RETURN NEW; -- the one permitted change: link the reversing entry
    END IF;
    RAISE EXCEPTION 'POSTED_ENTRY_IMMUTABLE: posted journal % cannot be changed; reverse it instead', OLD.number
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.status = 'POSTED' THEN
    SELECT p.id, p.status INTO p_id, p_status
      FROM fin.fiscal_periods p
     WHERE p.entity_id = NEW.entity_id
       AND NEW.posting_date BETWEEN p.start_date AND p.end_date
     FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NO_FISCAL_PERIOD: no fiscal period covers %', NEW.posting_date;
    END IF;
    IF p_status = 'HARD_CLOSED' THEN
      RAISE EXCEPTION 'PERIOD_CLOSED: the period covering % is closed', NEW.posting_date;
    END IF;
    NEW.period_id := p_id;

    SELECT count(*), coalesce(sum(l.debit), 0), coalesce(sum(l.credit), 0)
      INTO n_lines, sum_debit, sum_credit
      FROM fin.journal_lines l
     WHERE l.entry_id = NEW.id;
    IF n_lines < 2 THEN
      RAISE EXCEPTION 'UNBALANCED_ENTRY: a journal needs at least two lines (has %)', n_lines;
    END IF;
    IF sum_debit <> sum_credit THEN
      RAISE EXCEPTION 'UNBALANCED_ENTRY: debits % do not equal credits %', sum_debit, sum_credit;
    END IF;

    SELECT count(*) INTO bad_lines
      FROM fin.journal_lines l
      JOIN fin.accounts a ON a.id = l.account_id
     WHERE l.entry_id = NEW.id
       AND (NOT a.postable OR NOT a.active OR a.entity_id <> NEW.entity_id);
    IF bad_lines > 0 THEN
      RAISE EXCEPTION 'INVALID_ACCOUNT: % line(s) use header, inactive or other-entity accounts', bad_lines;
    END IF;
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_guard
BEFORE INSERT OR UPDATE OR DELETE ON fin.journal_entries
FOR EACH ROW EXECUTE FUNCTION fin.journal_entries_guard();
--> statement-breakpoint

-- ─── Journal lines: frozen once their entry is posted ───────────────────────
CREATE OR REPLACE FUNCTION fin.journal_lines_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  st text;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT status INTO st FROM fin.journal_entries WHERE id = OLD.entry_id;
    IF st = 'POSTED' THEN
      RAISE EXCEPTION 'POSTED_ENTRY_IMMUTABLE: lines of a posted journal cannot be changed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT status INTO st FROM fin.journal_entries WHERE id = NEW.entry_id;
    IF st = 'POSTED' THEN
      RAISE EXCEPTION 'POSTED_ENTRY_IMMUTABLE: lines cannot be added to a posted journal'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER journal_lines_guard
BEFORE INSERT OR UPDATE OR DELETE ON fin.journal_lines
FOR EACH ROW EXECUTE FUNCTION fin.journal_lines_guard();
--> statement-breakpoint
CREATE TRIGGER journal_lines_no_truncate
BEFORE TRUNCATE ON fin.journal_lines
FOR EACH STATEMENT EXECUTE FUNCTION core.audit_events_block_mutation();
--> statement-breakpoint
CREATE TRIGGER journal_entries_no_truncate
BEFORE TRUNCATE ON fin.journal_entries
FOR EACH STATEMENT EXECUTE FUNCTION core.audit_events_block_mutation();
--> statement-breakpoint

-- ─── Periods: hard close is final ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION fin.fiscal_periods_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FISCAL_PERIODS_PERMANENT: fiscal periods cannot be deleted';
  END IF;
  IF OLD.status = 'HARD_CLOSED' AND (to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'PERIOD_CLOSED: a hard-closed period cannot be changed or reopened';
  END IF;
  IF NEW.start_date IS DISTINCT FROM OLD.start_date OR NEW.end_date IS DISTINCT FROM OLD.end_date
     OR NEW.entity_id IS DISTINCT FROM OLD.entity_id THEN
    RAISE EXCEPTION 'FISCAL_PERIOD_DATES_FIXED: period dates cannot be changed';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER fiscal_periods_guard
BEFORE UPDATE OR DELETE ON fin.fiscal_periods
FOR EACH ROW EXECUTE FUNCTION fin.fiscal_periods_guard();
