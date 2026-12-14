/**
 * YPF Pulse schema: run (service health, credits and renewals, jobs and backups, releases, on-call).
 * Tables are prefixed `Pulse`; see base.ts. Mirrors db/migrations/0074_pulse_run.sql; keep both identical.
 *
 * People are core.constituents (the one allowed reference). Everything else points at ids inside this schema.
 */
import { sql } from "drizzle-orm";
import { bigserial, boolean, check, date, index, integer, jsonb, numeric, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { pulse } from "./base";

const at = (name: string) => timestamp(name, { withTimezone: true });
const person = (name: string) => uuid(name).references(() => Constituents.id, { onDelete: "set null" });

/** A service Pulse watches. Only an engineer registers one; `internal` services may sit on a private network. */
export const PulseServices = pulse.table(
  "services",
  {
    id: uuid().defaultRandom().primaryKey(),
    key: text().notNull().unique(),
    name: text().notNull(),
    app: text().notNull(),
    kind: text().notNull(),
    url: text(),
    internal: boolean().default(false).notNull(),
    ownerId: person("owner_id"),
    criticality: text().default("medium").notNull(),
    p95TargetMs: integer("p95_target_ms").default(1500).notNull(),
    uptimeTarget: numeric("uptime_target", { precision: 5, scale: 2 }).default("99.50").notNull(),
    runbookSlug: text("runbook_slug"),
    enabled: boolean().default(true).notNull(),
    showPublic: boolean("show_public").default(true).notNull(),
    position: integer().default(100).notNull(),
    createdAt: at("created_at").defaultNow().notNull(),
    updatedAt: at("updated_at").defaultNow().notNull(),
  },
  (t) => [
    check("pulse_services_app", sql`${t.app} IN ('UMS','Website','Finance','People','Studio','Pulse','Platform')`),
    check("pulse_services_kind", sql`${t.kind} IN ('web','api','database','cache','worker','status')`),
    check("pulse_services_crit", sql`${t.criticality} IN ('crown','high','medium')`),
    check("pulse_services_targets", sql`${t.p95TargetMs} > 0 AND ${t.uptimeTarget} > 0 AND ${t.uptimeTarget} <= 100`),
  ],
);

/** One thing to check on a service. `primary_check` defines the service's response time and uptime. */
export const PulseChecks = pulse.table(
  "checks",
  {
    id: uuid().defaultRandom().primaryKey(),
    serviceId: uuid("service_id").notNull().references(() => PulseServices.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    target: text().default("").notNull(),
    expectStatus: integer("expect_status"),
    expectText: text("expect_text"),
    timeoutMs: integer("timeout_ms").default(8000).notNull(),
    useHealthToken: boolean("use_health_token").default(false).notNull(),
    primaryCheck: boolean("primary_check").default(false).notNull(),
    enabled: boolean().default(true).notNull(),
    createdAt: at("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("pulse_checks_unique").on(t.serviceId, t.kind, t.target),
    check("pulse_checks_kind", sql`${t.kind} IN ('http','deep','tls','db','redis','queue')`),
    check("pulse_checks_timeout", sql`${t.timeoutMs} BETWEEN 500 AND 30000`),
  ],
);

/** Raw results, kept 40 days. */
export const PulseCheckResults = pulse.table(
  "check_results",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    checkId: uuid("check_id").notNull().references(() => PulseChecks.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id").notNull().references(() => PulseServices.id, { onDelete: "cascade" }),
    at: at("at").defaultNow().notNull(),
    ok: boolean().notNull(),
    latencyMs: integer("latency_ms"),
    statusCode: integer("status_code"),
    error: text(),
    detail: text(),
  },
  (t) => [index("pulse_check_results_service_at").on(t.serviceId, t.at.desc()), index("pulse_check_results_check_at").on(t.checkId, t.at.desc())],
);

/** Where a service stands now, worked out by the checker (two failures in a row = down). */
export const PulseServiceState = pulse.table(
  "service_state",
  {
    serviceId: uuid("service_id").primaryKey().references(() => PulseServices.id, { onDelete: "cascade" }),
    state: text().default("unknown").notNull(),
    since: at("since").defaultNow().notNull(),
    failures: integer().default(0).notNull(),
    lastAt: at("last_at"),
    lastLatencyMs: integer("last_latency_ms"),
    lastError: text("last_error"),
    updatedAt: at("updated_at").defaultNow().notNull(),
  },
  (t) => [check("pulse_service_state_state", sql`${t.state} IN ('unknown','up','degraded','down','maintenance')`)],
);

export const PulseMaintenance = pulse.table(
  "maintenance",
  {
    id: uuid().defaultRandom().primaryKey(),
    serviceId: uuid("service_id").notNull().references(() => PulseServices.id, { onDelete: "cascade" }),
    startsAt: at("starts_at").notNull(),
    endsAt: at("ends_at").notNull(),
    message: text().notNull(),
    createdBy: person("created_by"),
    cancelledAt: at("cancelled_at"),
    createdAt: at("created_at").defaultNow().notNull(),
  },
  (t) => [index("pulse_maintenance_window").on(t.startsAt, t.endsAt), check("pulse_maintenance_order", sql`${t.endsAt} > ${t.startsAt}`)],
);

/** What staff (and, when `public`, everyone) are told. Written by a person, in plain words. */
export const PulseStatusPosts = pulse.table(
  "status_posts",
  {
    id: uuid().defaultRandom().primaryKey(),
    title: text().notNull(),
    state: text().notNull(),
    serviceIds: uuid("service_ids").array().default(sql`'{}'::uuid[]`).notNull(),
    body: text().notNull(),
    isPublic: boolean("is_public").default(false).notNull(),
    /** Set when the respond area made the post for an incident, so its next update lands on the same post. */
    incidentId: text("incident_id"),
    postedBy: person("posted_by"),
    at: at("at").defaultNow().notNull(),
    updatedAt: at("updated_at").defaultNow().notNull(),
  },
  (t) => [index("pulse_status_posts_at").on(t.at.desc()), uniqueIndex("pulse_status_posts_incident").on(t.incidentId), check("pulse_status_posts_state", sql`${t.state} IN ('investigating','identified','monitoring','resolved')`)],
);

export const PulseStatusPostUpdates = pulse.table(
  "status_post_updates",
  {
    id: uuid().defaultRandom().primaryKey(),
    postId: uuid("post_id").notNull().references(() => PulseStatusPosts.id, { onDelete: "cascade" }),
    at: at("at").defaultNow().notNull(),
    state: text().notNull(),
    body: text().notNull(),
    by: person("by"),
  },
  (t) => [index("pulse_status_post_updates_post").on(t.postId, t.at)],
);

/** The credits and quotas Pulse watches. The set is fixed (sms, email, paystack, ai_studio, ai_core, storage); thresholds are editable. */
export const PulseProviders = pulse.table(
  "providers",
  {
    id: uuid().defaultRandom().primaryKey(),
    key: text().notNull().unique(),
    kind: text().notNull(),
    name: text().notNull(),
    unit: text().notNull(),
    mode: text().notNull(),
    warnDays: integer("warn_days").default(7).notNull(),
    criticalDays: integer("critical_days").default(2).notNull(),
    /** Email: sends a day the plan allows. Storage: the size limit in GB. AI: the monthly cap. Set by an engineer. */
    quota: numeric({ precision: 14, scale: 2 }),
    /** Paystack: the lowest balance that is still fine (GHS). */
    floorValue: numeric("floor_value", { precision: 14, scale: 2 }),
    updatedBy: person("updated_by"),
    updatedAt: at("updated_at").defaultNow().notNull(),
  },
  (t) => [
    check("pulse_providers_kind", sql`${t.kind} IN ('sms','email','paystack','ai','storage','cloud')`),
    check("pulse_providers_mode", sql`${t.mode} IN ('balance','quota','spend')`),
    check("pulse_providers_days", sql`${t.criticalDays} >= 0 AND ${t.warnDays} >= ${t.criticalDays}`),
  ],
);

/** Hourly readings, so the forecast and charts have history. `estimated` = worked out, not read from the provider. */
export const PulseProviderReadings = pulse.table(
  "provider_readings",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    providerId: uuid("provider_id").notNull().references(() => PulseProviders.id, { onDelete: "cascade" }),
    at: at("at").defaultNow().notNull(),
    balance: numeric({ precision: 16, scale: 2 }).notNull(),
    estimated: boolean().default(false).notNull(),
    source: text().notNull(),
    extra: jsonb().default({}).notNull(),
  },
  (t) => [index("pulse_provider_readings_at").on(t.providerId, t.at.desc())],
);

/** Credit someone bought, recorded by hand (providers with no balance API, and as a cross-check for those with one). */
export const PulseProviderTopups = pulse.table(
  "provider_topups",
  {
    id: uuid().defaultRandom().primaryKey(),
    providerId: uuid("provider_id").notNull().references(() => PulseProviders.id, { onDelete: "cascade" }),
    at: at("at").defaultNow().notNull(),
    units: numeric({ precision: 16, scale: 2 }).notNull(),
    amountGhs: numeric("amount_ghs", { precision: 12, scale: 2 }),
    by: person("by"),
  },
  (t) => [index("pulse_provider_topups_at").on(t.providerId, t.at.desc()), check("pulse_provider_topups_units", sql`${t.units} > 0`)],
);

/** "Ask Finance": the request Pulse made, with the numbers it sent. Finance's own approval flow decides. */
export const PulseTopupRequests = pulse.table(
  "topup_requests",
  {
    id: uuid().defaultRandom().primaryKey(),
    ref: text().notNull().unique(),
    providerId: uuid("provider_id").notNull().references(() => PulseProviders.id, { onDelete: "cascade" }),
    amountGhs: numeric("amount_ghs", { precision: 12, scale: 2 }).notNull(),
    forecast: jsonb().default({}).notNull(),
    requestedBy: person("requested_by"),
    at: at("at").defaultNow().notNull(),
  },
  (t) => [check("pulse_topup_requests_amount", sql`${t.amountGhs} > 0`)],
);

/** Domains, certificates, keys, tokens and contracts that expire. `auto` rows are read by Pulse (TLS) and rewritten on every check. */
export const PulseExpiries = pulse.table(
  "expiries",
  {
    id: uuid().defaultRandom().primaryKey(),
    kind: text().notNull(),
    name: text().notNull(),
    ownerId: person("owner_id"),
    expiresAt: at("expires_at").notNull(),
    source: text().default("manual").notNull(),
    host: text(),
    link: text(),
    note: text().default("").notNull(),
    createdBy: person("created_by"),
    createdAt: at("created_at").defaultNow().notNull(),
    updatedAt: at("updated_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("pulse_expiries_auto_host").on(t.kind, t.host).where(sql`${t.source} = 'auto'`),
    index("pulse_expiries_at").on(t.expiresAt),
    check("pulse_expiries_kind", sql`${t.kind} IN ('domain','certificate','api_key','oauth_token','contract')`),
    check("pulse_expiries_source", sql`${t.source} IN ('auto','manual')`),
  ],
);

/** A job that must run (or a backup that must finish) on schedule. `checkin` jobs call Pulse; `pgboss` and `backup` ones Pulse reads itself. */
export const PulseHeartbeats = pulse.table(
  "heartbeats",
  {
    id: uuid().defaultRandom().primaryKey(),
    key: text().notNull().unique(),
    name: text().notNull(),
    kind: text().notNull(),
    source: text().notNull(),
    queue: text(),
    schedule: text().notNull(),
    everyMin: integer("every_min").notNull(),
    graceMin: integer("grace_min").default(60).notNull(),
    /** Backups only: the oldest a backup may be before Pulse alerts. Empty = worked out from the real schedule. */
    maxAgeMin: integer("max_age_min"),
    ownerId: person("owner_id"),
    secretHash: text("secret_hash"),
    lastAt: at("last_at"),
    lastOk: boolean("last_ok"),
    lastData: jsonb("last_data").default({}).notNull(),
    enabled: boolean().default(true).notNull(),
    createdAt: at("created_at").defaultNow().notNull(),
    updatedAt: at("updated_at").defaultNow().notNull(),
  },
  (t) => [
    check("pulse_heartbeats_kind", sql`${t.kind} IN ('job','backup')`),
    check("pulse_heartbeats_source", sql`${t.source} IN ('checkin','pgboss','backup')`),
    check("pulse_heartbeats_every", sql`${t.everyMin} > 0 AND ${t.graceMin} >= 0`),
    check("pulse_heartbeats_max_age", sql`${t.maxAgeMin} IS NULL OR ${t.maxAgeMin} > 0`),
  ],
);

export const PulseRestoreDrills = pulse.table(
  "restore_drills",
  {
    id: uuid().defaultRandom().primaryKey(),
    at: at("at").defaultNow().notNull(),
    by: person("by"),
    minutes: integer().notNull(),
    ok: boolean().notNull(),
    note: text().default("").notNull(),
  },
  (t) => [check("pulse_restore_drills_minutes", sql`${t.minutes} > 0`)],
);

/** Every run of a nightly integrity check, kept as history. */
export const PulseIntegrityRuns = pulse.table(
  "integrity_runs",
  {
    id: uuid().defaultRandom().primaryKey(),
    name: text().notNull(),
    at: at("at").defaultNow().notNull(),
    ok: boolean().notNull(),
    detail: text().notNull(),
    ms: integer().default(0).notNull(),
  },
  (t) => [index("pulse_integrity_runs_name_at").on(t.name, t.at.desc())],
);

/** The per-environment secret CI signs deploy notices with. Stored encrypted; shown once when made or rotated. */
export const PulseDeployHooks = pulse.table(
  "deploy_hooks",
  {
    id: uuid().defaultRandom().primaryKey(),
    app: text().notNull(),
    env: text().notNull(),
    secretEnc: text("secret_enc").notNull(),
    createdBy: person("created_by"),
    createdAt: at("created_at").defaultNow().notNull(),
    rotatedAt: at("rotated_at"),
    lastUsedAt: at("last_used_at"),
  },
  (t) => [uniqueIndex("pulse_deploy_hooks_app_env").on(t.app, t.env)],
);

export const PulseDeploys = pulse.table(
  "deploys",
  {
    id: uuid().defaultRandom().primaryKey(),
    app: text().notNull(),
    env: text().notNull(),
    version: text().notNull(),
    commitSha: text("commit_sha").notNull(),
    actor: text().notNull(),
    note: text().default("").notNull(),
    status: text().default("success").notNull(),
    at: at("at").notNull(),
    receivedAt: at("received_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("pulse_deploys_once").on(t.app, t.env, t.version, t.commitSha),
    index("pulse_deploys_at").on(t.at.desc()),
    check("pulse_deploys_status", sql`${t.status} IN ('success','failed')`),
  ],
);

/** On call for a week (Monday). */
export const PulseOncall = pulse.table(
  "oncall",
  {
    weekStart: date("week_start").primaryKey(),
    primaryId: uuid("primary_id").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    backupId: uuid("backup_id").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    updatedBy: person("updated_by"),
    updatedAt: at("updated_at").defaultNow().notNull(),
  },
  (t) => [check("pulse_oncall_distinct", sql`${t.primaryId} <> ${t.backupId}`)],
);

export const PulseRunbooks = pulse.table("runbooks", {
  slug: text().primaryKey(),
  title: text().notNull(),
  steps: jsonb().$type<string[]>().notNull(),
  serviceKeys: text("service_keys").array().default(sql`'{}'::text[]`).notNull(),
  updatedBy: person("updated_by"),
  updatedAt: at("updated_at").defaultNow().notNull(),
  createdAt: at("created_at").defaultNow().notNull(),
});
