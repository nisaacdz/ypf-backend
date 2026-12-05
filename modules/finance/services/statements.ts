/**
 * Reports for the committee, the board and the auditors, built from posted
 * journal lines:
 *
 *  - statements: activities (income and spending split by donor
 *    restriction), financial position at the end date, and cash flow
 *  - monthly summary for the committee: money in and out against last month,
 *    cash at month end, budget use by programme, big payments with who
 *    approved and released them, what's owed to suppliers, donor funds
 *  - monthly trend (for charts), spending by programme, withholding tax
 *  - fund summaries: for each fund, received, spent, committed, left
 *  - the dashboard totals
 *
 * The ledger of one organisation is small, so the posted lines are read once
 * per report and summed in exact integer units here.
 */
import { and, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { Projects } from "@/db/schema/activities";
import {
  Accounts,
  Bills,
  Commitments,
  ExpenseClaims,
  Funds,
  JournalEntries,
  JournalLines,
  PaymentBatches,
  Payments,
  PaymentVouchers,
  Vendors,
} from "../db/schema";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import { fromUnits, normalise, toUnits } from "../domain/money";
import { budgetVsActual } from "./budgets";
import { outstanding } from "./bills";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
/** Payments above this show on the committee's monthly summary. */
const BIG_PAYMENT = toUnits("5000");
const OFFICE = "Running the office";

type Line = {
  entryId: string;
  date: string;
  memo: string;
  accountId: string;
  code: string;
  name: string;
  type: string;
  isCash: boolean;
  debit: bigint;
  credit: bigint;
  fundId: string | null;
  restrictedFund: boolean;
  projectId: string | null;
  dims: Record<string, string> | null;
};

const f = fromUnits;
const inRange = (d: string, from?: string, to?: string) => (!from || d >= from) && (!to || d <= to);
const monthEnd = (ym: string) => {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const prevMonth = (ym: string) => {
  const [y, m] = ym.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
};
const monthLabel = (ym: string) => new Date(`${ym}-15T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const dayBefore = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);
const pct = (used: bigint, of: bigint) => (of === 0n ? 0 : Math.round(Number((used * 10000n) / of) / 100));

function checkRange(from: string, to: string) {
  if (!DATE.test(from) || !DATE.test(to)) throw new ApiError("Dates must be YYYY-MM-DD", 400);
  if (from > to) throw new ApiError("The start date is after the end date", 422);
}

/** Every posted line up to `to` (all time when omitted). */
async function ledger(entityId: string, to?: string): Promise<Line[]> {
  const rows = await dbClient.db
    .select({
      entryId: JournalEntries.id,
      date: JournalEntries.postingDate,
      memo: JournalEntries.memo,
      accountId: Accounts.id,
      code: Accounts.code,
      name: Accounts.name,
      type: Accounts.type,
      isCash: Accounts.isCash,
      debit: JournalLines.debit,
      credit: JournalLines.credit,
      fundId: JournalLines.fundId,
      fundRestriction: Funds.restriction,
      projectId: JournalLines.projectId,
      dims: JournalLines.dims,
    })
    .from(JournalLines)
    .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
    .innerJoin(Accounts, eq(JournalLines.accountId, Accounts.id))
    .leftJoin(Funds, eq(JournalLines.fundId, Funds.id))
    .where(and(eq(JournalEntries.entityId, entityId), eq(JournalEntries.status, "POSTED"), ...(to ? [lte(JournalEntries.postingDate, to)] : [])));
  return rows.map((r) => ({
    ...r,
    debit: toUnits(normalise(r.debit)),
    credit: toUnits(normalise(r.credit)),
    restrictedFund: !!r.fundRestriction && r.fundRestriction !== "UNRESTRICTED",
  }));
}

async function projectNames(ids: (string | null)[]): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map();
  const rows = await dbClient.db.select({ id: Projects.id, title: Projects.title }).from(Projects).where(inArray(Projects.id, want));
  return new Map(rows.map((r) => [r.id, r.title]));
}

/** Programmes paid for by restricted money: those that received restricted income. */
function restrictedProjects(lines: Line[]): Set<string> {
  return new Set(lines.filter((l) => l.type === "REVENUE" && l.restrictedFund && l.projectId).map((l) => l.projectId!));
}

type Activity = { code: string; name: string; unrestricted: bigint; restricted: bigint; total: bigint };
const showActivity = (r: Activity) => ({ code: r.code, name: r.name, unrestricted: f(r.unrestricted), restricted: f(r.restricted), total: f(r.total) });

/** Income or spending in a period by account, split by donor restriction. */
function activityRows(lines: Line[], type: "REVENUE" | "EXPENSE", from: string, to: string, restrictedSet = restrictedProjects(lines)): Activity[] {
  const rows = new Map<string, Activity>();
  for (const l of lines) {
    if (l.type !== type || !inRange(l.date, from, to)) continue;
    const amt = type === "REVENUE" ? l.credit - l.debit : l.debit - l.credit;
    const r = rows.get(l.accountId) ?? { code: l.code, name: l.name, unrestricted: 0n, restricted: 0n, total: 0n };
    if (l.restrictedFund || (type === "EXPENSE" && !!l.projectId && restrictedSet.has(l.projectId))) r.restricted += amt;
    else r.unrestricted += amt;
    r.total += amt;
    rows.set(l.accountId, r);
  }
  return [...rows.values()].filter((r) => r.total !== 0n).sort((a, b) => a.code.localeCompare(b.code));
}
const sumActivity = (name: string, rows: Activity[]): Activity => ({
  code: "",
  name,
  unrestricted: rows.reduce((a, r) => a + r.unrestricted, 0n),
  restricted: rows.reduce((a, r) => a + r.restricted, 0n),
  total: rows.reduce((a, r) => a + r.total, 0n),
});

/** Balance of each account at `to`, on its normal side. */
function balances(lines: Line[], to?: string) {
  const m = new Map<string, { code: string; name: string; type: string; isCash: boolean; units: bigint }>();
  for (const l of lines) {
    if (to && l.date > to) continue;
    const r = m.get(l.accountId) ?? { code: l.code, name: l.name, type: l.type, isCash: l.isCash, units: 0n };
    r.units += l.debit - l.credit; // debit-positive; flipped for credit-normal types below
    m.set(l.accountId, r);
  }
  return [...m.values()].map((r) => ({ ...r, units: r.type === "ASSET" || r.type === "EXPENSE" ? r.units : -r.units })).sort((a, b) => a.code.localeCompare(b.code));
}
const cashAt = (lines: Line[], to?: string) => balances(lines, to).filter((b) => b.isCash).reduce((a, b) => a + b.units, 0n);

const CASH_LABEL: Record<string, string> = { "2100": "Suppliers paid", "2150": "Expense claims paid", "1230": "Cash advances paid out", "2400": "Tax paid to GRA" };

/** Money in and out of cash accounts by what it was for. Moves between YPF's own cash accounts are left out. */
function cashFlows(lines: Line[], from: string, to: string) {
  const byEntry = new Map<string, Line[]>();
  for (const l of lines) if (inRange(l.date, from, to)) byEntry.set(l.entryId, [...(byEntry.get(l.entryId) ?? []), l]);
  const inflows = new Map<string, bigint>();
  const outflows = new Map<string, bigint>();
  for (const ls of byEntry.values()) {
    const net = ls.filter((l) => l.isCash).reduce((a, l) => a + l.debit - l.credit, 0n);
    if (net === 0n) continue;
    const others = ls.filter((l) => !l.isCash);
    const side = net > 0n ? others.find((l) => l.credit > 0n) : others.find((l) => l.debit > 0n);
    const label = side ? (CASH_LABEL[side.code] ?? side.name) : "Other";
    if (net > 0n) inflows.set(label, (inflows.get(label) ?? 0n) + net);
    else outflows.set(label, (outflows.get(label) ?? 0n) - net);
  }
  const rows = (m: Map<string, bigint>) =>
    [...m.entries()].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)).map(([label, amount]) => ({ label, amount: f(amount) }));
  return { inflows: rows(inflows), outflows: rows(outflows) };
}

// ─── Statements ─────────────────────────────────────────────────────────────

export async function statements(entityId: string, from: string, to: string) {
  checkRange(from, to);
  const lines = await ledger(entityId, to);
  const restrictedSet = restrictedProjects(lines);
  const income = activityRows(lines, "REVENUE", from, to, restrictedSet);
  const expenses = activityRows(lines, "EXPENSE", from, to, restrictedSet);
  const totalIncome = sumActivity("Total income", income);
  const totalExpenses = sumActivity("Total spending", expenses);
  const net = {
    code: "",
    name: "Surplus (deficit)",
    unrestricted: totalIncome.unrestricted - totalExpenses.unrestricted,
    restricted: totalIncome.restricted - totalExpenses.restricted,
    total: totalIncome.total - totalExpenses.total,
  };

  // Position at the end date: surpluses to date are added to net assets by restriction.
  const bal = balances(lines, to).filter((b) => b.units !== 0n);
  const rowsOf = (type: string) => bal.filter((b) => b.type === type).map((b) => ({ label: b.name, code: b.code, amount: f(b.units) }));
  const assets = rowsOf("ASSET");
  const liabilities = rowsOf("LIABILITY");
  const allIn = sumActivity("", activityRows(lines, "REVENUE", "0000-01-01", to, restrictedSet));
  const allOut = sumActivity("", activityRows(lines, "EXPENSE", "0000-01-01", to, restrictedSet));
  const base = (code: string) => bal.find((b) => b.code === code)?.units ?? 0n;
  const naU = base("3100") + allIn.unrestricted - allOut.unrestricted;
  const naR = base("3200") + allIn.restricted - allOut.restricted;
  const totalAssets = bal.filter((b) => b.type === "ASSET").reduce((a, b) => a + b.units, 0n);
  const totalLiabilities = bal.filter((b) => b.type === "LIABILITY").reduce((a, b) => a + b.units, 0n);
  // Any other net-asset accounts (none in the template) count as unrestricted.
  const otherNa = bal.filter((b) => b.type === "NET_ASSETS" && b.code !== "3100" && b.code !== "3200").reduce((a, b) => a + b.units, 0n);
  const totalNetAssets = naU + naR + otherNa;

  const opening = cashAt(lines, dayBefore(from));
  const closing = cashAt(lines, to);
  return {
    from,
    to,
    activities: {
      income: income.map(showActivity),
      expenses: expenses.map(showActivity),
      totalIncome: showActivity(totalIncome),
      totalExpenses: showActivity(totalExpenses),
      net: showActivity(net),
    },
    position: {
      assets,
      liabilities,
      netAssets: [
        { label: "Without donor restrictions", amount: f(naU + otherNa) },
        { label: "With donor restrictions", amount: f(naR) },
      ],
      totalAssets: f(totalAssets),
      totalLiabilities: f(totalLiabilities),
      totalNetAssets: f(totalNetAssets),
      balances: totalAssets === totalLiabilities + totalNetAssets,
    },
    cashFlow: { opening: f(opening), ...cashFlows(lines, from, to), closing: f(closing), netChange: f(closing - opening) },
  };
}

// ─── Budgets by programme ───────────────────────────────────────────────────

type ProgrammeBudget = { projectId: string | null; budget: bigint; actual: bigint; committed: bigint };

async function budgetsByProgramme(entityId: string, year: number): Promise<Map<string | null, ProgrammeBudget>> {
  const out = new Map<string | null, ProgrammeBudget>();
  let report: Awaited<ReturnType<typeof budgetVsActual>>;
  try {
    report = await budgetVsActual(entityId, year);
  } catch (e) {
    if (e instanceof ApiError && e.code === "NO_FISCAL_YEAR") return out;
    throw e;
  }
  for (const l of report.lines) {
    const pid = (l.dims as Record<string, string | null>).projectId ?? null;
    const g = out.get(pid) ?? { projectId: pid, budget: 0n, actual: 0n, committed: 0n };
    g.budget += toUnits(l.budget);
    g.actual += toUnits(l.actual);
    g.committed += toUnits(l.committed);
    out.set(pid, g);
  }
  return out;
}

// ─── Monthly summary for the committee ──────────────────────────────────────

async function approversOf(instanceIds: string[]): Promise<Map<string, string[]>> {
  if (!instanceIds.length) return new Map();
  const rows = (await dbClient.db.execute(sql`
    select instance_id::text as "instanceId", decided_by::text as "by"
    from core.workflow_decisions
    where decision = 'APPROVE' and instance_id in (${sql.join(instanceIds.map((id) => sql`${id}::uuid`), sql`, `)})
    order by decided_at`)) as unknown as { instanceId: string; by: string }[];
  const m = new Map<string, string[]>();
  for (const r of rows) m.set(r.instanceId, [...(m.get(r.instanceId) ?? []), r.by]);
  return m;
}

/** What's owed on approved supplier bills, and how much of it is past due. */
async function owedToSuppliers(entityId: string, asOf: string) {
  const bills = await dbClient.db.select().from(Bills).where(and(eq(Bills.entityId, entityId), inArray(Bills.status, ["APPROVED", "PARTIALLY_PAID"])));
  let owed = 0n;
  let overdue = 0n;
  for (const b of bills) {
    const o = toUnits(outstanding(b));
    if (o <= 0n) continue;
    owed += o;
    if (b.dueDate < asOf) overdue += o;
  }
  return { owed, overdue };
}

export async function monthlySummary(entityId: string, month: string) {
  if (!MONTH.test(month)) throw new ApiError("Month must be YYYY-MM", 400);
  const from = `${month}-01`;
  const to = monthEnd(month);
  const pm = prevMonth(month);
  const pFrom = `${pm}-01`;
  const pTo = monthEnd(pm);
  const lines = await ledger(entityId, to);
  const restrictedSet = restrictedProjects(lines);

  const cur = activityRows(lines, "REVENUE", from, to, restrictedSet);
  const prev = activityRows(lines, "REVENUE", pFrom, pTo, restrictedSet);
  const inLabels = [...new Set([...cur, ...prev].map((r) => r.name))];
  const moneyIn = inLabels.map((label) => ({ label, amount: cur.find((r) => r.name === label)?.total ?? 0n, previous: prev.find((r) => r.name === label)?.total ?? 0n }));

  const names = await projectNames(lines.map((l) => l.projectId));
  const spendBy = (a: string, b: string) => {
    const m = new Map<string, bigint>();
    for (const l of lines) {
      if (l.type !== "EXPENSE" || !inRange(l.date, a, b)) continue;
      const k = l.projectId ? (names.get(l.projectId) ?? "Programme") : OFFICE;
      m.set(k, (m.get(k) ?? 0n) + l.debit - l.credit);
    }
    return m;
  };
  const so = spendBy(from, to);
  const sp = spendBy(pFrom, pTo);
  const moneyOut = [...new Set([...so.keys(), ...sp.keys()])].map((label) => ({ label, amount: so.get(label) ?? 0n, previous: sp.get(label) ?? 0n }));

  const cash = balances(lines, to).filter((b) => b.isCash);
  const progs = await budgetsByProgramme(entityId, Number(month.slice(0, 4)));
  const progNames = await projectNames([...progs.keys()]);
  const budgets = [...progs.values()].map((g) => ({
    programme: g.projectId ? (progNames.get(g.projectId) ?? "Programme") : OFFICE,
    budget: f(g.budget),
    used: f(g.actual + g.committed),
    percent: pct(g.actual + g.committed, g.budget),
  }));

  // Big payments, with who approved and who released them.
  const monthStart = new Date(`${from}T00:00:00Z`);
  const monthStop = new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000);
  const pays = await dbClient.db
    .select({ p: Payments, purpose: PaymentVouchers.purpose, instanceId: PaymentVouchers.workflowInstanceId, releasedBy: PaymentBatches.releasedBy, vendorName: Vendors.legalName })
    .from(Payments)
    .innerJoin(PaymentVouchers, eq(Payments.voucherId, PaymentVouchers.id))
    .innerJoin(PaymentBatches, eq(Payments.batchId, PaymentBatches.id))
    .innerJoin(Vendors, eq(Payments.vendorId, Vendors.id))
    .where(and(eq(Payments.entityId, entityId), eq(Payments.status, "SUCCESS"), gte(Payments.completedAt, monthStart), lt(Payments.completedAt, monthStop)));
  const claims = await dbClient.db
    .select()
    .from(ExpenseClaims)
    .where(and(eq(ExpenseClaims.entityId, entityId), eq(ExpenseClaims.status, "PAID"), gte(ExpenseClaims.paidAt, monthStart), lt(ExpenseClaims.paidAt, monthStop)));
  const bigPays = pays.filter((r) => toUnits(normalise(r.p.amount)) > BIG_PAYMENT);
  const bigClaims = claims.filter((c) => toUnits(normalise(c.total)) > BIG_PAYMENT);
  const approvers = await approversOf([...bigPays.map((r) => r.instanceId), ...bigClaims.map((c) => c.workflowInstanceId)].filter((x): x is string => !!x));
  const bigPayments = [
    ...bigPays.map((r) => ({
      date: r.p.completedAt!.toISOString().slice(0, 10),
      payee: r.vendorName,
      what: r.purpose || "Supplier payment",
      amount: normalise(r.p.amount),
      approvedBy: r.instanceId ? (approvers.get(r.instanceId) ?? []) : [],
      releasedBy: r.releasedBy,
    })),
    ...bigClaims.map((c) => ({
      date: c.paidAt!.toISOString().slice(0, 10),
      payee: c.claimantId,
      what: `Expense claim: ${c.title}`,
      amount: normalise(c.total),
      approvedBy: c.workflowInstanceId ? (approvers.get(c.workflowInstanceId) ?? []) : [],
      releasedBy: [] as string[],
    })),
  ].sort((a, b) => a.date.localeCompare(b.date));

  const { owed, overdue } = await owedToSuppliers(entityId, today());
  const funds = (await fundSummaries(entityId)).filter((x) => x.restriction !== "UNRESTRICTED" && x.active).map((x) => ({ name: x.name, donor: x.donor, left: x.left, received: x.received }));

  const byAmount = (a: { amount: bigint }, b: { amount: bigint }) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0);
  const show = (r: { label: string; amount: bigint; previous: bigint }) => ({ label: r.label, amount: f(r.amount), previous: f(r.previous) });
  return {
    month,
    label: monthLabel(month),
    previousLabel: monthLabel(pm),
    moneyIn: moneyIn.sort(byAmount).map(show),
    moneyOut: moneyOut.sort(byAmount).map(show),
    totalIn: f(moneyIn.reduce((a, r) => a + r.amount, 0n)),
    totalOut: f(moneyOut.reduce((a, r) => a + r.amount, 0n)),
    previousIn: f(moneyIn.reduce((a, r) => a + r.previous, 0n)),
    previousOut: f(moneyOut.reduce((a, r) => a + r.previous, 0n)),
    balances: cash.map((b) => ({ label: b.name, code: b.code, amount: f(b.units) })),
    totalCash: f(cash.reduce((a, b) => a + b.units, 0n)),
    budgets,
    bigPayments,
    owed: f(owed),
    overdue: f(overdue),
    funds,
  };
}

// ─── Trend, programmes, tax ─────────────────────────────────────────────────

/** Month by month: money in and out, cash at month end, tax held back and paid. */
export async function monthlyTrend(entityId: string, months: number, asOf = today()) {
  if (!Number.isInteger(months) || months < 1 || months > 36) throw new ApiError("Months must be 1 to 36", 400);
  const lines = await ledger(entityId);
  const [y, m] = asOf.slice(0, 7).split("-").map(Number);
  const out = [];
  for (let i = months - 1; i >= 0; i--) {
    const dt = new Date(Date.UTC(y, m - 1 - i, 1));
    const ym = dt.toISOString().slice(0, 7);
    const from = `${ym}-01`;
    const to = monthEnd(ym);
    let moneyIn = 0n, moneyOut = 0n, withheld = 0n, paid = 0n;
    for (const l of lines) {
      if (!inRange(l.date, from, to)) continue;
      if (l.type === "REVENUE") moneyIn += l.credit - l.debit;
      if (l.type === "EXPENSE") moneyOut += l.debit - l.credit;
      if (l.code === POSTING_ACCOUNTS.WHT_PAYABLE) { withheld += l.credit; paid += l.debit; }
    }
    out.push({
      month: ym,
      label: dt.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" }) + (i === 0 ? " (so far)" : ""),
      moneyIn: f(moneyIn),
      moneyOut: f(moneyOut),
      cash: f(cashAt(lines, to)),
      whtWithheld: f(withheld),
      whtPaid: f(paid),
    });
  }
  return out;
}

/** Spending by programme in a period, by category, against this year's budget. */
export async function programmeSpending(entityId: string, from: string, to: string) {
  checkRange(from, to);
  const lines = (await ledger(entityId, to)).filter((l) => l.type === "EXPENSE" && inRange(l.date, from, to));
  const progs = await budgetsByProgramme(entityId, Number(to.slice(0, 4)));
  const keys = [...new Set<string | null>([...lines.map((l) => l.projectId), ...progs.keys()])];
  const names = await projectNames(keys);
  return keys
    .map((pid) => {
      const cats = new Map<string, bigint>();
      let spent = 0n;
      for (const l of lines.filter((x) => x.projectId === pid)) {
        const amt = l.debit - l.credit;
        spent += amt;
        cats.set(l.name, (cats.get(l.name) ?? 0n) + amt);
      }
      const b = progs.get(pid);
      return {
        programme: pid ? (names.get(pid) ?? "Programme") : OFFICE,
        projectId: pid,
        budget: f(b?.budget ?? 0n),
        spent: f(spent),
        committed: f(b?.committed ?? 0n),
        byCategory: [...cats.entries()].sort((x, y) => (y[1] > x[1] ? 1 : y[1] < x[1] ? -1 : 0)).map(([label, amount]) => ({ label, amount: f(amount) })),
        _keep: spent !== 0n || (b?.budget ?? 0n) !== 0n,
      };
    })
    .filter((r) => r._keep)
    .map(({ _keep, ...r }) => r)
    .sort((a, b) => (a.projectId === null ? 1 : b.projectId === null ? -1 : a.programme.localeCompare(b.programme)));
}

/** Withholding tax held back from suppliers in a period, and what was paid to GRA. */
export async function taxReport(entityId: string, from: string, to: string) {
  checkRange(from, to);
  const all = (await ledger(entityId)).filter((l) => l.code === POSTING_ACCOUNTS.WHT_PAYABLE);
  const byVendor = new Map<string, { vendorId: string; withheld: bigint; payments: number }>();
  let paid = 0n;
  const remittances: { date: string; reference: string; amount: string }[] = [];
  for (const l of all.filter((x) => inRange(x.date, from, to))) {
    if (l.credit > 0n) {
      const vid = l.dims?.vendor ?? "other";
      const r = byVendor.get(vid) ?? { vendorId: vid, withheld: 0n, payments: 0 };
      r.withheld += l.credit;
      r.payments += 1;
      byVendor.set(vid, r);
    }
    if (l.debit > 0n) {
      paid += l.debit;
      remittances.push({ date: l.date, reference: l.memo, amount: f(l.debit) });
    }
  }
  const ids = [...byVendor.keys()].filter((k) => k !== "other");
  const vendors = ids.length ? await dbClient.db.select({ id: Vendors.id, name: Vendors.legalName }).from(Vendors).where(inArray(Vendors.id, ids)) : [];
  const vname = new Map(vendors.map((v) => [v.id, v.name]));
  const rows = [...byVendor.values()].map((r) => ({ vendorId: r.vendorId, vendorName: vname.get(r.vendorId) ?? "Other", withheld: f(r.withheld), payments: r.payments }));
  const owed = all.reduce((a, l) => a + l.credit - l.debit, 0n);
  return {
    rows: rows.sort((a, b) => a.vendorName.localeCompare(b.vendorName)),
    withheld: f([...byVendor.values()].reduce((a, r) => a + r.withheld, 0n)),
    paidToGra: f(paid),
    owedToGra: f(owed),
    remittances: remittances.sort((a, b) => a.date.localeCompare(b.date)),
  };
}

// ─── Funds ──────────────────────────────────────────────────────────────────

/**
 * For each fund: received = income tagged to it; spent = spending tagged to
 * it or on a programme its money paid for; committed = approved spending not
 * yet paid; left = received − spent − committed. Spending on a donor-funded
 * programme comes out of that fund, not general money.
 */
export async function fundSummaries(entityId: string) {
  const funds = await dbClient.db.select().from(Funds).where(eq(Funds.entityId, entityId)).orderBy(Funds.code);
  const lines = await ledger(entityId);
  const open = await dbClient.db
    .select({ fundId: Commitments.fundId, projectId: Commitments.projectId, left: sql<string>`(${Commitments.amount} - ${Commitments.consumed})::text` })
    .from(Commitments)
    .where(and(eq(Commitments.entityId, entityId), eq(Commitments.status, "OPEN")));
  const restrictedSet = restrictedProjects(lines);
  for (const fund of funds) if (fund.restriction !== "UNRESTRICTED" && fund.projectId) restrictedSet.add(fund.projectId);
  const fundedBy = (fund: (typeof funds)[number]) =>
    new Set([...(fund.projectId ? [fund.projectId] : []), ...lines.filter((l) => l.type === "REVENUE" && l.fundId === fund.id && l.projectId).map((l) => l.projectId!)]);

  return funds.map((fund) => {
    const restricted = fund.restriction !== "UNRESTRICTED";
    const funded = restricted ? fundedBy(fund) : new Set<string>();
    let received = 0n, spent = 0n, committed = 0n;
    for (const l of lines) {
      if (l.type === "REVENUE" && l.fundId === fund.id) received += l.credit - l.debit;
      if (l.type !== "EXPENSE") continue;
      const mine = restricted
        ? l.fundId === fund.id || (!!l.projectId && funded.has(l.projectId))
        : l.fundId === fund.id && !(l.projectId && restrictedSet.has(l.projectId));
      if (mine) spent += l.debit - l.credit;
    }
    for (const c of open) {
      const mine = restricted ? c.fundId === fund.id || (!!c.projectId && funded.has(c.projectId)) : c.fundId === fund.id && !(c.projectId && restrictedSet.has(c.projectId));
      if (mine) committed += toUnits(normalise(c.left));
    }
    return {
      id: fund.id,
      code: fund.code,
      name: fund.name,
      restriction: fund.restriction,
      purpose: fund.purpose,
      donor: fund.donor,
      projectId: fund.projectId,
      pledged: fund.pledged ? normalise(fund.pledged) : null,
      endDate: fund.endDate,
      active: fund.active,
      received: f(received),
      spent: f(spent),
      committed: f(committed),
      left: f(received - spent - committed),
    };
  });
}

// ─── Dashboard ──────────────────────────────────────────────────────────────

export async function dashboard(entityId: string) {
  const asOf = today();
  const lines = await ledger(entityId);
  const bal = balances(lines);
  const accounts = await dbClient.db.select({ code: Accounts.code, name: Accounts.name }).from(Accounts).where(and(eq(Accounts.entityId, entityId), eq(Accounts.isCash, true))).orderBy(Accounts.code);
  const balOf = (code: string) => bal.find((b) => b.code === code)?.units ?? 0n;
  const { owed, overdue } = await owedToSuppliers(entityId, asOf);

  const inFlight = await dbClient.db
    .select({ n: sql<number>`count(*)::int`, total: sql<string>`coalesce(sum(${Payments.amount}), 0)::text` })
    .from(Payments)
    .where(and(eq(Payments.entityId, entityId), inArray(Payments.status, ["QUEUED", "SENT"])));
  const recent = await dbClient.db
    .select({ p: Payments, voucherNumber: PaymentVouchers.number, vendorName: Vendors.legalName })
    .from(Payments)
    .innerJoin(PaymentVouchers, eq(Payments.voucherId, PaymentVouchers.id))
    .innerJoin(Vendors, eq(Payments.vendorId, Vendors.id))
    .where(and(eq(Payments.entityId, entityId), sql`${Payments.completedAt} is not null`))
    .orderBy(sql`${Payments.completedAt} desc`)
    .limit(5);

  const progs = await budgetsByProgramme(entityId, Number(asOf.slice(0, 4)));
  const budget = [...progs.values()].reduce((a, g) => a + g.budget, 0n);
  const spentYtd = [...progs.values()].reduce((a, g) => a + g.actual, 0n);

  return {
    cash: accounts.map((a) => ({ code: a.code, name: a.name, balance: f(balOf(a.code)) })),
    apOutstanding: f(owed),
    apOverdue: f(overdue),
    whtPayable: f(balOf(POSTING_ACCOUNTS.WHT_PAYABLE)),
    claimsPayable: f(balOf(POSTING_ACCOUNTS.CLAIMS_PAYABLE)),
    advancesOutstanding: f(balOf(POSTING_ACCOUNTS.STAFF_ADVANCES)),
    budgetUsedPercent: pct(spentYtd, budget),
    paymentsInFlight: { count: inFlight[0]?.n ?? 0, amount: normalise(inFlight[0]?.total ?? "0") },
    recentPayments: recent.map((r) => ({
      id: r.p.id,
      voucherId: r.p.voucherId,
      voucherNumber: r.voucherNumber,
      vendorName: r.vendorName,
      amount: normalise(r.p.amount),
      rail: r.p.rail,
      providerReference: r.p.providerReference,
      status: r.p.status,
      holdReason: r.p.holdReason,
      lastError: r.p.lastError,
      manualReference: r.p.manualReference,
      completedAt: r.p.completedAt?.toISOString() ?? null,
    })),
  };
}
