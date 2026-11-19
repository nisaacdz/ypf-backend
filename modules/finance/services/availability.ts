/**
 * "Is there money for this?" for proposed spending, checked at request
 * time instead of discovered at month end.
 *
 * Budget:  available = budget line − posted actuals − open commitments
 *          (within the fiscal year, matching the line's dimensions)
 * Funds:   for donor-restricted funds, available = money received into the
 *          fund − spent from it − committed against it (all time)
 *
 * Callers hold `lockBudget()` while checking and committing, so two
 * requests can't both take the last of a budget line.
 */
import { and, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { ApiError } from "@/shared/types";
import type { DbOrTx, Tx } from "@/modules/core/public";
import { Accounts, BudgetLines, Budgets, Commitments, FiscalYears, Funds, JournalEntries, JournalLines } from "../db/schema";
import { BUDGET_DIMS, matchBudgetLine, splitOf, type BudgetDim, type DimValues } from "../domain/budget";
import { fromUnits, normalise, toUnits } from "../domain/money";

export type FiscalYearRow = typeof FiscalYears.$inferSelect;

export async function fiscalYearFor(db: DbOrTx, entityId: string, date: string): Promise<FiscalYearRow> {
  const [fy] = await db
    .select()
    .from(FiscalYears)
    .where(and(eq(FiscalYears.entityId, entityId), lte(FiscalYears.startDate, date), gte(FiscalYears.endDate, date)));
  if (!fy) throw new ApiError(`No fiscal year covers ${date}. Set it up first.`, 422, "NO_FISCAL_YEAR");
  return fy;
}

/** Serialises availability checks per entity and fiscal year (transaction-scoped). */
export async function lockBudget(tx: Tx, entityId: string, fiscalYearId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fin.budget'), hashtext(${`${entityId}:${fiscalYearId}`}))`);
}

export async function approvedBudget(db: DbOrTx, entityId: string, fiscalYearId: string) {
  const [budget] = await db
    .select()
    .from(Budgets)
    .where(and(eq(Budgets.entityId, entityId), eq(Budgets.fiscalYearId, fiscalYearId), eq(Budgets.status, "APPROVED")));
  if (!budget) return null;
  const lines = await db.select().from(BudgetLines).where(eq(BudgetLines.budgetId, budget.id));
  return { budget, lines };
}

const LINE_COL: Record<BudgetDim, AnyPgColumn> = {
  fundId: JournalLines.fundId,
  projectId: JournalLines.projectId,
  eventId: JournalLines.eventId,
  chapterId: JournalLines.chapterId,
  committeeId: JournalLines.committeeId,
  departmentId: JournalLines.departmentId,
};
const COMMIT_COL: Record<BudgetDim, AnyPgColumn> = {
  fundId: Commitments.fundId,
  projectId: Commitments.projectId,
  eventId: Commitments.eventId,
  chapterId: Commitments.chapterId,
  committeeId: Commitments.committeeId,
  departmentId: Commitments.departmentId,
};

function dimConditions(cols: Record<BudgetDim, AnyPgColumn>, dims: DimValues, split: BudgetDim[]): SQL[] {
  return split.map((d) => eq(cols[d], dims[d] as string));
}

/** Posted spend (debit − credit) on an account within a fiscal year, for these dimensions. */
export async function actualSpend(db: DbOrTx, fy: FiscalYearRow, accountId: string, dims: DimValues, split: BudgetDim[]): Promise<string> {
  const [r] = await db
    .select({ v: sql<string>`coalesce(sum(${JournalLines.debit} - ${JournalLines.credit}), 0)::text` })
    .from(JournalLines)
    .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
    .where(
      and(
        eq(JournalEntries.entityId, fy.entityId),
        eq(JournalEntries.status, "POSTED"),
        gte(JournalEntries.postingDate, fy.startDate),
        lte(JournalEntries.postingDate, fy.endDate),
        eq(JournalLines.accountId, accountId),
        ...dimConditions(LINE_COL, dims, split),
      ),
    );
  return normalise(r.v);
}

/** Open commitments (amount − consumed) on an account within a fiscal year, for these dimensions. */
export async function committedSpend(db: DbOrTx, fy: FiscalYearRow, accountId: string, dims: DimValues, split: BudgetDim[]): Promise<string> {
  const [r] = await db
    .select({ v: sql<string>`coalesce(sum(${Commitments.amount} - ${Commitments.consumed}), 0)::text` })
    .from(Commitments)
    .where(
      and(
        eq(Commitments.fiscalYearId, fy.id),
        eq(Commitments.status, "OPEN"),
        eq(Commitments.accountId, accountId),
        ...dimConditions(COMMIT_COL, dims, split),
      ),
    );
  return normalise(r.v);
}

/** Money still available in a donor-restricted fund (received − spent − committed). */
export async function restrictedFundAvailable(db: DbOrTx, entityId: string, fundId: string): Promise<string> {
  const [ledger] = await db
    .select({
      v: sql<string>`coalesce(sum(CASE WHEN ${Accounts.type} IN ('REVENUE', 'NET_ASSETS') THEN ${JournalLines.credit} - ${JournalLines.debit}
                                       WHEN ${Accounts.type} = 'EXPENSE' THEN -(${JournalLines.debit} - ${JournalLines.credit})
                                       ELSE 0 END), 0)::text`,
    })
    .from(JournalLines)
    .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
    .innerJoin(Accounts, eq(JournalLines.accountId, Accounts.id))
    .where(and(eq(JournalEntries.entityId, entityId), eq(JournalEntries.status, "POSTED"), eq(JournalLines.fundId, fundId)));
  const [committed] = await db
    .select({ v: sql<string>`coalesce(sum(${Commitments.amount} - ${Commitments.consumed}), 0)::text` })
    .from(Commitments)
    .where(and(eq(Commitments.entityId, entityId), eq(Commitments.status, "OPEN"), eq(Commitments.fundId, fundId)));
  return fromUnits(toUnits(normalise(ledger.v)) - toUnits(normalise(committed.v)));
}

// ─── The check ──────────────────────────────────────────────────────────────

export interface ProposedSpend extends DimValues {
  accountId: string;
  amount: string;
}

export interface BudgetGroupResult {
  budgetLineId: string | null;
  accountId: string;
  dims: DimValues;
  budgeted: boolean;
  requested: string;
  budget: string;
  actual: string;
  committed: string;
  available: string;
  remainingAfter: string;
  ok: boolean;
}

export interface FundResult {
  fundId: string;
  code: string;
  requested: string;
  available: string;
  remainingAfter: string;
  ok: boolean;
}

export interface AvailabilityResult {
  fiscalYear: number;
  hasBudget: boolean;
  budgetId: string | null;
  controlLevel: "HARD" | "SOFT" | null;
  groups: BudgetGroupResult[];
  funds: FundResult[];
  overBudget: boolean;
  fundExceeded: boolean;
}

export async function checkAvailability(
  db: DbOrTx,
  entityId: string,
  date: string,
  proposed: ProposedSpend[],
): Promise<AvailabilityResult> {
  const fy = await fiscalYearFor(db, entityId, date);
  const active = await approvedBudget(db, entityId, fy.id);

  // Group proposed lines by the budget line that governs them.
  const groups = new Map<string, { budgetLineId: string | null; accountId: string; dims: DimValues; split: BudgetDim[]; budget: string; budgeted: boolean; units: bigint }>();
  for (const p of proposed) {
    const match = active ? matchBudgetLine(active.lines, p.accountId, p) : undefined;
    const split = match ? splitOf(match) : BUDGET_DIMS.filter((d) => p[d]);
    const dims = Object.fromEntries(split.map((d) => [d, p[d] ?? null])) as DimValues;
    const key = match ? match.id : `unbudgeted|${p.accountId}|${split.map((d) => `${d}=${p[d]}`).join(",")}`;
    const g = groups.get(key) ?? {
      budgetLineId: match ? match.id : null,
      accountId: p.accountId,
      dims,
      split,
      budget: match ? normalise(match.amount) : "0.00",
      budgeted: !!match,
      units: 0n,
    };
    g.units += toUnits(p.amount);
    groups.set(key, g);
  }

  const groupResults: BudgetGroupResult[] = [];
  for (const g of groups.values()) {
    const [actual, committed] = await Promise.all([
      actualSpend(db, fy, g.accountId, g.dims, g.split),
      committedSpend(db, fy, g.accountId, g.dims, g.split),
    ]);
    const available = toUnits(g.budget) - toUnits(actual) - toUnits(committed);
    const after = available - g.units;
    groupResults.push({
      budgetLineId: g.budgetLineId,
      accountId: g.accountId,
      dims: g.dims,
      budgeted: g.budgeted,
      requested: fromUnits(g.units),
      budget: g.budget,
      actual,
      committed,
      available: fromUnits(available),
      remainingAfter: fromUnits(after),
      ok: g.budgeted && after >= 0n,
    });
  }

  // Donor-restricted funds can never be overspent.
  const byFund = new Map<string, bigint>();
  for (const p of proposed) if (p.fundId) byFund.set(p.fundId, (byFund.get(p.fundId) ?? 0n) + toUnits(p.amount));
  const fundRows = byFund.size
    ? await db.select().from(Funds).where(and(eq(Funds.entityId, entityId), inArray(Funds.id, [...byFund.keys()])))
    : [];
  const fundResults: FundResult[] = [];
  for (const f of fundRows) {
    if (f.restriction === "UNRESTRICTED") continue;
    const available = toUnits(await restrictedFundAvailable(db, entityId, f.id));
    const requested = byFund.get(f.id)!;
    fundResults.push({
      fundId: f.id,
      code: f.code,
      requested: fromUnits(requested),
      available: fromUnits(available),
      remainingAfter: fromUnits(available - requested),
      ok: available - requested >= 0n,
    });
  }

  return {
    fiscalYear: fy.year,
    hasBudget: !!active,
    budgetId: active?.budget.id ?? null,
    controlLevel: (active?.budget.controlLevel as "HARD" | "SOFT" | undefined) ?? null,
    groups: groupResults,
    funds: fundResults,
    overBudget: groupResults.some((g) => !g.ok),
    fundExceeded: fundResults.some((f) => !f.ok),
  };
}
