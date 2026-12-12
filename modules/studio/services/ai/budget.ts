/**
 * Reading the AI budget: the limits in force, what has been spent, and the price list.
 * A month is "YYYY-MM" in UTC (Ghana is UTC+0).
 */
import { and, desc, eq, lte, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import type { DbOrTx } from "@/modules/core/public";
import { StudioAiBudgets, StudioAiPersonLimits, StudioAiPrices, StudioAiUsage } from "../../db/schema";
import { AI_CATALOG, FALLBACK_PRICE, defaultPrices } from "./catalog";

/** Used until the comms lead sets a budget: small on purpose, inside the GHS 1,000 to 2,000 range 07-ai-capabilities suggests. */
export const DEFAULT_BUDGET = { cap: "1000.00", perUser: "250.00" } as const;

export const monthOf = (d: Date = new Date()) => d.toISOString().slice(0, 7);

export interface BudgetRow {
  month: string;
  cap: string;
  perUser: string;
  /** False until someone has saved a budget (the defaults apply). */
  set: boolean;
}

/** The limits for a month: its own row, else the latest earlier one, else the defaults. */
export async function budgetFor(month: string, db: DbOrTx = dbClient.db): Promise<BudgetRow> {
  const [row] = await db.select().from(StudioAiBudgets).where(lte(StudioAiBudgets.month, month)).orderBy(desc(StudioAiBudgets.month)).limit(1);
  return row ? { month, cap: row.capGhs, perUser: row.perUserCapGhs, set: true } : { month, cap: DEFAULT_BUDGET.cap, perUser: DEFAULT_BUDGET.perUser, set: false };
}

/** Personal limits (user id to limit). */
export async function personLimits(db: DbOrTx = dbClient.db): Promise<Map<string, string>> {
  const rows = await db.select().from(StudioAiPersonLimits);
  return new Map(rows.map((r) => [r.userId, r.limitGhs]));
}

export async function limitFor(userId: string, perUser: string, db: DbOrTx = dbClient.db): Promise<{ limit: string; custom: boolean }> {
  const [row] = await db.select({ l: StudioAiPersonLimits.limitGhs }).from(StudioAiPersonLimits).where(eq(StudioAiPersonLimits.userId, userId));
  return row ? { limit: row.l, custom: true } : { limit: perUser, custom: false };
}

/** Total spent in a month, optionally by one person (as "0.00"-style strings). */
export async function spentIn(month: string, userId?: string, db: DbOrTx = dbClient.db): Promise<string> {
  const [r] = await db
    .select({ s: sql<string>`coalesce(sum(${StudioAiUsage.costGhs}), 0)::numeric(14,2)::text` })
    .from(StudioAiUsage)
    .where(and(eq(StudioAiUsage.month, month), userId ? eq(StudioAiUsage.userId, userId) : undefined));
  return r?.s ?? "0.00";
}

/** The price in force for every feature at `at` (latest row in the price history, else the default). */
export async function priceList(at: Date = new Date(), db: DbOrTx = dbClient.db): Promise<Record<string, string>> {
  const rows = await db.select().from(StudioAiPrices).where(lte(StudioAiPrices.validFrom, at)).orderBy(desc(StudioAiPrices.validFrom));
  const out = defaultPrices();
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.featureKey)) continue;
    seen.add(r.featureKey);
    out[r.featureKey] = r.priceGhs;
  }
  return out;
}

export async function priceOfFeature(featureKey: string, db: DbOrTx = dbClient.db): Promise<string> {
  const [row] = await db
    .select({ p: StudioAiPrices.priceGhs })
    .from(StudioAiPrices)
    .where(and(eq(StudioAiPrices.featureKey, featureKey), lte(StudioAiPrices.validFrom, new Date())))
    .orderBy(desc(StudioAiPrices.validFrom))
    .limit(1);
  return row?.p ?? AI_CATALOG[featureKey]?.price ?? FALLBACK_PRICE;
}
