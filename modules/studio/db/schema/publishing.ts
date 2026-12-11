/**
 * YPF Studio schema: publishing (migration 0069).
 *
 * Posts, one row per channel, reviews and their comments, partner approvals, takedowns and the
 * social accounts. Rules the database holds itself (the services check them first):
 *  · a channel can't become `scheduled` or `published` unless every asset of the post is clear
 *    for social use (trigger, `studio.compute_consent_status`);
 *  · nobody reviews their own post (trigger);
 *  · a channel is published once (`publish_key` is unique).
 * Media, designs and videos are plain ids: this area never joins another area's tables for writes.
 */
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { studio } from "./base";

const at = (name: string) => timestamp(name, { withTimezone: true }).defaultNow().notNull();
const person = (name: string) => uuid(name).references(() => Constituents.id, { onDelete: "set null" });

export type PostStatusName = "draft" | "in_review" | "changes" | "approved" | "scheduled" | "published" | "taken_down" | "declined";
export type ChannelStatusName = "pending" | "scheduled" | "published" | "failed" | "taken_down" | "manual";
export type PlatformName = "instagram" | "facebook" | "linkedin" | "x" | "tiktok" | "youtube" | "whatsapp";

/** What a person needs to post by hand: the words, the files to use and the steps. Built by the manual adapter. */
export interface ManualPackageJson {
  caption: string;
  altText: string;
  hashtags: string[];
  files: { assetId: string; title: string; kind: string; path: string }[];
  design: { kind: "design" | "video"; id: string } | null;
  steps: string[];
  scheduledFor: string | null;
}

