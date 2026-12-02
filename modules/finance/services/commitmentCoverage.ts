/**
 * Drawing spending down against what was already committed.
 *
 * Claims, bills and advance retirements that follow an approved spend
 * request (or a cash advance) shouldn't be budget-checked twice: they
 * consume that request's commitments first, line by line (same account and
 * dimensions). Only what's left over ("uncovered") needs a fresh budget
 * check. Consuming is applied at final approval.
 */
import { and, eq, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "@/modules/core/public";
import { Commitments, SpendRequestLines } from "../db/schema";
import { BUDGET_DIMS, type DimValues } from "../domain/budget";
import { fromUnits, normalise, toUnits } from "../domain/money";
import { ADVANCE_SOURCE } from "./advances";

export type CommitmentRow = typeof Commitments.$inferSelect;

export interface Coverage {
  /** Amount to consume per commitment id. */
  draws: Map<string, bigint>;
  /** Parts of lines not covered, for a budget check. */
  uncovered: { accountId: string; amount: string; dims: DimValues }[];
}

export async function openCommitmentsFor(db: DbOrTx, link: { spendRequestId?: string | null; advanceId?: string | null }): Promise<CommitmentRow[]> {
  if (link.spendRequestId) {
    const rows = await db
      .select({ c: Commitments })
      .from(Commitments)
      .innerJoin(SpendRequestLines, eq(Commitments.sourceId, SpendRequestLines.id))
      .where(and(eq(SpendRequestLines.requestId, link.spendRequestId), eq(Commitments.status, "OPEN")));
    return rows.map((r) => r.c);
  }
  if (link.advanceId) {
    return db
      .select()
      .from(Commitments)
      .where(and(eq(Commitments.sourceType, ADVANCE_SOURCE), eq(Commitments.sourceId, link.advanceId), eq(Commitments.status, "OPEN")));
  }
  return [];
}

const sameDims = (a: DimValues, b: DimValues) => BUDGET_DIMS.every((d) => (a[d] ?? null) === (b[d] ?? null));

/** Pure allocation of spending lines to open commitments. */
export function allocate(commitments: CommitmentRow[], lines: (DimValues & { accountId: string; amount: string })[]): Coverage {
  const draws = new Map<string, bigint>();
  const uncovered: Coverage["uncovered"] = [];
  const remaining = new Map(commitments.map((c) => [c.id, toUnits(normalise(c.amount)) - toUnits(normalise(c.consumed))]));
  for (const l of lines) {
    let left = toUnits(normalise(l.amount));
    for (const c of commitments) {
      if (left === 0n) break;
      if (c.accountId !== l.accountId || !sameDims(c, l)) continue;
      const avail = remaining.get(c.id)!;
      const take = avail < left ? avail : left;
      if (take > 0n) {
        draws.set(c.id, (draws.get(c.id) ?? 0n) + take);
        remaining.set(c.id, avail - take);
        left -= take;
      }
    }
    if (left > 0n) uncovered.push({ accountId: l.accountId, amount: fromUnits(left), dims: Object.fromEntries(BUDGET_DIMS.map((d) => [d, l[d] ?? null])) });
  }
  return { draws, uncovered };
}

/** Applies the draws: consumed += amount, closing commitments that are used up. */
export async function consume(tx: Tx, draws: Map<string, bigint>): Promise<void> {
  for (const [commitmentId, units] of draws) {
    const amt = fromUnits(units);
    await tx
      .update(Commitments)
      .set({
        consumed: sql`${Commitments.consumed} + ${amt}::numeric`,
        status: sql`CASE WHEN ${Commitments.consumed} + ${amt}::numeric >= ${Commitments.amount} THEN 'CLOSED' ELSE 'OPEN' END`,
        closedAt: sql`CASE WHEN ${Commitments.consumed} + ${amt}::numeric >= ${Commitments.amount} THEN now() ELSE NULL END`,
      })
      .where(eq(Commitments.id, commitmentId));
  }
}
