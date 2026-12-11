/**
 * The spend guard every Studio AI feature calls.
 *
 *   const { priceGhs } = await guardAiSpend({ userId, featureKey: "studio.captions" });  // before the call
 *   ...call the AI gateway...
 *   await recordAiSpend({ userId, featureKey, refKind: "post", refId, db: tx });          // after it worked
 *
 * The guard refuses (402 AI_BUDGET_EXCEEDED) when the action would take the month past
 * YPF's limit or the person past theirs. The record is written in the caller's
 * transaction, so a failed save leaves no charge. Two people checking at the same
 * moment can overshoot by one action; the next check stops everyone.
 */
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { StudioAiUsage } from "../../db/schema";
import { budgetFor, limitFor, monthOf, priceOfFeature, spentIn } from "./budget";
import { fromCents, toCents } from "./catalog";

export interface AiSpendInput {
  userId: string;
  /** e.g. "studio.captions", "studio.brand_check", "studio.assistant" */
  featureKey: string;
  /** Quantity of the feature's unit (images, minutes). Default 1. */
  units?: number;
}

/** The cost of `units` at `price`, rounded up to the next pesewa so tiny uses are never free. */
export function costOf(price: string, units = 1): string {
  return fromCents(Math.ceil(toCents(price) * units - 1e-6));
}

function checkUnits(units: number | undefined): number {
  const u = units ?? 1;
  if (!Number.isFinite(u) || u <= 0 || u > 100_000) throw new ApiError("Check how much of this AI action is being used.", 400, "AI_UNITS");
  return u;
}

export async function guardAiSpend(input: AiSpendInput): Promise<{ priceGhs: string }> {
  const units = checkUnits(input.units);
  const cost = costOf(await priceOfFeature(input.featureKey), units);
  if (toCents(cost) === 0) return { priceGhs: cost };
  const month = monthOf();
  const budget = await budgetFor(month);
  const [total, mine, mineLimit] = await Promise.all([spentIn(month), spentIn(month, input.userId), limitFor(input.userId, budget.perUser)]);
  if (toCents(total) + toCents(cost) > toCents(budget.cap)) {
    throw new ApiError(
      `This month's AI budget (GHS ${budget.cap}) is used up. The comms lead can raise it in Settings → AI budget.`,
      402,
      "AI_BUDGET_EXCEEDED",
    );
  }
  if (toCents(mine) + toCents(cost) > toCents(mineLimit.limit)) {
    throw new ApiError(`You've reached your AI limit for this month (GHS ${mineLimit.limit}). Ask the comms lead.`, 402, "AI_BUDGET_EXCEEDED");
  }
  return { priceGhs: cost };
}

export async function recordAiSpend(
  input: AiSpendInput & { refKind?: string; refId?: string; subject?: string; db?: DbOrTx },
): Promise<{ id: string; costGhs: string }> {
  const units = checkUnits(input.units);
  const db = input.db ?? dbClient.db;
  const cost = costOf(await priceOfFeature(input.featureKey, db), units);
  const [row] = await db
    .insert(StudioAiUsage)
    .values({
      userId: input.userId,
      featureKey: input.featureKey,
      units: String(units),
      costGhs: cost,
      subject: (input.subject ?? "").slice(0, 160),
      refKind: input.refKind ?? null,
      refId: input.refId ?? null,
      month: monthOf(),
    })
    .returning({ id: StudioAiUsage.id });
  return { id: row.id, costGhs: cost };
}

/** Whole-number helper for tests and reports. */
export const sumCosts = (rows: { costGhs: string }[]) => fromCents(rows.reduce((n, r) => n + toCents(r.costGhs), 0));
