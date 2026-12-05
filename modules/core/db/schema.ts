/**
 * Platform-core tables. They live in the existing `core` Postgres schema next
 * to the identity tables (constituents, chapters…) because every module
 * depends on them.
 *
 * Relative imports on purpose: drizzle-kit loads this file directly and does
 * not resolve the `@/` alias.
 *
 * Triggers, SQL functions and seed rows that Drizzle can't express live in the
 * hand-written migration `0030_platform_core_functions.sql`.
 */
import { sql } from "drizzle-orm";
import {
  boolean,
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

// ─── Role-change requests (two-person rule for app roles) ───────────────────
//
// An app lead (holder of `<module>.roles.request`) asks to grant or remove one
// of their app's roles; someone with `core.roles.approve` (the UMS super
// admin) decides. Approval performs the grant/revoke in the same transaction.
export const RoleRequests = core.table(
  "role_requests",
  {
    id: uuid().defaultRandom().primaryKey(),
    constituentId: uuid("constituent_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    /** GRANT or REVOKE (CHECK constraint in the migration). */
    action: text().notNull(),
    role: text().notNull(),
    /** The role's module (the part before the dot); used to scope who sees what. */
    module: text().notNull(),
    scopeType: text("scope_type").notNull().default("global"),
    scopeId: uuid("scope_id"),
    attributes: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true }),
    /** For REVOKE: the assignment to end. */
    assignmentId: uuid("assignment_id").references(() => RoleAssignments.id, {
      onDelete: "set null",
    }),
    reason: text().notNull(),
    /** PENDING → APPROVED | DECLINED | CANCELLED (CHECK constraint in the migration). */
    status: text().notNull().default("PENDING"),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => Constituents.id, { onDelete: "restrict" }),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    decidedBy: uuid("decided_by").references(() => Constituents.id, {
      onDelete: "set null",
    }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionComment: text("decision_comment"),
    /** For an approved GRANT: the assignment that was created. */
    resultAssignmentId: uuid("result_assignment_id").references(() => RoleAssignments.id, {
      onDelete: "set null",
    }),
  },
  (t) => [
    index("role_requests_status_idx").on(t.status, t.requestedAt),
    index("role_requests_constituent_idx").on(t.constituentId),
    // One open request per person, role, scope and action.
    uniqueIndex("role_requests_pending_unique")
      .on(
        t.constituentId,
        t.role,
        t.action,
        t.scopeType,
        sql`coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
      )
      .where(sql`status = 'PENDING'`),
  ],
);

// ─── Sessions (server-side, revocable) ──────────────────────────────────────
//
// Each login creates a row; its id rides in the access token as `sid`.
// Revoking the row ends the session on every app within the cache TTL
// (seconds). The assurance level (AAL) is computed from mfa_verified_at and
// idle time, never stored in the token, so step-up doesn't need a new token.
export const AuthSessions = core.table(
  "auth_sessions",
  {
    id: uuid().defaultRandom().primaryKey(),
    constituentId: uuid("constituent_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // Sliding expiry (moves with token refresh), capped by maxExpiresAt.
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    maxExpiresAt: timestamp("max_expires_at", { withTimezone: true }).notNull(),
    mfaVerifiedAt: timestamp("mfa_verified_at", { withTimezone: true }),
    mfaMethod: text("mfa_method"), // TOTP | RECOVERY_CODE
    // When the approval PIN was last entered in this session. Covers one
    // action (cleared once it's used) and only for a short time.
    approvalPinAt: timestamp("approval_pin_at", { withTimezone: true }),
    ip: text(),
    userAgent: text("user_agent"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokeReason: text("revoke_reason"),
  },
  (t) => [
    index("auth_sessions_constituent_idx")
      .on(t.constituentId)
      .where(sql`revoked_at IS NULL`),
    index("auth_sessions_expires_idx").on(t.expiresAt),
  ],
);

// ─── Approval PIN ───────────────────────────────────────────────────────────
// A personal 4- or 6-digit PIN that confirms approvals and money movements
// (like a mobile-money PIN). Stored as a salted scrypt hash, itself
// field-encrypted, so a copy of the database alone can't be used to guess it.
export const ApprovalPins = core.table("approval_pins", {
  constituentId: uuid("constituent_id")
    .primaryKey()
    .references(() => Constituents.id, { onDelete: "cascade" }),
  pinHashEnc: text("pin_hash_enc").notNull(),
  length: integer().notNull(),
  setAt: timestamp("set_at", { withTimezone: true }).defaultNow().notNull(),
  failedAttempts: integer("failed_attempts").default(0).notNull(),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
});

// ─── MFA ────────────────────────────────────────────────────────────────────
export const MfaFactors = core.table(
  "mfa_factors",
  {
    id: uuid().defaultRandom().primaryKey(),
    constituentId: uuid("constituent_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    type: text().notNull(), // TOTP (WEBAUTHN later)
    label: text().notNull(),
    // Envelope-encrypted with context "core.mfa_factors.secret".
    secretEnc: text("secret_enc").notNull(),
    // Highest TOTP time-step accepted; blocks replay of a used code.
    lastUsedStep: bigint("last_used_step", { mode: "number" }),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("mfa_factors_constituent_idx")
      .on(t.constituentId)
      .where(sql`disabled_at IS NULL`),
  ],
);

export const MfaRecoveryCodes = core.table(
  "mfa_recovery_codes",
  {
    id: uuid().defaultRandom().primaryKey(),
    constituentId: uuid("constituent_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    // Keyed hash (blind index) of the normalised code; plaintext never stored.
    codeHash: text("code_hash").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("mfa_recovery_codes_hash_unique").on(t.constituentId, t.codeHash),
  ],
);

/** Per-person MFA failure counter, so lockout survives new sessions. */
export const MfaAttemptState = core.table("mfa_attempt_state", {
  constituentId: uuid("constituent_id")
    .primaryKey()
    .references(() => Constituents.id, { onDelete: "cascade" }),
  failedAttempts: integer("failed_attempts").default(0).notNull(),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

// ─── Workflow / approval engine ─────────────────────────────────────────────
//
// Approval policies (the Delegation-of-Authority matrix) are versioned data.
// A submission freezes the policy version, the facts it was judged on
// (amount, scope, creator…) and the resulting chain of steps, so later
// policy edits never change in-flight approvals.
export const ApprovalPolicies = core.table(
  "approval_policies",
  {
    id: uuid().defaultRandom().primaryKey(),
    docType: text("doc_type").notNull(),
    version: integer().notNull(),
    rules: jsonb().notNull(),
    status: text().notNull(), // DRAFT | ACTIVE | RETIRED
    note: text(),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    activatedBy: uuid("activated_by").references(() => Constituents.id, { onDelete: "set null" }),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("approval_policies_version_unique").on(t.docType, t.version),
    uniqueIndex("approval_policies_one_active")
      .on(t.docType)
      .where(sql`status = 'ACTIVE'`),
  ],
);

export const WorkflowInstances = core.table(
  "workflow_instances",
  {
    id: uuid().defaultRandom().primaryKey(),
    docType: text("doc_type").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id").notNull(),
    policyId: uuid("policy_id")
      .notNull()
      .references(() => ApprovalPolicies.id, { onDelete: "restrict" }),
    facts: jsonb().$type<Record<string, unknown>>().notNull(),
    factsHash: text("facts_hash").notNull(),
    // PENDING | APPROVED | REJECTED | RETURNED | CANCELLED | INVALIDATED
    status: text().notNull(),
    currentStep: integer("current_step").notNull().default(0),
    submittedBy: uuid("submitted_by").notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    outcomeReason: text("outcome_reason"),
  },
  (t) => [
    uniqueIndex("workflow_instances_one_pending")
      .on(t.docType, t.resourceId)
      .where(sql`status = 'PENDING'`),
    index("workflow_instances_resource_idx").on(t.resourceType, t.resourceId),
    index("workflow_instances_submitter_idx").on(t.submittedBy, t.submittedAt),
  ],
);

export const WorkflowSteps = core.table(
  "workflow_steps",
  {
    id: uuid().defaultRandom().primaryKey(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => WorkflowInstances.id, { onDelete: "cascade" }),
    stepIndex: integer("step_index").notNull(),
    name: text().notNull(),
    permission: text().notNull(),
    scopeType: text("scope_type").notNull(),
    scopeId: uuid("scope_id"),
    minApprovers: integer("min_approvers").notNull().default(1),
    requireStepUp: boolean("require_step_up").notNull().default(false),
    slaHours: integer("sla_hours"),
    // WAITING | ACTIVE | APPROVED | REJECTED | RETURNED | CANCELLED
    status: text().notNull(),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    dueAt: timestamp("due_at", { withTimezone: true }),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("workflow_steps_order_unique").on(t.instanceId, t.stepIndex),
    index("workflow_steps_active_idx")
      .on(t.permission, t.status)
      .where(sql`status = 'ACTIVE'`),
    index("workflow_steps_due_idx")
      .on(t.dueAt)
      .where(sql`status = 'ACTIVE' AND escalated_at IS NULL`),
  ],
);

export const WorkflowDecisions = core.table(
  "workflow_decisions",
  {
    id: uuid().defaultRandom().primaryKey(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => WorkflowInstances.id, { onDelete: "cascade" }),
    stepId: uuid("step_id")
      .notNull()
      .references(() => WorkflowSteps.id, { onDelete: "cascade" }),
    decidedBy: uuid("decided_by").notNull(),
    // Set when a delegate acted for someone who is away.
    onBehalfOf: uuid("on_behalf_of"),
    decision: text().notNull(), // APPROVE | REJECT | RETURN
    comment: text(),
    decidedAt: timestamp("decided_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    // Segregation of duties in the database: one decision per person per request.
    uniqueIndex("workflow_decisions_one_per_person").on(t.instanceId, t.decidedBy),
  ],
);

export const ApprovalDelegations = core.table(
  "approval_delegations",
  {
    id: uuid().defaultRandom().primaryKey(),
    delegatorId: uuid("delegator_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    delegateId: uuid("delegate_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    // null = every approval permission the delegator holds
    permission: text(),
    validFrom: timestamp("valid_from", { withTimezone: true }).defaultNow().notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true }).notNull(),
    reason: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("approval_delegations_delegate_idx")
      .on(t.delegateId)
      .where(sql`revoked_at IS NULL`),
  ],
);

// ─── AI gateway ─────────────────────────────────────────────────────────────
//
// One row per AI call (or tool loop): who asked, which prompt version, what
// it cost, what came back (already redacted) and how the person rated it.
// Used for audit, cost caps, quality review and evals.
export const AiInteractions = core.table(
  "ai_interactions",
  {
    id: uuid().defaultRandom().primaryKey(),
    feature: text().notNull(),
    promptId: text("prompt_id").notNull(),
    promptVersion: integer("prompt_version").notNull(),
    provider: text().notNull(),
    model: text(),
    actorId: uuid("actor_id"),
    actorType: text("actor_type").notNull(),
    // OK | REFUSED | TRUNCATED | INVALID_OUTPUT | UNGROUNDED | BLOCKED | ERROR
    status: text().notNull(),
    stopReason: text("stop_reason"),
    inputHash: text("input_hash"),
    redactions: jsonb().$type<Record<string, number>>(),
    injectionSignals: jsonb("injection_signals"),
    toolCalls: jsonb("tool_calls"),
    output: jsonb(),
    ungrounded: jsonb(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    latencyMs: integer("latency_ms"),
    error: text(),
    feedbackRating: integer("feedback_rating"),
    feedbackComment: text("feedback_comment"),
    feedbackAt: timestamp("feedback_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("ai_interactions_actor_day_idx").on(t.actorId, t.createdAt),
    index("ai_interactions_feature_idx").on(t.feature, t.createdAt),
    index("ai_interactions_review_idx")
      .on(t.createdAt)
      .where(sql`feedback_rating = -1 OR status <> 'OK'`),
  ],
);

/** Admin on/off switch per AI feature (absent row = the feature's default). */
export const AiFeatureSettings = core.table("ai_feature_settings", {
  feature: text().primaryKey(),
  enabled: boolean().notNull(),
  updatedBy: uuid("updated_by").references(() => Constituents.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  reason: text(),
});

// ─── Legal entities (shared by Finance and HR) ──────────────────────────────
// One row per registered organisation YPF operates through (v1: YPF Ghana).
export const LegalEntities = core.table("legal_entities", {
  id: uuid().defaultRandom().primaryKey(),
  // Short code used in document numbers, e.g. "GH" → JE-GH-2027-000001
  code: text().notNull().unique(),
  name: text().notNull(),
  country: text().notNull(), // ISO 3166-1 alpha-2
  baseCurrency: text("base_currency").notNull(), // ISO 4217
  timezone: text().notNull(),
  fiscalYearStartMonth: integer("fiscal_year_start_month").notNull().default(1),
  active: boolean().notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
