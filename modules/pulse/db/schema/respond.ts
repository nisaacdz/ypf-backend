/**
 * YPF Pulse schema: respond (incidents, playbooks, notifications, board summaries, outside reports).
 * Tables are prefixed `Pulse`; see base.ts. Hand-written SQL in db/migrations/0076_pulse_respond.sql
 * is what runs; keep both identical.
 *
 * Other areas' records (alerts, findings, services, deploys, status posts) are referenced by id and a
 * label kept beside it, never by foreign key: the areas are built and migrated separately.
 * People are core.constituents.
 */
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { pulse } from "./base";

/** A serious problem run from start to finish: one record, one person in charge, one paper trail. */
export const PulseIncidents = pulse.table(
  "incidents",
  {
    id: uuid().defaultRandom().primaryKey(),
    refNo: integer("ref_no").generatedAlwaysAsIdentity().notNull(),
    title: text().notNull(),
    summary: text().notNull().default(""),
    /** sev1 = most serious (money, personal data, everyone locked out), sev3 = contained and minor. */
    severity: text().$type<"sev1" | "sev2" | "sev3">().notNull(),
    /** detect → triage → contain → recover → review → closed */
    status: text().$type<"detect" | "triage" | "contain" | "recover" | "review" | "closed">().notNull().default("detect"),
    category: text().$type<"security" | "outage" | "data" | "other">().notNull().default("security"),
    /** A game day: a harmless practice run. Never reaches the board or the status page. */
    drill: boolean().notNull().default(false),
    commanderId: uuid("commander_id").references(() => Constituents.id, { onDelete: "set null" }),
    openedBy: uuid("opened_by").references(() => Constituents.id, { onDelete: "set null" }),
    /** Services affected, as the names people know them by. */
    services: text().array().notNull().default(sql`'{}'::text[]`),
    /** Personal data may have been exposed: the notification steps apply. */
    personalData: boolean("personal_data").notNull().default(false),
    openedAt: timestamp("opened_at", { withTimezone: true }).defaultNow().notNull(),
    triagedAt: timestamp("triaged_at", { withTimezone: true }),
    containedAt: timestamp("contained_at", { withTimezone: true }),
    recoveredAt: timestamp("recovered_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    /** When the problem actually began, if known (earlier than it was noticed). Drives time-to-detect. */
    startedAt: timestamp("started_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_pulse_incidents_status").on(t.status, t.openedAt),
    index("idx_pulse_incidents_commander").on(t.commanderId),
    check("pulse_incidents_severity", sql`${t.severity} IN ('sev1','sev2','sev3')`),
    check("pulse_incidents_status", sql`${t.status} IN ('detect','triage','contain','recover','review','closed')`),
    check("pulse_incidents_category", sql`${t.category} IN ('security','outage','data','other')`),
    check("pulse_incidents_title", sql`length(btrim(${t.title})) >= 4`),
  ],
);

/** What an incident is tied to: the alerts that raised it, findings, deploys, services, status posts. */
export const PulseIncidentLinks = pulse.table(
  "incident_links",
  {
    id: uuid().defaultRandom().primaryKey(),
    incidentId: uuid("incident_id").notNull().references(() => PulseIncidents.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    refId: text("ref_id").notNull(),
    label: text().notNull(),
    href: text(),
    /** Small facts kept beside the link, e.g. { alertKind: "account" } so a playbook can be suggested. */
    meta: jsonb().$type<Record<string, string>>().notNull().default({}),
    addedBy: uuid("added_by").references(() => Constituents.id, { onDelete: "set null" }),
    addedAt: timestamp("added_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_pulse_incident_links").on(t.incidentId, t.kind, t.refId),
    check("pulse_incident_links_kind", sql`${t.kind} IN ('alert','finding','deploy','service','status_post','asset','other')`),
    check("pulse_incident_links_href", sql`${t.href} IS NULL OR ${t.href} ~ '^/'`),
  ],
);

/** The timeline. Append-only: nothing here is edited or deleted. */
export const PulseIncidentEvents = pulse.table(
  "incident_events",
  {
    id: uuid().defaultRandom().primaryKey(),
    incidentId: uuid("incident_id").notNull().references(() => PulseIncidents.id, { onDelete: "cascade" }),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
    kind: text().notNull(),
    actorId: uuid("actor_id").references(() => Constituents.id, { onDelete: "set null" }),
    text: text().notNull(),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    index("idx_pulse_incident_events").on(t.incidentId, t.at),
    check("pulse_incident_events_kind", sql`${t.kind} IN ('opened','status','note','action','link','task','comms','review','system')`),
  ],
);

/** Things to do: added by hand, by a playbook, or as a follow-up from the review. */
export const PulseIncidentTasks = pulse.table(
  "incident_tasks",
  {
    id: uuid().defaultRandom().primaryKey(),
    incidentId: uuid("incident_id").notNull().references(() => PulseIncidents.id, { onDelete: "cascade" }),
    title: text().notNull(),
    detail: text().notNull().default(""),
    ownerId: uuid("owner_id").references(() => Constituents.id, { onDelete: "set null" }),
    dueAt: timestamp("due_at", { withTimezone: true }),
    source: text().notNull().default("manual"),
    playbookKey: text("playbook_key"),
    stepNo: integer("step_no"),
    /** The step changes access or money: whoever does it needs their approval PIN in the app that does it. */
    needsPin: boolean("needs_pin").notNull().default(false),
    doneAt: timestamp("done_at", { withTimezone: true }),
    doneBy: uuid("done_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_pulse_incident_tasks_incident").on(t.incidentId),
    index("idx_pulse_incident_tasks_owner").on(t.ownerId, t.doneAt),
    uniqueIndex("uq_pulse_incident_tasks_step").on(t.incidentId, t.playbookKey, t.stepNo).where(sql`${t.playbookKey} IS NOT NULL`),
    check("pulse_incident_tasks_source", sql`${t.source} IN ('manual','playbook','review')`),
  ],
);

/** The blameless review: what happened, impact, what went well, what to change. Immutable once published. */
export const PulseIncidentReviews = pulse.table("incident_reviews", {
  incidentId: uuid("incident_id").primaryKey().references(() => PulseIncidents.id, { onDelete: "cascade" }),
  whatHappened: text("what_happened").notNull().default(""),
  impact: text().notNull().default(""),
  wentWell: text("went_well").notNull().default(""),
  toChange: text("to_change").notNull().default(""),
  followUps: jsonb("follow_ups").$type<{ title: string; kind: "task" | "finding"; ownerId: string | null; createdRef: string | null }[]>().notNull().default([]),
  aiDrafted: boolean("ai_drafted").notNull().default(false),
  updatedBy: uuid("updated_by").references(() => Constituents.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  publishedBy: uuid("published_by").references(() => Constituents.id, { onDelete: "set null" }),
  publishedAt: timestamp("published_at", { withTimezone: true }),
});

/** Step-by-step guides (account takeover, leaked secret…). Attached to an incident, each step becomes a task. */
export const PulsePlaybooks = pulse.table(
  "playbooks",
  {
    key: text().primaryKey(),
    title: text().notNull(),
    description: text().notNull().default(""),
    /** Alert kinds this playbook is suggested for (see services/alertHub.ts). */
    alertKinds: text("alert_kinds").array().notNull().default(sql`'{}'::text[]`),
    steps: jsonb().$type<{ text: string; owner: string; needsPin: boolean }[]>().notNull(),
    version: integer().notNull().default(1),
    updatedBy: uuid("updated_by").references(() => Constituents.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [check("pulse_playbooks_key", sql`${t.key} ~ '^[a-z0-9][a-z0-9-]{1,60}$'`)],
);

/** Messages kept for a person (a role-wide notice, the weekly digest). The inbox also shows what each area works out on request. */
export const PulseNotifications = pulse.table(
  "notifications",
  {
    id: uuid().defaultRandom().primaryKey(),
    constituentId: uuid("constituent_id").notNull().references(() => Constituents.id, { onDelete: "cascade" }),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
    kind: text().notNull().default("notice"),
    title: text().notNull(),
    body: text(),
    href: text(),
    tone: text().notNull().default("info"),
    dedupeKey: text("dedupe_key"),
  },
  (t) => [
    index("idx_pulse_notifications_person").on(t.constituentId, t.at),
    uniqueIndex("uq_pulse_notifications_dedupe").on(t.constituentId, t.dedupeKey).where(sql`${t.dedupeKey} IS NOT NULL`),
    check("pulse_notifications_tone", sql`${t.tone} IN ('good','warn','bad','info')`),
  ],
);

export const PulseNotificationReads = pulse.table(
  "notification_reads",
  {
    constituentId: uuid("constituent_id").notNull().references(() => Constituents.id, { onDelete: "cascade" }),
    key: text().notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.constituentId, t.key] })],
);

export const PulseNotifyPrefs = pulse.table("notify_prefs", {
  constituentId: uuid("constituent_id").primaryKey().references(() => Constituents.id, { onDelete: "cascade" }),
  prefs: jsonb().$type<Record<string, { inApp: boolean }>>().notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/** The monthly board summary. The numbers are worked out by code; a person edits the words and publishes. Immutable once published. */
export const PulseBoardSummaries = pulse.table(
  "board_summaries",
  {
    id: uuid().defaultRandom().primaryKey(),
    month: text().notNull(),
    metrics: jsonb().$type<Record<string, unknown>>().notNull(),
    riskLevel: text("risk_level").notNull(),
    text: text().notNull(),
    aiDrafted: boolean("ai_drafted").notNull().default(false),
    draftedAt: timestamp("drafted_at", { withTimezone: true }).defaultNow().notNull(),
    publishedBy: uuid("published_by").references(() => Constituents.id, { onDelete: "set null" }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("uq_pulse_board_summaries_month").on(t.month),
    check("pulse_board_summaries_month", sql`${t.month} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    check("pulse_board_summaries_risk", sql`${t.riskLevel} IN ('Low','Guarded','Elevated','High')`),
  ],
);

/** A weakness reported from outside through the public disclosure form. Reviewed by a person before it becomes a finding. */
export const PulseDisclosures = pulse.table(
  "disclosures",
  {
    id: uuid().defaultRandom().primaryKey(),
    refNo: integer("ref_no").generatedAlwaysAsIdentity().notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
    subject: text().notNull(),
    description: text().notNull(),
    affected: text().notNull().default(""),
    /** Optional: only if the reporter chose to give a way to reach them. */
    contact: text(),
    /** Daily-salted hash of the sender's address, for the rate limit only. Never the address itself. */
    senderHash: text("sender_hash").notNull(),
    status: text().notNull().default("new"),
    findingRef: text("finding_ref"),
    handledBy: uuid("handled_by").references(() => Constituents.id, { onDelete: "set null" }),
    handledAt: timestamp("handled_at", { withTimezone: true }),
    note: text(),
  },
  (t) => [
    index("idx_pulse_disclosures_status").on(t.status, t.receivedAt),
    index("idx_pulse_disclosures_sender").on(t.senderHash, t.receivedAt),
    check("pulse_disclosures_status", sql`${t.status} IN ('new','triaged','finding','dismissed')`),
  ],
);
