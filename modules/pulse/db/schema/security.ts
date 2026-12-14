/**
 * YPF Pulse schema: security defence (signals, detection rules, alerts, blocks, policy, devices, access).
 * Tables are prefixed `Pulse`; see base.ts. Mirrors db/migrations/0075_pulse_security.sql.
 *
 * People are core.constituents (the one allowed foreign key). Signals and audit-style rows carry plain ids
 * so retention jobs never fight a foreign key.
 */
import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, jsonb, primaryKey, smallint, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { pulse } from "./base";

const at = (name: string) => timestamp(name, { withTimezone: true });
const person = (name: string) => uuid(name).references(() => Constituents.id, { onDelete: "set null" });

/** Raw security signals (sign-in failures, rate-limit hits, 404 bursts, webhook failures). Kept 90 days; no request bodies. */
export const PulseSignals = pulse.table(
  "signals",
  {
    id: uuid().defaultRandom().primaryKey(),
    at: at("at").defaultNow().notNull(),
    kind: text().notNull(),
    ip: text(),
    accountId: uuid("account_id"),
    identifier: text(),
    userAgent: text("user_agent"),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    index("idx_pulse_signals_kind_at").on(t.kind, t.at),
    index("idx_pulse_signals_ip_at").on(t.ip, t.at).where(sql`ip IS NOT NULL`),
    index("idx_pulse_signals_account_at").on(t.accountId, t.at).where(sql`account_id IS NOT NULL`),
  ],
);

/** Detection rules: the code defines the matcher, this row holds the mode and the tunable thresholds. */
export const PulseRules = pulse.table(
  "rules",
  {
    key: text().primaryKey(),
    title: text().notNull(),
    description: text().notNull(),
    severity: text().notNull(),
    mode: text().notNull().default("dry_run"),
    params: jsonb().$type<Record<string, number>>().notNull().default({}),
    autoActions: text("auto_actions").array().notNull().default(sql`'{}'`),
    available: boolean().notNull().default(true),
    unavailableReason: text("unavailable_reason"),
    updatedBy: person("updated_by"),
    updatedAt: at("updated_at").defaultNow().notNull(),
  },
  (t) => [
    check("pulse_rules_mode", sql`${t.mode} IN ('off','dry_run','alert','auto')`),
    check("pulse_rules_severity", sql`${t.severity} IN ('critical','high','medium','low')`),
  ],
);

/** A rule change asked for by one person and decided by another (never by the same person; automatic always needs two). */
export const PulseRuleChanges = pulse.table(
  "rule_changes",
  {
    id: uuid().defaultRandom().primaryKey(),
    ruleKey: text("rule_key").notNull().references(() => PulseRules.key, { onDelete: "cascade" }),
    fromMode: text("from_mode").notNull(),
    toMode: text("to_mode").notNull(),
    params: jsonb().$type<Record<string, number>>(),
    reason: text().notNull(),
    requestedBy: person("requested_by"),
    requestedAt: at("requested_at").defaultNow().notNull(),
    status: text().notNull().default("pending"),
    decidedBy: person("decided_by"),
    decidedAt: at("decided_at"),
    decisionNote: text("decision_note"),
    simulation: jsonb(),
  },
  (t) => [
    uniqueIndex("uq_pulse_rule_changes_pending").on(t.ruleKey).where(sql`status = 'pending'`),
    check("pulse_rule_changes_status", sql`${t.status} IN ('pending','applied','declined')`),
    check("pulse_rule_changes_mode", sql`${t.toMode} IN ('off','dry_run','alert','auto')`),
  ],
);

