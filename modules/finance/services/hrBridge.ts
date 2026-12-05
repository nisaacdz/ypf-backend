/**
 * What YPF People asks YPF Finance:
 *   - is there staff budget left for a new hire (requests to hire)?
 *   - what does a leaver still owe or get back (advances, unpaid claims)?
 *   - post an approved pay run's cost to the ledger (one system journal per run)
 * Apart from that journal, People never changes Finance records.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Actor, Tx } from "@/modules/core/public";
import dbClient from "@/configs/db";
import { Accounts, CashAdvances, ExpenseClaims } from "../db/schema";
import { fromUnits, normalise, toUnits } from "../domain/money";
import { actualSpend, approvedBudget, committedSpend, fiscalYearFor } from "./availability";
import { splitOf } from "../domain/budget";
import { getEntityByCode, YPF_GHANA } from "./setup";
import { accountIdByCode } from "./cash";
import { withDefaultFund } from "./accounts";
import { postSystemJournal } from "./journals";

const SALARIES = "6100";

const ghs = (v: string) => `GHS ${Number(v).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Staff budget check for a request to hire: the monthly cost × months left in
 * the year from the start date, against what's left on the salaries lines.
 * Advisory: the Finance Director decides either way.
 */
export async function staffBudgetCheck(monthlyCost: string, startDate: string): Promise<{ ok: boolean; message: string }> {
  try {
    const db = dbClient.db;
    const entity = await getEntityByCode(YPF_GHANA.code, db);
    const fy = await fiscalYearFor(db, entity.id, startDate);
    const active = await approvedBudget(db, entity.id, fy.id);
    const [account] = await db.select({ id: Accounts.id }).from(Accounts).where(and(eq(Accounts.entityId, entity.id), eq(Accounts.code, SALARIES)));
    if (!active || !account) return { ok: false, message: `Checked with YPF Finance: there's no approved ${fy.year} budget for salaries yet. The Finance Director decides.` };
    const lines = active.lines.filter((l) => l.accountId === account.id);
    if (!lines.length) return { ok: false, message: "Checked with YPF Finance: the budget has no salaries line. The Finance Director decides." };
    let left = 0n;
    for (const l of lines) {
      const split = splitOf(l);
      const dims = Object.fromEntries(split.map((d) => [d, l[d] ?? null]));
      const [actual, committed] = await Promise.all([actualSpend(db, fy, account.id, dims, split), committedSpend(db, fy, account.id, dims, split)]);
      left += toUnits(normalise(l.amount)) - toUnits(actual) - toUnits(committed);
    }
    const start = new Date(`${startDate}T00:00:00Z`);
    const end = new Date(`${fy.endDate}T00:00:00Z`);
    const months = Math.max(1, (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth() + 1);
    const need = toUnits(normalise(monthlyCost)) * BigInt(months);
    const ok = left - need >= 0n;
    return ok
      ? { ok, message: `Checked with YPF Finance: fits the staff budget for the rest of the year (${ghs(fromUnits(need))} for ${months} months; ${ghs(fromUnits(left))} left).` }
      : { ok, message: `Checked with YPF Finance: over what's left in the staff budget (${ghs(fromUnits(need))} needed for ${months} months; ${ghs(fromUnits(left))} left). The Finance Director decides whether to move budget.` };
  } catch {
    return { ok: false, message: "Couldn't reach YPF Finance's budget just now. The Finance Director checks it by hand." };
  }
}

/** Advances a person still holds (paid out, not yet accounted for) and approved claims not yet paid to them. */
export async function financeClearanceFor(constituentId: string | null): Promise<{ advancesOutstanding: string; claimsOwed: string }> {
  if (!constituentId) return { advancesOutstanding: "0.00", claimsOwed: "0.00" };
  const db = dbClient.db;
  const [adv] = await db
    .select({ v: sql<string>`coalesce(sum(${CashAdvances.disbursedAmount} - ${CashAdvances.retiredAmount} - ${CashAdvances.refundedAmount}), 0)::text` })
    .from(CashAdvances)
    .where(and(eq(CashAdvances.holderId, constituentId), eq(CashAdvances.status, "DISBURSED")));
  const [claims] = await db
    .select({ v: sql<string>`coalesce(sum(coalesce(${ExpenseClaims.payableAmount}, ${ExpenseClaims.total})), 0)::text` })
    .from(ExpenseClaims)
    .where(and(eq(ExpenseClaims.claimantId, constituentId), inArray(ExpenseClaims.status, ["APPROVED"])));
  const pos = (v: string) => (toUnits(normalise(v)) > 0n ? normalise(v) : "0.00");
  return { advancesOutstanding: pos(adv.v), claimsOwed: pos(claims.v) };
}

export type PayrollJournalLine = { code: string; debit?: string; credit?: string; projectId?: string | null; description: string };

/**
 * An approved pay run's cost into the ledger: salaries and employer SSNIT by
 * programme (General fund), against PAYE, SSNIT, net pay and other payables.
 * Idempotent per run: posting again returns the same journal.
 */
export async function postPayrollJournal(
  tx: Tx,
  input: { runId: string; period: string; postingDate: string; memo: string; lines: PayrollJournalLine[] },
  actor: Actor,
): Promise<{ id: string; number: string | null; created: boolean }> {
  const entity = await getEntityByCode(YPF_GHANA.code, tx);
  const ids = new Map<string, string>();
  for (const code of new Set(input.lines.map((l) => l.code))) ids.set(code, await accountIdByCode(tx, entity.id, code));
  const lines = await withDefaultFund(
    tx,
    entity.id,
    input.lines.map((l) => ({ accountId: ids.get(l.code)!, debit: l.debit, credit: l.credit, projectId: l.projectId ?? null, description: l.description })),
  );
  const { entry, created } = await postSystemJournal(tx, { entityId: entity.id, postingDate: input.postingDate, memo: input.memo, source: { type: "hr_pay_run", id: input.runId }, lines }, actor);
  return { id: entry.id, number: entry.number, created };
}
