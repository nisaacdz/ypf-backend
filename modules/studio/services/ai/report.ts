/**
 * AI spend reported to Finance.
 *
 * Studio never posts to the ledger. Once a month has closed, `publishMonthlySpend`
 * publishes the domain event `studio.ai.spend_month` (once per month, recorded in
 * studio.ai_spend_reports), which Finance can subscribe to and book as a software
 * expense. The same figures are available to the comms lead and board oversight
 * at GET /api/v1/studio/ai/spend-summary?month=YYYY-MM, which also covers the month in progress.
 *
 *   studio.ai.spend_month  aggregate { type: "studio_ai_spend", id: "YYYY-MM" }
 *     payload { month, currency: "GHS", totalGhs, uses, capGhs, byFeature: [{ feature, costGhs, uses }] }
 *
 * Totals and features only: no names and no prompts.
 */
import { desc, eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { publishEvent, recordAuditEvent, requestOutboxDrain, systemActor } from "@/modules/core/public";
import { StudioAiSpendReports, StudioAiUsage } from "../../db/schema";
import { StudioEvents } from "../events";
import { budgetFor, monthOf } from "./budget";

export interface SpendSummary {
  month: string;
  currency: "GHS";
  totalGhs: string;
  uses: number;
  capGhs: string;
  byFeature: { feature: string; costGhs: string; uses: number }[];
  reportedToFinance: boolean;
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function spendSummary(month: string): Promise<SpendSummary> {
  if (!MONTH.test(month)) throw new ApiError("Use a month like 2026-12", 400);
  const rows = await dbClient.db
    .select({
      feature: StudioAiUsage.featureKey,
      cost: sql<string>`sum(${StudioAiUsage.costGhs})::numeric(14,2)::text`,
      uses: sql<number>`count(*)::int`,
    })
    .from(StudioAiUsage)
    .where(eq(StudioAiUsage.month, month))
    .groupBy(StudioAiUsage.featureKey)
    .orderBy(desc(sql`sum(${StudioAiUsage.costGhs})`));
  const total = rows.reduce((n, r) => n + Math.round(Number(r.cost) * 100), 0);
  const [sent] = await dbClient.db.select({ m: StudioAiSpendReports.month }).from(StudioAiSpendReports).where(eq(StudioAiSpendReports.month, month));
  return {
    month,
    currency: "GHS",
    totalGhs: (total / 100).toFixed(2),
    uses: rows.reduce((n, r) => n + r.uses, 0),
    capGhs: (await budgetFor(month)).cap,
    byFeature: rows.map((r) => ({ feature: r.feature, costGhs: r.cost, uses: r.uses })),
    reportedToFinance: !!sent,
  };
}

/** Publishes the month's total for Finance. Safe to call twice: a month goes out once. Only closed months are sent. */
export async function publishMonthlySpend(month: string): Promise<{ published: boolean; summary: SpendSummary }> {
  const summary = await spendSummary(month);
  if (month >= monthOf()) return { published: false, summary };
  const published = await dbClient.db.transaction(async (tx) => {
    const [claimed] = await tx
      .insert(StudioAiSpendReports)
      .values({ month, totalGhs: summary.totalGhs, uses: summary.uses })
      .onConflictDoNothing()
      .returning({ m: StudioAiSpendReports.month });
    if (!claimed) return false;
    await publishEvent(tx, {
      type: StudioEvents.AI_SPEND_MONTH,
      aggregate: { type: "studio_ai_spend", id: month },
      payload: { month, currency: "GHS", totalGhs: summary.totalGhs, uses: summary.uses, capGhs: summary.capGhs, byFeature: summary.byFeature },
      actor: systemActor("studio-ai-report"),
    });
    await recordAuditEvent(tx, {
      actor: systemActor("studio-ai-report"),
      module: "studio",
      action: "ai_spend.reported",
      resource: { type: "ai_budget", id: month },
      after: { totalGhs: summary.totalGhs, uses: summary.uses },
    });
    return true;
  });
  if (published) void requestOutboxDrain();
  return { published, summary: { ...summary, reportedToFinance: published || summary.reportedToFinance } };
}

/** The previous month, for the scheduled job on the 1st. */
export function previousMonth(now: Date = new Date()): string {
  return monthOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
}