/** Every match of a rule that is not off, whatever its mode (this is the "would have" record). */
export const PulseRuleHits = pulse.table(
  "rule_hits",
  {
    id: uuid().defaultRandom().primaryKey(),
    ruleKey: text("rule_key").notNull(),
    at: at("at").defaultNow().notNull(),
    subject: text().notNull(),
    subjectKind: text("subject_kind").notNull(),
    summary: text().notNull(),
    modeAtHit: text("mode_at_hit").notNull(),
    wouldAct: text("would_act"),
    alertId: uuid("alert_id"),
    actionId: uuid("action_id"),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [index("idx_pulse_rule_hits_rule_at").on(t.ruleKey, t.at)],
);

/** Alerts from detection rules (security) and from health checks, credits and jobs (health). One open alert per dedupe key. */
export const PulseAlerts = pulse.table(
  "alerts",
  {
    id: uuid().defaultRandom().primaryKey(),
    kind: text().notNull(),
    alertKind: text("alert_kind").notNull().default("other"),
    ruleKey: text("rule_key"),
    dedupeKey: text("dedupe_key").notNull(),
    title: text().notNull(),
    severity: text().notNull(),
    status: text().notNull().default("new"),
    subject: text().notNull().default(""),
    subjectType: text("subject_type"),
    subjectId: text("subject_id"),
    serviceId: text("service_id"),
    count: integer().notNull().default(1),
    firstAt: at("first_at").defaultNow().notNull(),
    lastAt: at("last_at").defaultNow().notNull(),
    summary: text().notNull().default(""),
    runbook: text(),
    href: text(),
    ackBy: person("ack_by"),
    ackAt: at("ack_at"),
    verdict: text(),
    closedBy: person("closed_by"),
    closedAt: at("closed_at"),
    escalationLevel: integer("escalation_level").notNull().default(0),
    paged: uuid().array().notNull().default(sql`'{}'`),
    escalatedAt: at("escalated_at"),
    createdAt: at("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_pulse_alerts_open_dedupe").on(t.dedupeKey).where(sql`status <> 'closed'`),
    index("idx_pulse_alerts_status_last").on(t.status, t.lastAt),
    index("idx_pulse_alerts_rule").on(t.ruleKey, t.lastAt),
    check("pulse_alerts_kind", sql`${t.kind} IN ('security','health')`),
    check("pulse_alerts_severity", sql`${t.severity} IN ('critical','high','medium','low')`),
    check("pulse_alerts_status", sql`${t.status} IN ('new','acknowledged','closed')`),
    check("pulse_alerts_verdict", sql`${t.verdict} IS NULL OR ${t.verdict} IN ('true_positive','benign','false_positive')`),
  ],
);

export const PulseAlertNotes = pulse.table(
  "alert_notes",
  {
    id: uuid().defaultRandom().primaryKey(),
    alertId: uuid("alert_id").notNull().references(() => PulseAlerts.id, { onDelete: "cascade" }),
    at: at("at").defaultNow().notNull(),
    by: person("by"),
    text: text().notNull(),
  },
  (t) => [index("idx_pulse_alert_notes_alert").on(t.alertId, t.at)],
);

/**
 * Actions: automatic (three reversible kinds only), human and dry-run. An active ip_block row IS the deny-list
 * the API consults, so lifting a row lifts the block.
 */
export const PulseActions = pulse.table(
  "actions",
  {
    id: uuid().defaultRandom().primaryKey(),
    kind: text().notNull(),
    mode: text().notNull(),
    subject: text().notNull(),
    reason: text().notNull(),
    ruleKey: text("rule_key"),
    alertId: uuid("alert_id").references(() => PulseAlerts.id, { onDelete: "set null" }),
    actorId: person("actor_id"),
    startsAt: at("starts_at").defaultNow().notNull(),
    expiresAt: at("expires_at"),
    liftedBy: person("lifted_by"),
    liftedAt: at("lifted_at"),
    liftNote: text("lift_note"),
    createdAt: at("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_pulse_actions_active").on(t.kind, t.expiresAt).where(sql`lifted_at IS NULL`),
    index("idx_pulse_actions_subject").on(t.subject, t.startsAt),
    check("pulse_actions_mode", sql`${t.mode} IN ('auto','human','dry_run')`),
    check("pulse_actions_kind", sql`${t.kind} IN ('ip_block','signin_throttle','session_stepup','revoke_sessions','revoke_device','disable_account','payouts_freeze','maintenance')`),
    check("pulse_actions_auto_kinds", sql`${t.mode} = 'human' OR ${t.kind} IN ('ip_block','signin_throttle','session_stepup')`),
    check("pulse_actions_block_expiry", sql`${t.kind} <> 'ip_block' OR (${t.expiresAt} IS NOT NULL AND ${t.expiresAt} <= ${t.startsAt} + interval '7 days')`),
  ],
);

/** The single policy row (id is always 1): deadlines, automatic-blocking limits and the kill switch. */
export const PulsePolicy = pulse.table(
  "policy",
  {
    id: smallint().primaryKey().default(1),
    sla: jsonb().$type<Record<string, number>>().notNull(),
    killSwitch: boolean("kill_switch").notNull().default(false),
    killReason: text("kill_reason"),
    killChangedBy: person("kill_changed_by"),
    killChangedAt: at("kill_changed_at"),
    maxAccountLocks: integer("max_account_locks").notNull().default(3),
    maxBlockHours: integer("max_block_hours").notNull().default(24),
    maxAutoBlocksPerHour: integer("max_auto_blocks_per_hour").notNull().default(10),
    version: integer().notNull().default(1),
    changedBy: person("changed_by"),
    changedAt: at("changed_at").defaultNow().notNull(),
  },
  (t) => [check("pulse_policy_singleton", sql`${t.id} = 1`), check("pulse_policy_block_hours", sql`${t.maxBlockHours} BETWEEN 1 AND 24`)],
);

export const PulsePolicyVersions = pulse.table("policy_versions", {
  version: integer().primaryKey(),
  snapshot: jsonb().notNull(),
  reason: text().notNull(),
  changedBy: person("changed_by"),
  changedAt: at("changed_at").defaultNow().notNull(),
});

/** Addresses that are never blocked automatically or by hand (the office, a partner's fixed address). */
export const PulseAllowlist = pulse.table(
  "allowlist",
  {
    id: uuid().defaultRandom().primaryKey(),
    cidr: text().notNull(),
    label: text().notNull(),
    addedBy: person("added_by"),
    addedAt: at("added_at").defaultNow().notNull(),
    removedAt: at("removed_at"),
    removedBy: person("removed_by"),
  },
  (t) => [uniqueIndex("uq_pulse_allowlist_active").on(t.cidr).where(sql`removed_at IS NULL`)],
);

/** Staff devices, registered from each person's own YPF app. */
export const PulseDevices = pulse.table(
  "devices",
  {
    id: uuid().defaultRandom().primaryKey(),
    ownerId: uuid("owner_id").notNull().references(() => Constituents.id, { onDelete: "cascade" }),
    name: text().notNull(),
    kind: text().notNull(),
    os: text().notNull(),
    osVersion: text("os_version").notNull().default(""),
    ownership: text().notNull().default("personal"),
    apps: text().array().notNull().default(sql`'{}'`),
    userAgent: text("user_agent"),
    lastIp: text("last_ip"),
    addedAt: at("added_at").defaultNow().notNull(),
    lastSeenAt: at("last_seen_at").defaultNow().notNull(),
    lostAt: at("lost_at"),
    lostBy: person("lost_by"),
    lostReason: text("lost_reason"),
    removedAt: at("removed_at"),
    lastRemindedAt: at("last_reminded_at"),
  },
  (t) => [
    index("idx_pulse_devices_owner").on(t.ownerId),
    check("pulse_devices_kind", sql`${t.kind} IN ('laptop','phone','tablet')`),
    check("pulse_devices_ownership", sql`${t.ownership} IN ('ypf','personal')`),
  ],
);

export const PulseDeviceChecks = pulse.table(
  "device_checks",
  {
    id: uuid().defaultRandom().primaryKey(),
    deviceId: uuid("device_id").notNull().references(() => PulseDevices.id, { onDelete: "cascade" }),
    at: at("at").defaultNow().notNull(),
    answers: jsonb().$type<Record<string, boolean>>().notNull(),
    passed: boolean().notNull(),
    failed: text().array().notNull().default(sql`'{}'`),
    expiresAt: at("expires_at").notNull(),
    source: text().notNull().default("self"),
  },
  (t) => [index("idx_pulse_device_checks_device").on(t.deviceId, t.at), check("pulse_device_checks_source", sql`${t.source} IN ('self','agent')`)],
);

/** Which sign-in sessions belong to which device, so "lost" can end exactly those. */
export const PulseDeviceSessions = pulse.table(
  "device_sessions",
  {
    deviceId: uuid("device_id").notNull().references(() => PulseDevices.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull(),
    linkedAt: at("linked_at").defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.deviceId, t.sessionId] }), index("idx_pulse_device_sessions_session").on(t.sessionId)],
);

