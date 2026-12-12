/**
 * YPF Studio schema: AI budget, usage, prices and assistant conversations.
 * Tables are prefixed `Studio`; see base.ts. Hand-written SQL in
 * db/migrations/0070_studio_ai_budget.sql is what runs; keep both identical.
 */
import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, numeric, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { Constituents } from "../../../../db/schema/core";
import { studio } from "./base";

const ghs = (name: string) => numeric(name, { precision: 12, scale: 2 });

/** The monthly limits. One row per month a change was made; a month without a row uses the latest earlier one. */
export const StudioAiBudgets = studio.table(
  "ai_budgets",
  {
    month: text().primaryKey(),
    capGhs: ghs("cap_ghs").notNull(),
    perUserCapGhs: ghs("per_user_cap_ghs").notNull(),
    raisedBy: uuid("raised_by").references(() => Constituents.id, { onDelete: "set null" }),
    reason: text().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check("studio_ai_budgets_month", sql`${t.month} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    check("studio_ai_budgets_caps", sql`${t.capGhs} >= 0 AND ${t.perUserCapGhs} >= 0 AND ${t.perUserCapGhs} <= ${t.capGhs}`),
  ],
);

/** A personal monthly limit that replaces the standard per-person limit. */
export const StudioAiPersonLimits = studio.table(
  "ai_person_limits",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    limitGhs: ghs("limit_ghs").notNull(),
    setBy: uuid("set_by").references(() => Constituents.id, { onDelete: "set null" }),
    reason: text().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [check("studio_ai_person_limits_limit", sql`${t.limitGhs} >= 0`)],
);

/** One row per AI action that ran (written in the caller's transaction, after the gateway succeeded). */
export const StudioAiUsage = studio.table(
  "ai_usage",
  {
    id: uuid().defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "restrict" }),
    featureKey: text("feature_key").notNull(),
    units: numeric({ precision: 12, scale: 3 }).notNull().default("1"),
    costGhs: ghs("cost_ghs").notNull(),
    /** What it was for, shown in the usage list (never personal data). */
    subject: text().notNull().default(""),
    refKind: text("ref_kind"),
    refId: text("ref_id"),
    month: text().notNull(),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_studio_ai_usage_month").on(t.month, t.userId),
    index("idx_studio_ai_usage_at").on(t.at),
    check("studio_ai_usage_cost", sql`${t.costGhs} >= 0 AND ${t.units} > 0`),
  ],
);

/** Price history. The price in force for a feature is its latest row with valid_from in the past. */
export const StudioAiPrices = studio.table(
  "ai_prices",
  {
    id: uuid().defaultRandom().primaryKey(),
    featureKey: text("feature_key").notNull(),
    unit: text().notNull(),
    priceGhs: ghs("price_ghs").notNull(),
    validFrom: timestamp("valid_from", { withTimezone: true }).defaultNow().notNull(),
    setBy: uuid("set_by").references(() => Constituents.id, { onDelete: "set null" }),
    reason: text().notNull(),
  },
  (t) => [
    uniqueIndex("uq_studio_ai_prices_feature_from").on(t.featureKey, t.validFrom),
    check("studio_ai_prices_price", sql`${t.priceGhs} >= 0`),
  ],
);

/** Months already reported to Finance (so the report goes out once). */
export const StudioAiSpendReports = studio.table("ai_spend_reports", {
  month: text().primaryKey(),
  totalGhs: ghs("total_ghs").notNull(),
  uses: integer().notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true }).defaultNow().notNull(),
});

/** A person's conversation with the Studio assistant. */
export const StudioAiChats = studio.table(
  "ai_chats",
  {
    id: uuid().defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    title: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("idx_studio_ai_chats_owner").on(t.ownerId, t.updatedAt)],
);

export const StudioAiChatMessages = studio.table(
  "ai_chat_messages",
  {
    id: uuid().defaultRandom().primaryKey(),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => StudioAiChats.id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    role: text().notNull(),
    text: text().notNull(),
    /** Result cards the screen shows under a reply (rows and links worked out by the server). */
    cards: jsonb().$type<unknown[]>(),
    followUps: jsonb("follow_ups").$type<string[]>(),
    /** Library asset ids the person attached. Only ids: the media itself is never sent to an AI provider. */
    attachments: jsonb().$type<string[]>(),
    /** Names of brief documents the person attached (their text is not kept). */
    docs: jsonb().$type<string[]>(),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_studio_ai_chat_messages_seq").on(t.chatId, t.seq),
    check("studio_ai_chat_messages_role", sql`${t.role} IN ('user', 'assistant')`),
  ],
);

export const StudioAiChatShares = studio.table(
  "ai_chat_shares",
  {
    chatId: uuid("chat_id")
      .notNull()
      .references(() => StudioAiChats.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    sharedBy: uuid("shared_by").references(() => Constituents.id, { onDelete: "set null" }),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.chatId, t.userId] }), index("idx_studio_ai_chat_shares_user").on(t.userId)],
);
