/**
 * YPF Studio schema: work and access (media requests, campaigns, volunteer grants, notifications).
 * Tables are prefixed `Studio`; see base.ts. Mirrors db/migrations/0067_studio_work.sql.
 *
 * UMS events are referenced by id only (`ums_event_id`, no foreign key across schemas).
 * People are core.constituents. Files are `studio.blobs`, opened through the request that owns them.
 */
import { sql } from "drizzle-orm";
import { check, date, index, jsonb, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { StudioBlobs, studio } from "./base";

/** A named push (e.g. "Back to School"). Designs, videos, posts and requests are tagged with one. */
export const StudioCampaigns = studio.table(
  "campaigns",
  {
    id: uuid().defaultRandom().primaryKey(),
    name: text().notNull(),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    goal: text().notNull().default(""),
    description: text().notNull().default(""),
    color: text().notNull().default("#4c1f78"),
    createdBy: uuid("created_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_studio_campaigns_name").on(sql`lower(${t.name})`),
    check("studio_campaigns_dates", sql`${t.endDate} >= ${t.startDate}`),
    check("studio_campaigns_color", sql`${t.color} ~ '^#[0-9a-fA-F]{6}$'`),
  ],
);

/** The campaign a design, video or post belongs to. Creative and Publishing read it; Work writes it. */
export const StudioCampaignLinks = studio.table(
  "campaign_links",
  {
    kind: text().notNull(),
    refId: uuid("ref_id").notNull(),
    campaignId: uuid("campaign_id").notNull().references(() => StudioCampaigns.id, { onDelete: "cascade" }),
    setBy: uuid("set_by").references(() => Constituents.id, { onDelete: "set null" }),
    setAt: timestamp("set_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.refId] }),
    index("idx_studio_campaign_links_campaign").on(t.campaignId),
    check("studio_campaign_links_kind", sql`${t.kind} IN ('design','video','post')`),
  ],
);

/** A media request from any YPF team. `from_app` says which app raised it. */
export const StudioDesignRequests = studio.table(
  "design_requests",
  {
    id: uuid().defaultRandom().primaryKey(),
    fromApp: text("from_app").notNull().default("studio"),
    type: text().notNull(),
    title: text().notNull(),
    brief: text().notNull(),
    channels: text().array().notNull(),
    deadline: date({ mode: "string" }).notNull(),
    umsEventId: uuid("ums_event_id"),
    requesterId: uuid("requester_id").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    assigneeId: uuid("assignee_id").references(() => Constituents.id, { onDelete: "set null" }),
    status: text().notNull().default("todo"),
    audience: text().notNull().default(""),
    keyMessage: text("key_message").notNull().default(""),
    mustInclude: text("must_include").notNull().default(""),
    approver: text().notNull().default(""),
    priority: text().notNull().default("normal"),
    urgentReason: text("urgent_reason"),
    declineReason: text("decline_reason"),
    /** The first design or video made for it (the "Make it" link). */
    linkedKind: text("linked_kind"),
    linkedId: uuid("linked_id"),
    campaignId: uuid("campaign_id").references(() => StudioCampaigns.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_studio_requests_requester").on(t.requesterId, t.createdAt),
    index("idx_studio_requests_assignee").on(t.assigneeId).where(sql`${t.assigneeId} IS NOT NULL`),
    index("idx_studio_requests_status").on(t.status, t.deadline),
    index("idx_studio_requests_event").on(t.umsEventId).where(sql`${t.umsEventId} IS NOT NULL`),
    index("idx_studio_requests_campaign").on(t.campaignId).where(sql`${t.campaignId} IS NOT NULL`),
    check("studio_requests_type", sql`${t.type} IN ('post','story','flyer','video','photos')`),
    check("studio_requests_status", sql`${t.status} IN ('todo','doing','review','done','declined','cancelled')`),
    check("studio_requests_priority", sql`${t.priority} IN ('normal','urgent')`),
    check("studio_requests_urgent_reason", sql`${t.priority} = 'normal' OR length(btrim(coalesce(${t.urgentReason}, ''))) >= 5`),
    check("studio_requests_channels", sql`cardinality(${t.channels}) >= 1`),
    check("studio_requests_linked", sql`(${t.linkedKind} IS NULL) = (${t.linkedId} IS NULL) AND (${t.linkedKind} IS NULL OR ${t.linkedKind} IN ('design','video'))`),
  ],
);

/** Reference files attached to a request. Opened only through GET /requests/:id/attachments/:blobId. */
export const StudioRequestAttachments = studio.table(
  "request_attachments",
  {
    id: uuid().defaultRandom().primaryKey(),
    requestId: uuid("request_id").notNull().references(() => StudioDesignRequests.id, { onDelete: "cascade" }),
    blobId: uuid("blob_id").notNull().references(() => StudioBlobs.id, { onDelete: "restrict" }),
    name: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("uq_studio_request_attachments").on(t.requestId, t.blobId)],
);

/** Designs, videos and posts made for a request. */
export const StudioRequestLinks = studio.table(
  "request_links",
  {
    id: uuid().defaultRandom().primaryKey(),
    requestId: uuid("request_id").notNull().references(() => StudioDesignRequests.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    refId: uuid("ref_id").notNull(),
    title: text().notNull(),
    linkedBy: uuid("linked_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_studio_request_links").on(t.requestId, t.kind, t.refId),
    index("idx_studio_request_links_ref").on(t.kind, t.refId),
    check("studio_request_links_kind", sql`${t.kind} IN ('design','video','post')`),
  ],
);

export const StudioRequestComments = studio.table(
  "request_comments",
  {
    id: uuid().defaultRandom().primaryKey(),
    requestId: uuid("request_id").notNull().references(() => StudioDesignRequests.id, { onDelete: "cascade" }),
    authorId: uuid("author_id").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    text: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("idx_studio_request_comments").on(t.requestId, t.createdAt)],
);

/** Everything that happened to a request, oldest first. Notifications are worked out from it. */
export const StudioRequestHistory = studio.table(
  "request_history",
  {
    id: uuid().defaultRandom().primaryKey(),
    requestId: uuid("request_id").notNull().references(() => StudioDesignRequests.id, { onDelete: "cascade" }),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
    byId: uuid("by_id").references(() => Constituents.id, { onDelete: "set null" }),
    kind: text().notNull(),
    text: text().notNull(),
    /** The person it concerns (the new assignee), so their notification can be worked out. */
    subjectId: uuid("subject_id"),
  },
  (t) => [
    index("idx_studio_request_history").on(t.requestId, t.at),
    index("idx_studio_request_history_at").on(t.at),
    check("studio_request_history_kind", sql`${t.kind} IN ('created','updated','assigned','status','linked','cancelled','declined','reopened')`),
  ],
);

/**
 * Time-limited access for a volunteer designer to some chapters or projects.
 * `assignment_ids` are the core role assignments (studio.volunteer, one per chapter or project) made for it,
 * so access ends by itself at `expires_at` (their `valid_until`) and is removed on revoke.
 */
export const StudioVolunteerGrants = studio.table(
  "volunteer_grants",
  {
    id: uuid().defaultRandom().primaryKey(),
    personId: uuid("person_id").notNull().references(() => Constituents.id, { onDelete: "cascade" }),
    chapterIds: uuid("chapter_ids").array().notNull().default(sql`'{}'::uuid[]`),
    projectIds: uuid("project_ids").array().notNull().default(sql`'{}'::uuid[]`),
    assignmentIds: uuid("assignment_ids").array().notNull().default(sql`'{}'::uuid[]`),
    grantedBy: uuid("granted_by").references(() => Constituents.id, { onDelete: "set null" }),
    /** The last day they have access. */
    expiresAt: date("expires_at", { mode: "string" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => Constituents.id, { onDelete: "set null" }),
  },
  (t) => [
    index("idx_studio_volunteer_grants_person").on(t.personId),
    check("studio_volunteer_grants_scope", sql`cardinality(${t.chapterIds}) + cardinality(${t.projectIds}) >= 1`),
    check(
      "studio_volunteer_grants_expiry",
      sql`${t.expiresAt} > (${t.createdAt} AT TIME ZONE 'UTC')::date AND ${t.expiresAt} <= (${t.createdAt} AT TIME ZONE 'UTC')::date + 366`,
    ),
  ],
);

/** Which notifications someone has read. Notifications themselves are worked out from the state of things. */
export const StudioNotificationReads = studio.table(
  "notification_reads",
  {
    constituentId: uuid("constituent_id").notNull().references(() => Constituents.id, { onDelete: "cascade" }),
    key: text().notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.constituentId, t.key] })],
);

/** "Tell me when" choices: { requests: { inApp, email }, review: {...}, ... }. */
export const StudioNotifyPrefs = studio.table("notify_prefs", {
  constituentId: uuid("constituent_id").primaryKey().references(() => Constituents.id, { onDelete: "cascade" }),
  prefs: jsonb().$type<Record<string, { inApp: boolean; email: boolean }>>().notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
