/**
 * Platform-core tables. They live in the existing `core` Postgres schema next
 * to the identity tables (constituents, chapters…) because every module
 * depends on them.
 *
 * Relative imports on purpose: drizzle-kit loads this file directly and does
 * not resolve the `@/` alias.
 *
 * Triggers, SQL functions and seed rows that Drizzle can't express live in the
 * hand-written migration `0028_platform_core_functions.sql`.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  index,
  integer,
  jsonb,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { core, Constituents } from "../../../db/schema/core";

// ─── Audit log (append-only, hash-chained) ──────────────────────────────────
//
// `seq`, `prev_hash`, `hash` and `occurred_at` are always overwritten by the
// BEFORE INSERT trigger `core.audit_events_chain()`. The $defaultFn values
// below exist only to satisfy Drizzle's insert typing.
export const AuditEvents = core.table(
  "audit_events",
  {
    seq: bigint("seq", { mode: "number" })
      .primaryKey()
      .$defaultFn(() => 0),
    id: uuid().defaultRandom().notNull().unique(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // No FK: audit rows must outlive the people and records they describe.
    actorId: uuid("actor_id"),
    actorType: text("actor_type").notNull(), // USER | SYSTEM
    actorLabel: text("actor_label"), // email for users, job name for system
    module: text().notNull(),
    action: text().notNull(),
    resourceType: text("resource_type"),
    resourceId: text("resource_id"),
    before: jsonb(),
    after: jsonb(),
    metadata: jsonb(),
    reason: text(),
    ip: text(),
    userAgent: text("user_agent"),
    requestId: text("request_id"),
    prevHash: text("prev_hash")
      .notNull()
      .$defaultFn(() => "pending"),
    hash: text()
      .notNull()
      .$defaultFn(() => "pending"),
  },
  (t) => [
    index("audit_events_module_action_idx").on(t.module, t.action, t.occurredAt),
    index("audit_events_resource_idx").on(t.resourceType, t.resourceId),
    index("audit_events_actor_idx").on(t.actorId, t.occurredAt),
  ],
);

/** Single-row table holding the tip of the audit chain (row-locked on insert). */
export const AuditChainHead = core.table("audit_chain_head", {
  id: integer().primaryKey(),
  lastSeq: bigint("last_seq", { mode: "number" }).notNull(),
  lastHash: text("last_hash").notNull(),
});

/** Results of periodic chain verification; the latest row is the checkpoint. */
export const AuditAnchors = core.table("audit_anchors", {
  id: uuid().defaultRandom().primaryKey(),
  seq: bigint("seq", { mode: "number" }).notNull(),
  hash: text().notNull(),
  checkedFrom: bigint("checked_from", { mode: "number" }).notNull(),
  verifiedAt: timestamp("verified_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

// ─── Transactional outbox ───────────────────────────────────────────────────
export const OutboxEvents = core.table(
  "outbox_events",
  {
    id: uuid().defaultRandom().primaryKey(),
    eventType: text("event_type").notNull(),
    aggregateType: text("aggregate_type"),
    aggregateId: text("aggregate_id"),
    payload: jsonb().notNull(),
    actorId: uuid("actor_id"),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    attempts: integer().default(0).notNull(),
    lastError: text("last_error"),
  },
  (t) => [
    index("outbox_events_unpublished_idx")
      .on(t.occurredAt)
      .where(sql`published_at IS NULL`),
    index("outbox_events_type_idx").on(t.eventType, t.occurredAt),
  ],
);

/** One row per (event, handler) that has run, so handlers apply exactly once. */
export const ProcessedEvents = core.table(
  "processed_events",
  {
    eventId: uuid("event_id")
      .notNull()
      .references(() => OutboxEvents.id, { onDelete: "cascade" }),
    handler: text().notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.handler] })],
);

// ─── Gap-free document numbers ──────────────────────────────────────────────
export const DocumentSequences = core.table(
  "document_sequences",
  {
    docType: text("doc_type").notNull(), // e.g. PV, JE, EMP
    scope: text().notNull(), // e.g. entity code "GH"
    period: text().notNull(), // e.g. "2027", or "-" for never-resetting
    lastValue: bigint("last_value", { mode: "number" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.docType, t.scope, t.period] })],
);

// ─── Idempotency keys ───────────────────────────────────────────────────────
export const IdempotencyKeys = core.table(
  "idempotency_keys",
  {
    actorKey: text("actor_key").notNull(),
    key: text().notNull(),
    method: text().notNull(),
    path: text().notNull(),
    requestHash: text("request_hash").notNull(),
    status: text().notNull(), // IN_PROGRESS | COMPLETED
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.actorKey, t.key] }),
    index("idempotency_keys_expires_idx").on(t.expiresAt),
  ],
);

// ─── Scoped role assignments (policy engine) ────────────────────────────────
export const RoleAssignments = core.table(
  "role_assignments",
  {
    id: uuid().defaultRandom().primaryKey(),
    constituentId: uuid("constituent_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    role: text().notNull(),
    scopeType: text("scope_type").notNull().default("global"),
    scopeId: uuid("scope_id"),
    // ABAC attributes, e.g. { approvalLimit: "20000.00", currency: "GHS" }
    attributes: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
    validFrom: timestamp("valid_from", { withTimezone: true })
      .defaultNow()
      .notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true }),
    grantedBy: uuid("granted_by").references(() => Constituents.id, {
      onDelete: "set null",
    }),
    reason: text(),
    sodOverrideReason: text("sod_override_reason"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => Constituents.id, {
      onDelete: "set null",
    }),
    revokeReason: text("revoke_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("role_assignments_constituent_idx")
      .on(t.constituentId)
      .where(sql`revoked_at IS NULL`),
    uniqueIndex("role_assignments_active_unique")
      .on(
        t.constituentId,
        t.role,
        t.scopeType,
        sql`coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
      )
      .where(sql`revoked_at IS NULL`),
  ],
);
