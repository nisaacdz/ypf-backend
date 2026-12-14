/**
 * YPF Pulse schema: exposure (assets, findings, scans, ingest sources, SLAs, posture history).
 * Tables are prefixed `Pulse`; see base.ts. Mirrors db/migrations/0077_pulse_exposure.sql.
 *
 * Never stores a secret's value: a secret finding keeps only where it was, which rule found it and a SHA-256
 * of the value (`secret_hash`). Ingest tokens are stored hashed. People are core.constituents.
 */
import { sql } from "drizzle-orm";
import { check, date, index, integer, jsonb, primaryKey, smallint, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { pulse } from "./base";

const at = (name: string) => timestamp(name, { withTimezone: true });

/** Everything Pulse watches. Only a proven, YPF-owned target is ever actively scanned. */
export const PulseAssets = pulse.table(
  "assets",
  {
    id: uuid().defaultRandom().primaryKey(),
    type: text().notNull(),
    name: text().notNull(),
    ownerId: uuid("owner_id").references(() => Constituents.id, { onDelete: "set null" }),
    ownerTeam: text("owner_team"),
    criticality: text().notNull().default("medium"),
    dataHeld: text("data_held").array().notNull().default(sql`'{}'::text[]`),
    exposure: text().notNull().default("internal"),
    /** "owner/name" on GitHub, for repos: where issues are created. */
    githubRepo: text("github_repo"),
    tags: text().array().notNull().default(sql`'{}'::text[]`),
    /** Published in DNS or at /.well-known/ypf-pulse.txt to prove ownership. Not a secret. */
    verifyToken: text("verify_token").notNull(),
    verifiedAt: at("verified_at"),
    verifyMethod: text("verify_method"),
    verifiedBy: uuid("verified_by").references(() => Constituents.id, { onDelete: "set null" }),
    lastScanAt: at("last_scan_at"),
    archivedAt: at("archived_at"),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: at("created_at").defaultNow().notNull(),
    updatedAt: at("updated_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_pulse_assets_name").on(t.type, sql`lower(${t.name})`),
    index("idx_pulse_assets_owner").on(t.ownerId),
    check("pulse_assets_type", sql`${t.type} IN ('repo','app','domain','host','cloud','third_party','device')`),
    check("pulse_assets_criticality", sql`${t.criticality} IN ('crown','high','medium','low')`),
    check("pulse_assets_exposure", sql`${t.exposure} IN ('internet','internal')`),
    check("pulse_assets_verify_method", sql`${t.verifyMethod} IS NULL OR ${t.verifyMethod} IN ('github_app','dns_txt','well_known','manual')`),
    check("pulse_assets_verified_pair", sql`(${t.verifiedAt} IS NULL) = (${t.verifyMethod} IS NULL)`),
    check("pulse_assets_third_party_never", sql`${t.type} <> 'third_party' OR ${t.verifiedAt} IS NULL`),
  ],
);

/** A machine token that lets one CI pipeline post scan results for one asset. Only the hash is kept. */
export const PulseIngestSources = pulse.table(
  "ingest_sources",
  {
    id: uuid().defaultRandom().primaryKey(),
    name: text().notNull(),
    assetId: uuid("asset_id").notNull().references(() => PulseAssets.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: at("created_at").defaultNow().notNull(),
    expiresAt: at("expires_at").notNull(),
    lastUsedAt: at("last_used_at"),
    lastTool: text("last_tool"),
    lastStatus: text("last_status"),
    revokedAt: at("revoked_at"),
    revokedBy: uuid("revoked_by").references(() => Constituents.id, { onDelete: "set null" }),
  },
  (t) => [uniqueIndex("uq_pulse_ingest_sources_hash").on(t.tokenHash), index("idx_pulse_ingest_sources_asset").on(t.assetId)],
);

/** One run of a scanner or an ingest batch. Coverage ("scanned in the last 7 days") comes from here. */
export const PulseScanRuns = pulse.table(
  "scan_runs",
  {
    id: uuid().defaultRandom().primaryKey(),
    assetId: uuid("asset_id").references(() => PulseAssets.id, { onDelete: "cascade" }),
    source: text().notNull(),
    trigger: text().notNull(),
    status: text().notNull().default("running"),
    startedAt: at("started_at").defaultNow().notNull(),
    finishedAt: at("finished_at"),
    counts: jsonb().notNull().default(sql`'{}'::jsonb`),
    detail: text(),
    commitSha: text("commit_sha"),
    requestedBy: uuid("requested_by").references(() => Constituents.id, { onDelete: "set null" }),
    ingestSourceId: uuid("ingest_source_id").references(() => PulseIngestSources.id, { onDelete: "set null" }),
  },
  (t) => [
    index("idx_pulse_scan_runs_asset").on(t.assetId, t.startedAt),
    check("pulse_scan_runs_trigger", sql`${t.trigger} IN ('push','pr','schedule','manual','verify','ingest')`),
    check("pulse_scan_runs_status", sql`${t.status} IN ('running','ok','failed','refused')`),
  ],
);

/** One weakness, once: de-duplicated by `fingerprint` across tools and runs. */
export const PulseFindings = pulse.table(
  "findings",
  {
    id: uuid().defaultRandom().primaryKey(),
    refNo: integer("ref_no").generatedAlwaysAsIdentity().notNull(),
    fingerprint: text().notNull(),
    assetId: uuid("asset_id").notNull().references(() => PulseAssets.id, { onDelete: "restrict" }),
    title: text().notNull(),
    kind: text().notNull(),
    ruleFamily: text("rule_family").notNull(),
    cve: text().array().notNull().default(sql`'{}'::text[]`),
    cwe: text().array().notNull().default(sql`'{}'::text[]`),
    location: text().notNull().default(""),
    /** Redacted by the parser. Never the value of a secret. */
    evidence: text(),
    secretHash: text("secret_hash"),
    severityTool: text("severity_tool"),
    severity: text().notNull(),
    severityReason: text("severity_reason").notNull(),
    status: text().notNull().default("open"),
    ownerId: uuid("owner_id").references(() => Constituents.id, { onDelete: "set null" }),
    dueAt: at("due_at").notNull(),
    firstSeenAt: at("first_seen_at").defaultNow().notNull(),
    lastSeenAt: at("last_seen_at").defaultNow().notNull(),
    closedAt: at("closed_at"),
    regressions: integer().notNull().default(0),
    impact: text().notNull().default(""),
    fix: text().notNull().default(""),
    githubIssue: integer("github_issue"),
    issueUrl: text("issue_url"),
    prUrl: text("pr_url"),
    /** Secrets only: when and by whom it was rotated at the provider. */
    rotatedAt: at("rotated_at"),
    rotatedBy: uuid("rotated_by").references(() => Constituents.id, { onDelete: "set null" }),
    fpReason: text("fp_reason"),
    fpBy: uuid("fp_by").references(() => Constituents.id, { onDelete: "set null" }),
    fpAt: at("fp_at"),
    aiExplanation: jsonb("ai_explanation"),
    /** Reminder bookkeeping for the daily SLA job. */
    remindedOn: date("reminded_on", { mode: "string" }),
    escalatedAt: at("escalated_at"),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: at("created_at").defaultNow().notNull(),
    updatedAt: at("updated_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_pulse_findings_fingerprint").on(t.fingerprint),
    uniqueIndex("uq_pulse_findings_ref").on(t.refNo),
    index("idx_pulse_findings_status").on(t.status, t.severity),
    index("idx_pulse_findings_due").on(t.dueAt),
    index("idx_pulse_findings_owner").on(t.ownerId, t.status),
    index("idx_pulse_findings_asset").on(t.assetId),
    check("pulse_findings_severity", sql`${t.severity} IN ('critical','high','medium','low')`),
    check("pulse_findings_status", sql`${t.status} IN ('open','in_progress','fixed_pending_verify','closed','risk_accepted','false_positive')`),
    check("pulse_findings_kind", sql`${t.kind} IN ('dependency','code','secret','config','surface','email','manual')`),
    check("pulse_findings_secret_hash_only_secrets", sql`${t.secretHash} IS NULL OR ${t.kind} = 'secret'`),
  ],
);

/** Which tool said so: many tools, one finding. */
export const PulseFindingSources = pulse.table(
  "finding_sources",
  {
    findingId: uuid("finding_id").notNull().references(() => PulseFindings.id, { onDelete: "cascade" }),
    tool: text().notNull(),
    ruleId: text("rule_id").notNull(),
    toolSeverity: text("tool_severity"),
    scanRunId: uuid("scan_run_id").references(() => PulseScanRuns.id, { onDelete: "set null" }),
    firstSeenAt: at("first_seen_at").defaultNow().notNull(),
    lastSeenAt: at("last_seen_at").defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.findingId, t.tool, t.ruleId] })],
);