/** Admin accounts in outside systems (GitHub, Azure, Paystack...), who holds them and whether two-step sign-in is on. */
export const PulseAdminAccounts = pulse.table(
  "admin_accounts",
  {
    id: uuid().defaultRandom().primaryKey(),
    system: text().notNull(),
    account: text().notNull(),
    holders: uuid().array().notNull().default(sql`'{}'`),
    mfa: text().notNull().default("unknown"),
    reviewedAt: at("reviewed_at"),
    reviewedBy: person("reviewed_by"),
    createdAt: at("created_at").defaultNow().notNull(),
  },
  (t) => [uniqueIndex("uq_pulse_admin_accounts").on(t.system, t.account), check("pulse_admin_accounts_mfa", sql`${t.mfa} IN ('on','off','unknown')`)],
);

/** One checklist per leaver: automatic steps (roles, sessions, devices) and manual ticks for outside systems. */
export const PulseLeavers = pulse.table(
  "leaver_checklists",
  {
    id: uuid().defaultRandom().primaryKey(),
    personId: uuid("person_id").notNull().references(() => Constituents.id, { onDelete: "cascade" }),
    title: text().notNull().default(""),
    lastDay: date("last_day", { mode: "string" }).notNull(),
    items: jsonb().$type<LeaverItem[]>().notNull(),
    source: text().notNull().default("manual"),
    createdBy: person("created_by"),
    createdAt: at("created_at").defaultNow().notNull(),
    closedAt: at("closed_at"),
  },
  (t) => [uniqueIndex("uq_pulse_leavers_open").on(t.personId).where(sql`closed_at IS NULL`), check("pulse_leavers_source", sql`${t.source} IN ('manual','people')`)],
);
export interface LeaverItem {
  key: string;
  label: string;
  /** "roles" and "sessions" run for real through core when ticked; the rest are manual. */
  auto: "roles" | "sessions" | "devices" | null;
  done: boolean;
  by: string | null;
  at: string | null;
}

