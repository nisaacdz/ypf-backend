/**
 * YPF Studio schema: insights and email (migration 0072).
 *
 * `post_stats`: numbers a person types in for one published channel, as the platform showed them on a date
 * (running totals, so the latest entry per channel is the one counted). Nothing here is fetched or estimated.
 * `email_sent`: which notifications were already emailed to whom, so none goes twice.
 */
import { sql } from "drizzle-orm";
import { check, date, index, integer, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { studio } from "./base";
import { StudioPostChannels } from "./publishing";

export const StudioPostStats = studio.table(
  "post_stats",
  {
    id: uuid().defaultRandom().primaryKey(),
    postChannelId: uuid("post_channel_id").notNull().references(() => StudioPostChannels.id, { onDelete: "cascade" }),
    /** The day the platform showed these totals. */
    statDate: date("stat_date", { mode: "string" }).notNull(),
    reach: integer(),
    impressions: integer(),
    engagements: integer(),
    views: integer(),
    clicks: integer(),
    shares: integer(),
    enteredBy: uuid("entered_by").references(() => Constituents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_studio_post_stats_day").on(t.postChannelId, t.statDate),
    index("idx_studio_post_stats_channel").on(t.postChannelId, t.statDate),
    check("studio_post_stats_nonneg", sql`coalesce(${t.reach},0) >= 0 AND coalesce(${t.impressions},0) >= 0 AND coalesce(${t.engagements},0) >= 0 AND coalesce(${t.views},0) >= 0 AND coalesce(${t.clicks},0) >= 0 AND coalesce(${t.shares},0) >= 0`),
    check("studio_post_stats_any", sql`${t.reach} IS NOT NULL OR ${t.impressions} IS NOT NULL OR ${t.engagements} IS NOT NULL OR ${t.views} IS NOT NULL OR ${t.clicks} IS NOT NULL OR ${t.shares} IS NOT NULL`),
  ],
);

/** One row per notification emailed to one person. `batchId` groups the notifications that went in one email. */
export const StudioEmailSent = studio.table(
  "email_sent",
  {
    constituentId: uuid("constituent_id").notNull().references(() => Constituents.id, { onDelete: "cascade" }),
    noteKey: text("note_key").notNull(),
    batchId: uuid("batch_id").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.constituentId, t.noteKey] }), index("idx_studio_email_sent_recent").on(t.constituentId, t.sentAt)],
);