/** An account YPF posts to. `mode` is "manual" until a real platform adapter (OAuth) is added; no password or token is ever stored for manual accounts. */
export const StudioSocialAccounts = studio.table(
  "social_accounts",
  {
    id: uuid().defaultRandom().primaryKey(),
    platform: text().$type<PlatformName>().notNull(),
    name: text().notNull(),
    handle: text().notNull(),
    status: text().$type<"connected" | "expired" | "not_connected">().notNull().default("not_connected"),
    mode: text().$type<"manual" | "oauth">().notNull().default("manual"),
    externalId: text("external_id"),
    /** Only for oauth accounts: encrypted with the core field encryptor. Never returned by any route. */
    tokenEncrypted: text("token_encrypted"),
    refreshEncrypted: text("refresh_encrypted"),
    scopes: text().array().notNull().default(sql`'{}'::text[]`),
    connectedBy: person("connected_by"),
    connectedAt: timestamp("connected_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdBy: person("created_by"),
    createdAt: at("created_at"),
    updatedAt: at("updated_at"),
  },
  (t) => [
    uniqueIndex("uq_studio_social_accounts_platform").on(t.platform),
    check("studio_social_accounts_platform", sql`${t.platform} IN ('instagram','facebook','linkedin','x','tiktok','youtube','whatsapp')`),
    check("studio_social_accounts_status", sql`${t.status} IN ('connected','expired','not_connected')`),
    check("studio_social_accounts_mode", sql`${t.mode} IN ('manual','oauth')`),
    check("studio_social_accounts_manual_no_token", sql`${t.mode} = 'oauth' OR (${t.tokenEncrypted} IS NULL AND ${t.refreshEncrypted} IS NULL)`),
  ],
);

export const StudioPosts = studio.table(
  "posts",
  {
    id: uuid().defaultRandom().primaryKey(),
    title: text().notNull(),
    subjectKind: text("subject_kind").$type<"design" | "video" | "photo">().notNull(),
    subjectId: uuid("subject_id").notNull(),
    /** Every library asset in the post, for the consent gate and the usage list. Kept in step with the design or video. */
    assetIds: uuid("asset_ids").array().notNull().default(sql`'{}'::uuid[]`),
    /** assetId -> face ids that are blurred in what is published. */
    blurred: jsonb().$type<Record<string, string[]>>().notNull().default({}),
    status: text().$type<PostStatusName>().notNull().default("draft"),
    declineReason: text("decline_reason"),
    sensitive: text().array().notNull().default(sql`'{}'::text[]`),
    partnerRequired: boolean("partner_required").notNull().default(false),
    /** A design id, or the photo version being published; empty for video. */
    preview: text().notNull().default(""),
    aiLabels: text("ai_labels").array().notNull().default(sql`'{}'::text[]`),
    /** Hash of what the subject is now, and of what reviewers approved. Publishing needs them equal. */
    subjectHash: text("subject_hash").notNull(),
    approvedHash: text("approved_hash"),
    approvedVersionIds: uuid("approved_version_ids").array().notNull().default(sql`'{}'::uuid[]`),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    /** Each time the content changes after review, approvals start again: a new round. */
    reviewRound: integer("review_round").notNull().default(1),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    authorId: uuid("author_id").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    createdAt: at("created_at"),
    updatedAt: at("updated_at"),
  },
  (t) => [
    check("studio_posts_status", sql`${t.status} IN ('draft','in_review','changes','approved','scheduled','published','taken_down','declined')`),
    check("studio_posts_subject", sql`${t.subjectKind} IN ('design','video','photo')`),
    check("studio_posts_title", sql`length(btrim(${t.title})) BETWEEN 1 AND 200`),
    index("idx_studio_posts_status").on(t.status, t.scheduledAt),
    index("idx_studio_posts_author").on(t.authorId),
    index("idx_studio_posts_subject").on(t.subjectKind, t.subjectId),
    index("idx_studio_posts_assets").using("gin", t.assetIds),
  ],
);

/** One row per channel of a post. */
export const StudioPostChannels = studio.table(
  "post_channels",
  {
    id: uuid().defaultRandom().primaryKey(),
    postId: uuid("post_id").notNull().references(() => StudioPosts.id, { onDelete: "cascade" }),
    platform: text().$type<PlatformName>().notNull(),
    accountId: uuid("account_id").references(() => StudioSocialAccounts.id, { onDelete: "set null" }),
    caption: text().notNull().default(""),
    altText: text("alt_text").notNull().default(""),
    hashtags: text().array().notNull().default(sql`'{}'::text[]`),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    /** One publish per channel: the key goes to the platform as its idempotency key. */
    publishKey: text("publish_key").notNull(),
    status: text().$type<ChannelStatusName>().notNull().default("pending"),
    /** For status manual: "post" = a person must post it by hand; "remove" = a person must take it down by hand. */
    manualKind: text("manual_kind").$type<"post" | "remove">(),
    manualPackage: jsonb("manual_package").$type<ManualPackageJson>(),
    externalPostId: text("external_post_id"),
    url: text(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedBy: person("published_by"),
    error: text(),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    createdAt: at("created_at"),
    updatedAt: at("updated_at"),
  },
  (t) => [
    uniqueIndex("uq_studio_post_channels_key").on(t.publishKey),
    uniqueIndex("uq_studio_post_channels_platform").on(t.postId, t.platform),
    check("studio_post_channels_status", sql`${t.status} IN ('pending','scheduled','published','failed','taken_down','manual')`),
    check("studio_post_channels_manual", sql`(${t.status} = 'manual') = (${t.manualKind} IS NOT NULL)`),
    check("studio_post_channels_platform", sql`${t.platform} IN ('instagram','facebook','linkedin','x','tiktok','youtube','whatsapp')`),
    index("idx_studio_post_channels_due").on(t.status, t.scheduledAt),
  ],
);

/** A decision on a post in one review round. */
export const StudioReviews = studio.table(
  "reviews",
  {
    id: uuid().defaultRandom().primaryKey(),
    postId: uuid("post_id").notNull().references(() => StudioPosts.id, { onDelete: "cascade" }),
    round: integer().notNull(),
    reviewerId: uuid("reviewer_id").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    decision: text().$type<"approve" | "changes" | "decline">().notNull(),
    note: text().notNull().default(""),
    /** The content hash the reviewer was looking at. */
    subjectHash: text("subject_hash").notNull(),
    at: at("at"),
  },
  (t) => [
    uniqueIndex("uq_studio_reviews_once").on(t.postId, t.round, t.reviewerId),
    check("studio_reviews_decision", sql`${t.decision} IN ('approve','changes','decline')`),
  ],
);

/** Comments on a post; an anchor pins one to a point on the picture (percent). */
export const StudioReviewComments = studio.table(
  "review_comments",
  {
    id: uuid().defaultRandom().primaryKey(),
    postId: uuid("post_id").notNull().references(() => StudioPosts.id, { onDelete: "cascade" }),
    authorId: uuid("author_id").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    body: text().notNull(),
    anchor: jsonb().$type<{ x: number; y: number }>(),
    resolved: boolean().notNull().default(false),
    resolvedBy: person("resolved_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: at("created_at"),
  },
  (t) => [
    check("studio_review_comments_body", sql`length(btrim(${t.body})) BETWEEN 1 AND 2000`),
    check("studio_review_comments_anchor", sql`${t.anchor} IS NULL OR (jsonb_typeof(${t.anchor}->'x') = 'number' AND jsonb_typeof(${t.anchor}->'y') = 'number')`),
    index("idx_studio_review_comments_post").on(t.postId, t.createdAt),
  ],
);

/** What happened to a post, in words (the History panel). */
export const StudioPostEvents = studio.table(
  "post_events",
  {
    id: uuid().defaultRandom().primaryKey(),
    postId: uuid("post_id").notNull().references(() => StudioPosts.id, { onDelete: "cascade" }),
    byId: person("by_id"),
    text: text().notNull(),
    at: at("at"),
  },
  (t) => [index("idx_studio_post_events_post").on(t.postId, t.at)],
);

/** A partner outside YPF approving a post through a private link. Only the token's hash is looked up; the token is kept encrypted so the team can copy the link again. */
export const StudioPartnerApprovals = studio.table(
  "partner_approvals",
  {
    id: uuid().defaultRandom().primaryKey(),
    postId: uuid("post_id").notNull().references(() => StudioPosts.id, { onDelete: "cascade" }),
    partner: text().notNull(),
    email: text().notNull(),
    tokenHash: text("token_hash").notNull(),
    tokenEncrypted: text("token_encrypted").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    status: text().$type<"pending" | "approved" | "changes">().notNull().default("pending"),
    note: text().notNull().default(""),
    decidedByName: text("decided_by_name"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    requestedBy: uuid("requested_by").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    requestedAt: at("requested_at"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("uq_studio_partner_approvals_token").on(t.tokenHash),
    check("studio_partner_approvals_status", sql`${t.status} IN ('pending','approved','changes')`),
    index("idx_studio_partner_approvals_post").on(t.postId),
  ],
);

/** One row per channel taken down (or cancelled before it went out). A manual result is a task until someone marks it done. */
export const StudioTakedowns = studio.table(
  "takedowns",
  {
    id: uuid().defaultRandom().primaryKey(),
    postId: uuid("post_id").notNull().references(() => StudioPosts.id, { onDelete: "cascade" }),
    postChannelId: uuid("post_channel_id").notNull().references(() => StudioPostChannels.id, { onDelete: "cascade" }),
    reasonKind: text("reason_kind").$type<"consent_withdrawn" | "error" | "other">().notNull(),
    reason: text().notNull(),
    requestedBy: person("requested_by"),
    result: text().$type<"deleted" | "cancelled" | "manual_task" | "failed">().notNull(),
    detail: text(),
    doneAt: timestamp("done_at", { withTimezone: true }),
    doneBy: person("done_by"),
    createdAt: at("created_at"),
  },
  (t) => [
    check("studio_takedowns_reason", sql`${t.reasonKind} IN ('consent_withdrawn','error','other')`),
    check("studio_takedowns_result", sql`${t.result} IN ('deleted','cancelled','manual_task','failed')`),
    index("idx_studio_takedowns_open").on(t.result, t.doneAt),
    index("idx_studio_takedowns_post").on(t.postId),
  ],
);