/** The finding's history. Append-only (a trigger refuses changes and deletes). `actorId` null = Pulse itself. */
export const PulseFindingEvents = pulse.table(
  "finding_events",
  {
    id: uuid().defaultRandom().primaryKey(),
    findingId: uuid("finding_id").notNull().references(() => PulseFindings.id, { onDelete: "cascade" }),
    at: at("at").defaultNow().notNull(),
    actorId: uuid("actor_id").references(() => Constituents.id, { onDelete: "set null" }),
    kind: text().notNull(),
    text: text().notNull(),
    data: jsonb(),
  },
  (t) => [index("idx_pulse_finding_events").on(t.findingId, t.at)],
);

/** A risk accepted for a while. The approver can never be the finding's owner (a trigger enforces it). */
export const PulseRiskAcceptances = pulse.table(
  "risk_acceptances",
  {
    id: uuid().defaultRandom().primaryKey(),
    findingId: uuid("finding_id").notNull().references(() => PulseFindings.id, { onDelete: "cascade" }),
    reason: text().notNull(),
    control: text().notNull(),
    expiresAt: at("expires_at").notNull(),
    approvedBy: uuid("approved_by").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    approvedAt: at("approved_at").defaultNow().notNull(),
    revokedAt: at("revoked_at"),
    revokedNote: text("revoked_note"),
  },
  (t) => [
    index("idx_pulse_risk_acceptances_finding").on(t.findingId),
    uniqueIndex("uq_pulse_risk_acceptances_active").on(t.findingId).where(sql`${t.revokedAt} IS NULL`),
    check("pulse_risk_acceptances_window", sql`${t.expiresAt} > ${t.approvedAt} AND ${t.expiresAt} <= ${t.approvedAt} + interval '181 days'`),
  ],
);

/** Days to fix by severity. A single row (id = 1). */
export const PulseSlaPolicy = pulse.table(
  "sla_policy",
  {
    id: smallint("id").primaryKey().default(1),
    days: jsonb().notNull(),
    version: integer().notNull().default(1),
    changedBy: uuid("changed_by").references(() => Constituents.id, { onDelete: "set null" }),
    changedAt: at("changed_at").defaultNow().notNull(),
  },
  (t) => [check("pulse_sla_policy_one_row", sql`${t.id} = 1`)],
);

/** One security-posture reading a day, for the trend. */
export const PulsePostureDaily = pulse.table("posture_daily", {
  day: date({ mode: "string" }).primaryKey(),
  score: integer().notNull(),
  open: jsonb().notNull(),
  overdue: integer().notNull().default(0),
  createdAt: at("created_at").defaultNow().notNull(),
});