/** A quarterly access-review campaign: every holder of a sensitive role is kept or removed by a reviewer. */
export const PulseAccessReviews = pulse.table(
  "access_reviews",
  {
    id: uuid().defaultRandom().primaryKey(),
    title: text().notNull(),
    status: text().notNull().default("open"),
    dueAt: at("due_at").notNull(),
    openedBy: person("opened_by"),
    openedAt: at("opened_at").defaultNow().notNull(),
    closedBy: person("closed_by"),
    closedAt: at("closed_at"),
  },
  (t) => [check("pulse_access_reviews_status", sql`${t.status} IN ('open','closed')`)],
);

export const PulseAccessReviewItems = pulse.table(
  "access_review_items",
  {
    id: uuid().defaultRandom().primaryKey(),
    reviewId: uuid("review_id").notNull().references(() => PulseAccessReviews.id, { onDelete: "cascade" }),
    constituentId: uuid("constituent_id").notNull().references(() => Constituents.id, { onDelete: "cascade" }),
    assignmentId: uuid("assignment_id").notNull(),
    role: text().notNull(),
    scopeType: text("scope_type").notNull().default("global"),
    decision: text(),
    decidedBy: person("decided_by"),
    decidedAt: at("decided_at"),
    note: text(),
    appliedAt: at("applied_at"),
  },
  (t) => [
    uniqueIndex("uq_pulse_access_items").on(t.reviewId, t.assignmentId),
    index("idx_pulse_access_items_review").on(t.reviewId),
    check("pulse_access_items_decision", sql`${t.decision} IS NULL OR ${t.decision} IN ('keep','remove')`),
  ],
);

/** Small cursors for the detection job (last digest day, last prune). */
export const PulseDefenceState = pulse.table("defence_state", {
  key: text().primaryKey(),
  value: jsonb().notNull(),
  updatedAt: at("updated_at").defaultNow().notNull(),
});
