/**
 * Append-only, hash-chained audit log.
 *
 * Unlike the older best-effort `app.audit_logs`, this write is part of the
 * caller's transaction. If the audit row can't be written, the business change
 * rolls back with it. That's the rule for anything that touches money or
 * people data.
 *
 * The chain is built by the DB trigger `core.audit_events_chain()`:
 *   hash = sha256(jsonb_build_array(seq, prev_hash, occurred_at, …fields)::text)
 * Updates, deletes and truncates are blocked by triggers. `verifyAuditChain()`
 * recomputes the chain in SQL and reports the first broken link.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { AuditAnchors, AuditEvents } from "../db/schema";
import type { DbOrTx } from "../db/types";
import type { Actor, RequestContext } from "../actor";
import { redact } from "./redact";

export interface AuditEventInput {
  actor: Actor;
  /** Owning module, e.g. "core", "finance", "hr". */
  module: string;
  /** Dotted verb, e.g. "role.assigned", "payment_batch.released". */
  action: string;
  resource?: { type: string; id: string };
  before?: unknown;
  after?: unknown;
  metadata?: unknown;
  reason?: string;
  request?: RequestContext;
}

export interface RecordedAuditEvent {
  id: string;
  seq: number;
  hash: string;
}

const ACTION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export async function recordAuditEvent(
  db: DbOrTx,
  input: AuditEventInput,
): Promise<RecordedAuditEvent> {
  if (!ACTION_PATTERN.test(input.action)) {
    throw new Error(
      `Audit action "${input.action}" must be dotted lower_snake_case, e.g. "role.assigned"`,
    );
  }

  const actor = input.actor;
  const [row] = await db
    .insert(AuditEvents)
    .values({
      actorType: actor.type,
      actorId: actor.type === "USER" ? actor.constituentId : null,
      actorLabel: actor.type === "USER" ? (actor.email ?? null) : actor.name,
      module: input.module,
      action: input.action,
      resourceType: input.resource?.type ?? null,
      resourceId: input.resource?.id ?? null,
      before: input.before === undefined ? null : redact(input.before),
      after: input.after === undefined ? null : redact(input.after),
      metadata: input.metadata === undefined ? null : redact(input.metadata),
      reason: input.reason ?? null,
      ip: input.request?.ip ?? null,
      userAgent: input.request?.userAgent ?? null,
      requestId: input.request?.requestId ?? null,
    })
    .returning({
      id: AuditEvents.id,
      seq: AuditEvents.seq,
      hash: AuditEvents.hash,
    });

  return row;
}

export interface ChainVerification {
  ok: boolean;
  checked: number;
  lastSeq: number | null;
  lastHash: string | null;
  firstBadSeq: number | null;
  reason: string | null;
}

/** Recomputes the hash chain for seq in [fromSeq, toSeq] (inclusive). */
export async function verifyAuditChain(
  fromSeq = 1,
  toSeq: number | null = null,
  db: DbOrTx = dbClient.db,
): Promise<ChainVerification> {
  const result = await db.execute<{
    ok: boolean;
    checked: string;
    last_seq: string | null;
    last_hash: string | null;
    first_bad_seq: string | null;
    reason: string | null;
  }>(sql`SELECT * FROM core.verify_audit_chain(${fromSeq}::bigint, ${toSeq}::bigint)`);

  const r = result[0];
  return {
    ok: r.ok,
    checked: Number(r.checked),
    lastSeq: r.last_seq === null ? null : Number(r.last_seq),
    lastHash: r.last_hash,
    firstBadSeq: r.first_bad_seq === null ? null : Number(r.first_bad_seq),
    reason: r.reason,
  };
}

/**
 * Incremental verification from the last anchor. A passing run writes a new
 * anchor (seq + hash). Ship that hash off-site (Blob immutable storage or an
 * email to the Board Treasurer) so tampering is detectable even by a DB
 * superuser who could disable the triggers.
 */
export async function verifySinceLastAnchor(): Promise<ChainVerification> {
  const db = dbClient.db;
  const [last] = await db
    .select()
    .from(AuditAnchors)
    .orderBy(desc(AuditAnchors.seq))
    .limit(1);

  const from = last ? last.seq + 1 : 1;
  const verification = await verifyAuditChain(from, null, db);

  // An anchor's hash must still match the chain row it points at.
  if (verification.ok && last) {
    const check = await db.execute<{ hash: string }>(
      sql`SELECT hash FROM core.audit_events WHERE seq = ${last.seq}`,
    );
    if (check[0]?.hash !== last.hash) {
      return {
        ...verification,
        ok: false,
        firstBadSeq: last.seq,
        reason: "anchored hash no longer matches the chain",
      };
    }
  }

  if (verification.ok && verification.checked > 0 && verification.lastSeq) {
    await db.insert(AuditAnchors).values({
      seq: verification.lastSeq,
      hash: verification.lastHash ?? "",
      checkedFrom: from,
    });
  }
  return verification;
}

/**
 * The most recent audit events for one resource, newest first (e.g. why a
 * document was withdrawn). Read-only; for module screens that show history.
 */
export async function latestAuditEvents(
  filter: { module: string; resourceType: string; resourceIds: string[]; actions: string[] },
  db: DbOrTx = dbClient.db,
): Promise<(typeof AuditEvents.$inferSelect)[]> {
  if (filter.resourceIds.length === 0 || filter.actions.length === 0) return [];
  return db
    .select()
    .from(AuditEvents)
    .where(
      and(
        eq(AuditEvents.module, filter.module),
        eq(AuditEvents.resourceType, filter.resourceType),
        inArray(AuditEvents.resourceId, filter.resourceIds),
        inArray(AuditEvents.action, filter.actions),
      ),
    )
    .orderBy(desc(AuditEvents.seq))
    .limit(500);
}

/** One module's audit log, newest first (for that module's audit screen). */
export async function moduleAuditEvents(module: string, limit = 500, db: DbOrTx = dbClient.db): Promise<(typeof AuditEvents.$inferSelect)[]> {
  return db.select().from(AuditEvents).where(eq(AuditEvents.module, module)).orderBy(desc(AuditEvents.seq)).limit(Math.min(Math.max(limit, 1), 500));
}
