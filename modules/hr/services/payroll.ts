/**
 * Payroll (People release 4): monthly pay runs, payslips, pay items, staff
 * loans and salary advances, statutory files, cost allocation and posting to
 * YPF Finance, leave liability.
 *
 *  · Pay is calculated only from records (staff pay, approved job changes,
 *    approved leave, approved pay items, loan repayments); nothing is typed in.
 *  · Three different people: the payroll officer prepares, the HR Manager
 *    approves (no serious check left open), the payroll approver (Finance
 *    Director) approves. Approvals need the approval PIN.
 *  · YPF Finance pays. The payroll team records Finance's payment reference,
 *    which releases payslips and marks loan repayments as taken.
 *  · Payslip contents and pay item amounts are encrypted; run totals are kept
 *    in the clear for the payroll team.
 *
 * DRAFT GHANA PACK: a payroll professional checks the rates and payroll runs
 * alongside the current spreadsheet for two months before it pays real money.
 */
import { and, asc, desc, eq, gte, inArray, lt, lte, ne, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { getFieldEncryptor, nextDocumentNumber, recordAuditEvent, type Actor, type DbOrTx, type RequestContext, type SessionAuthState, type Tx } from "@/modules/core/public";
import { postPayrollJournal, type PayrollJournalLine } from "@/modules/finance/public";
import { ClockEntries, Departments, Employees, Grades, JobChanges, LeaveRequests, PayItems, PayRuns, Payslips, Positions, StaffLoans, Timesheets, type ApprovalStep, type FundingSplit, type LoanRepayment, type PayrollFinding } from "../db/schema";
import { ALLOWANCES, MONEY } from "../domain/records";
import { addDays, todayIso, workingDays } from "../domain/ghanaLeave";
import {
  EARNING_ITEMS,
  PACK_VERSION,
  PAYE_BANDS,
  PAY_ITEM_LABEL,
  SSNIT,
  WELFARE_DUES,
  calculatePay,
  div,
  m,
  monthBounds,
  monthLabel,
  nextPeriod,
  p,
  ssnitTiers,
  type PayCalc,
  type PayLine,
} from "../domain/ghanaPay";
import { HrRoles } from "../policies";
import { balancesFor } from "./leave";
import { hasRole, namesOf, needPin, needStaff, openBank, openJobChangePay, openPay, openPersonal, projectNames, type Viewer } from "./records";

type RunRow = typeof PayRuns.$inferSelect;
type EmpRow = typeof Employees.$inferSelect;
type ItemRow = typeof PayItems.$inferSelect;
type LoanRow = typeof StaffLoans.$inferSelect;

const CTX = { slip: "hr.payslips.content", item: "hr.pay_items.amount" } as const;
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const thisPeriod = () => todayIso().slice(0, 7);
const isZero = (v: string) => p(v) === 0n;

export type SlipContent = { lines: PayLine[]; gross: string; deductions: string; net: string; employerCost: string; chargeable: string; recordBasic: string; paidTo: string; previousNet: string | null; loanDeductions: string };

const seal = (v: unknown, ctx: string) => getFieldEncryptor().encrypt(JSON.stringify(v), ctx);
const unseal = async <T>(env: string, ctx: string) => JSON.parse(await getFieldEncryptor().decrypt(env, ctx)) as T;
const openSlip = (row: { contentEnc: string }) => unseal<SlipContent>(row.contentEnc, CTX.slip);
const openItem = async (row: ItemRow) => unseal<string>(row.amountEnc, CTX.item);

function needPayView(v: Viewer) {
  needStaff(v);
  if (!v.pay) throw new ApiError("Payroll is for the payroll team and approvers", 403, "FORBIDDEN");
}
const payrollTeam = (v: Viewer) => hasRole(v, HrRoles.PAYROLL_OFFICER, HrRoles.PAYROLL_APPROVER);

// ─── Runs ───────────────────────────────────────────────────────────────────

function runView(r: RunRow) {
  return {
    id: r.id,
    period: r.period,
    periodLabel: monthLabel(r.period),
    payGroup: "ALL" as const,
    status: r.status as "DRAFT" | "CALCULATED" | "HR_APPROVED" | "APPROVED" | "PAID",
    headcount: r.headcount,
    gross: m(p(r.gross)),
    deductions: m(p(r.deductions)),
    net: m(p(r.net)),
    paye: m(p(r.paye)),
    ssnitEmployee: m(p(r.ssnitEmployee)),
    ssnitEmployer: m(p(r.ssnitEmployer)),
    employerCost: m(p(r.employerCost)),
    previous: r.previous,
    findings: r.findings,
    preparedBy: r.preparedBy,
    calculatedAt: iso(r.calculatedAt),
    hrApprovedBy: r.hrApprovedBy,
    approvedBy: r.approvedBy,
    paidBy: r.paidBy,
    paidAt: iso(r.paidAt),
    financeRef: r.financeRef,
    paymentRef: r.paymentRef,
    journalRef: r.journalRef,
    packVersion: r.packVersion,
  };
}

async function runNames(rows: RunRow[]) {
  return Object.fromEntries(await namesOf(rows.flatMap((r) => [r.preparedBy, r.hrApprovedBy, r.approvedBy, r.paidBy, r.postedBy, ...r.findings.map((f) => f.resolvedBy)])));
}

/** There's always a run to work on: this month's, or the month after the last one paid. */
export async function ensureRun(db: DbOrTx = dbClient.db) {
  const [latest] = await db.select({ period: PayRuns.period, status: PayRuns.status }).from(PayRuns).orderBy(desc(PayRuns.period)).limit(1);
  const want = !latest ? thisPeriod() : latest.status === "PAID" && nextPeriod(latest.period) <= thisPeriod() ? nextPeriod(latest.period) : null;
  if (want) await db.insert(PayRuns).values({ period: want, packVersion: PACK_VERSION }).onConflictDoNothing();
}

export async function payRuns(v: Viewer) {
  needPayView(v);
  await ensureRun();
  const rows = await dbClient.db.select().from(PayRuns).orderBy(desc(PayRuns.period));
  return { rows: rows.map(runView), names: await runNames(rows) };
}

async function loadRun(id: string, db: DbOrTx = dbClient.db, lock = false) {
  const q = db.select().from(PayRuns).where(eq(PayRuns.id, id));
  const [r] = lock ? await q.for("update") : await q;
  if (!r) throw new ApiError("Pay run not found", 404);
  return r;
}

async function slipViews(rows: (typeof Payslips.$inferSelect)[]) {
  return Promise.all(
    rows.map(async (s) => {
      const c = await openSlip(s);
      return {
        id: s.id,
        runId: s.runId,
        period: s.period,
        periodLabel: monthLabel(s.period),
        employeeId: s.employeeId,
        employeeName: s.employeeName,
        employeeNo: s.employeeNo,
        title: s.title,
        department: s.department,
        lines: c.lines,
        gross: c.gross,
        deductions: c.deductions,
        net: c.net,
        employerCost: c.employerCost,
        paidTo: c.paidTo,
        previousNet: c.previousNet,
      };
    }),
  );
}

export async function payRun(v: Viewer, id: string) {
  needPayView(v);
  const run = await loadRun(id);
  const slips = await dbClient.db.select().from(Payslips).where(eq(Payslips.runId, id)).orderBy(asc(Payslips.employeeName));
  return { run: runView(run), payslips: await slipViews(slips), names: await runNames([run]) };
}

// ─── Calculation ────────────────────────────────────────────────────────────

function inRun(e: EmpRow, period: string) {
  const { start, end } = monthBounds(period);
  if (e.hireDate > end) return false;
  if (e.terminationDate && e.terminationDate < start) return false;
  return e.status !== "TERMINATED" || (!!e.terminationDate && e.terminationDate >= start);
}

type MonthData = {
  unpaid: (typeof LeaveRequests.$inferSelect)[];
  items: (ItemRow & { amount: string })[];
  loans: LoanRow[];
};

async function monthData(period: string, db: DbOrTx = dbClient.db): Promise<MonthData> {
  const { start, end } = monthBounds(period);
  const [unpaid, items, loans] = await Promise.all([
    db.select().from(LeaveRequests).where(and(eq(LeaveRequests.type, "UNPAID"), eq(LeaveRequests.status, "APPROVED"), lte(LeaveRequests.startDate, end), gte(LeaveRequests.endDate, start))),
    db.select().from(PayItems).where(and(eq(PayItems.status, "APPROVED"), lte(PayItems.period, period), sql`coalesce(${PayItems.until}, ${PayItems.period}) >= ${period}`)),
    db.select().from(StaffLoans).where(inArray(StaffLoans.status, ["PAID_OUT", "REPAYING"])),
  ]);
  return { unpaid, items: await Promise.all(items.map(async (i) => ({ ...i, amount: await openItem(i) }))), loans };
}

/** One person's month from their record and what's approved: the same rules the People demo used. */
async function calcFor(e: EmpRow, period: string, d: MonthData): Promise<{ calc: PayCalc; basic: string; loanDeductions: bigint } | null> {
  const pay = await openPay(e.payEnc);
  if (!pay) return null;
  const { start, end } = monthBounds(period);
  const all = workingDays(start, end);
  const from = e.hireDate > start ? e.hireDate : start;
  const to = e.terminationDate && e.terminationDate < end ? e.terminationDate : end;
  const worked = from <= to ? workingDays(from, to) : 0;
  const unpaidDays = d.unpaid
    .filter((l) => l.employeeId === e.id)
    .reduce((s, l) => s + workingDays(l.startDate > start ? l.startDate : start, l.endDate < end ? l.endDate : end), 0);
  const mine = d.items.filter((i) => i.employeeId === e.id);
  const extraEarnings = mine.filter((i) => EARNING_ITEMS.includes(i.kind)).map((i) => ({ code: `${i.kind}-${i.id}`, name: PAY_ITEM_LABEL[i.kind], amount: i.amount, taxable: i.taxable, note: i.description }));
  const loanLines = d.loans
    .filter((l) => l.employeeId === e.id)
    .flatMap((l) => l.schedule.filter((x) => x.period === period && !x.paid).map((x) => ({ code: `LOAN-${l.id}`, name: `${l.type === "SALARY_ADVANCE" ? "Salary advance" : "Staff loan"} repayment (${l.number})`, amount: x.amount })));
  const extraDeductions = [...mine.filter((i) => !EARNING_ITEMS.includes(i.kind)).map((i) => ({ code: `${i.kind}-${i.id}`, name: `${PAY_ITEM_LABEL[i.kind]}: ${i.description}`, amount: i.amount })), ...loanLines];
  const calc = calculatePay({
    basic: pay.basic,
    allowances: pay.allowances,
    payGroup: e.payGroup as "STAFF" | "INTERN_NSS",
    prorate: all ? { num: Math.min(worked, all), den: all } : undefined,
    unpaidDays,
    extraEarnings,
    extraDeductions,
  });
  return { calc, basic: pay.basic, loanDeductions: loanLines.reduce((s, l) => s + p(l.amount), 0n) };
}

export async function calculateRun(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!v.payrollPrepare) throw new ApiError("The payroll officer calculates payroll", 403, "FORBIDDEN");
  return dbClient.db.transaction(async (tx) => {
    const run = await loadRun(id, tx, true);
    if (!["DRAFT", "CALCULATED"].includes(run.status)) throw new ApiError("Only a draft run can be calculated", 409);
    const { start, end } = monthBounds(run.period);
    const [prevRun] = await tx.select().from(PayRuns).where(and(lt(PayRuns.period, run.period), eq(PayRuns.status, "PAID"))).orderBy(desc(PayRuns.period)).limit(1);
    const prevSlips = prevRun ? await tx.select().from(Payslips).where(eq(Payslips.runId, prevRun.id)) : [];
    const prev = new Map(await Promise.all(prevSlips.map(async (s) => [s.employeeId, await openSlip(s)] as const)));
    const [emps, depts, d, approvedPay] = await Promise.all([
      tx.select().from(Employees),
      tx.select({ id: Departments.id, name: Departments.name }).from(Departments),
      monthData(run.period, tx),
      tx.select({ employeeId: JobChanges.employeeId, payEnc: JobChanges.payEnc }).from(JobChanges).where(and(eq(JobChanges.status, "APPROVED"), sql`${JobChanges.payEnc} IS NOT NULL`)),
    ]);
    const people = emps.filter((e) => inRun(e, run.period));
    const deptName = new Map(depts.map((x) => [x.id, x.name]));
    const since60 = addDays(todayIso(), -60);
    const [sheets, leave, clocks] = await Promise.all([
      tx.selectDistinct({ id: Timesheets.employeeId }).from(Timesheets).where(gte(Timesheets.weekStart, since60)),
      tx.selectDistinct({ id: LeaveRequests.employeeId }).from(LeaveRequests).where(gte(LeaveRequests.startDate, addDays(todayIso(), -90))),
      tx.selectDistinct({ id: ClockEntries.constituentId }).from(ClockEntries).where(gte(ClockEntries.workDate, since60)),
    ]);
    const active = new Set([...sheets.map((x) => x.id), ...leave.map((x) => x.id)]);
    const clockedIn = new Set(clocks.map((x) => x.id));
    const approvedBasics = new Map<string, Set<string>>();
    for (const j of approvedPay) {
      const c = await openJobChangePay(j.payEnc);
      if (c) approvedBasics.set(j.employeeId, (approvedBasics.get(j.employeeId) ?? new Set()).add(m(p(c.to))));
    }
    const bankCount = new Map<string, EmpRow[]>();
    for (const e of people) if (e.bankBidx) bankCount.set(e.bankBidx, [...(bankCount.get(e.bankBidx) ?? []), e]);

    await tx.delete(Payslips).where(eq(Payslips.runId, id));
    const findings: PayrollFinding[] = [];
    const totals = { gross: 0n, deductions: 0n, net: 0n, employerCost: 0n, paye: 0n, ee: 0n, er: 0n };
    let headcount = 0;
    for (const e of people) {
      const f = (detector: PayrollFinding["detector"], severity: PayrollFinding["severity"], message: string) =>
        findings.push({ id: `f-${e.id}-${detector}`, employeeId: e.id, employeeName: e.name, detector, severity, message, status: "OPEN", resolvedBy: null, note: null });
      const r = await calcFor(e, run.period, d);
      if (!r) {
        f("NO_PAY", "HIGH", "No pay on their staff record, so they aren't in this run. Add their pay through a job change and recalculate.");
        continue;
      }
      const { calc, basic } = r;
      if (p(calc.net) < 0n) throw new ApiError(`${e.name}'s deductions are more than their pay this month. Move a deduction to a later month.`, 409, "NEGATIVE_NET");
      const before = prev.get(e.id);
      const bank = e.bankMasked ? await openBank(e.bankEnc) : null;
      if (e.hireDate >= start && e.hireDate <= end) f("NEW_JOINER", "INFO", `Joined on ${e.hireDate}; paid for part of the month.`);
      if (e.terminationDate && e.terminationDate >= start && e.terminationDate <= end) f("LEAVER", "INFO", `Last day ${e.terminationDate}; paid to that date. Final pay is added once offboarding is complete.`);
      if (before && p(before.recordBasic) !== p(basic) && !approvedBasics.get(e.id)?.has(m(p(basic))))
        f("PAY_CHANGE_UNAPPROVED", "HIGH", `Basic changed from ${before.recordBasic} to ${m(p(basic))} with no approved job change. Find out who changed the record.`);
      const twin = e.bankBidx ? bankCount.get(e.bankBidx)?.find((x) => x.id !== e.id) : undefined;
      if (twin) f("SHARED_BANK", "HIGH", `Paid into the same account as ${twin.name} (${bank?.provider ?? ""} ${e.bankMasked}). Possible ghost employee or error.`);
      if (before && !isZero(before.net) && !(e.hireDate >= start)) {
        const change = Number(p(calc.net) - p(before.net)) / Number(p(before.net));
        if (Math.abs(change) > 0.2) f("NET_SWING", "WARN", `Net pay ${calc.net} vs ${before.net} last month (${Math.round(change * 100)}%).`);
      }
      if ((!e.constituentId || !clockedIn.has(e.constituentId)) && !active.has(e.id) && e.hireDate < since60)
        f("NO_ACTIVITY", "WARN", "No clock-ins, timesheets or leave in the last two months. Confirm they still work here.");
      if (e.bankActiveFrom && e.bankActiveFrom.getTime() > Date.now()) f("BANK_COOLING_OFF", "WARN", "Salary account changed in the last 48 hours; payment waits until it's usable.");
      const content: SlipContent = {
        lines: calc.lines,
        gross: calc.gross,
        deductions: calc.deductions,
        net: calc.net,
        employerCost: calc.employerCost,
        chargeable: calc.chargeable,
        recordBasic: m(p(basic)),
        paidTo: bank && e.bankMasked ? `${bank.provider} ${e.bankMasked}` : "No account yet",
        previousNet: before?.net ?? null,
        loanDeductions: m(r.loanDeductions),
      };
      await tx.insert(Payslips).values({ runId: id, employeeId: e.id, period: run.period, employeeName: e.name, employeeNo: e.employeeNo, title: e.title, department: deptName.get(e.departmentId) ?? "", contentEnc: await seal(content, CTX.slip) });
      headcount += 1;
      totals.gross += p(calc.gross);
      totals.deductions += p(calc.deductions);
      totals.net += p(calc.net);
      totals.employerCost += p(calc.employerCost);
      totals.paye += p(calc.paye);
      totals.ee += p(calc.ssnitEmployee);
      totals.er += p(calc.ssnitEmployer);
    }
    await tx
      .update(PayRuns)
      .set({
        status: "CALCULATED",
        headcount,
        gross: m(totals.gross),
        deductions: m(totals.deductions),
        net: m(totals.net),
        employerCost: m(totals.employerCost),
        paye: m(totals.paye),
        ssnitEmployee: m(totals.ee),
        ssnitEmployer: m(totals.er),
        findings,
        preparedBy: v.constituentId,
        calculatedAt: new Date(),
        previous: prevRun ? { gross: m(p(prevRun.gross)), net: m(p(prevRun.net)), headcount: prevRun.headcount } : null,
        packVersion: PACK_VERSION,
      })
      .where(eq(PayRuns.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "payroll.calculated", resource: { type: "hr_pay_run", id }, after: { period: run.period, headcount, checks: findings.length }, request });
    return { headcount, findings: findings.length };
  });
}

export async function resolveFinding(v: Viewer, runId: string, findingId: string, outcome: "ACCEPTED" | "FIXED", note: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.PAYROLL_OFFICER, HrRoles.MANAGER)) throw new ApiError("The payroll officer or HR Manager resolves checks", 403, "FORBIDDEN");
  if (note.trim().length < 5) throw new ApiError("Explain what you checked", 422);
  await dbClient.db.transaction(async (tx) => {
    const run = await loadRun(runId, tx, true);
    if (run.status !== "CALCULATED") throw new ApiError("Checks are resolved before HR approves the run", 409);
    const f = run.findings.find((x) => x.id === findingId);
    if (!f) throw new ApiError("Not found", 404);
    if (f.status !== "OPEN") throw new ApiError("This check is already resolved", 409);
    const findings = run.findings.map((x) => (x.id === findingId ? { ...x, status: outcome, resolvedBy: v.constituentId, note: note.trim() } : x));
    await tx.update(PayRuns).set({ findings }).where(eq(PayRuns.id, runId));
    await recordAuditEvent(tx, { actor, module: "hr", action: "payroll.finding_resolved", resource: { type: "hr_pay_run", id: runId }, after: { employeeId: f.employeeId, detector: f.detector, outcome }, reason: note.trim(), request });
  });
}

export async function hrApproveRun(v: Viewer, id: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needStaff(v);
  if (!v.payrollApproveHr || !hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager gives the HR sign-off", 403, "FORBIDDEN");
  await dbClient.db.transaction(async (tx) => {
    const run = await loadRun(id, tx, true);
    if (run.status !== "CALCULATED") throw new ApiError("Only a calculated run can be approved by HR", 409);
    if (run.preparedBy === v.constituentId) throw new ApiError("The person who prepared payroll can't approve it", 403, "SOD_SELF");
    const open = run.findings.filter((f) => f.status === "OPEN" && f.severity === "HIGH").length;
    if (open) throw new ApiError(`${open} serious check${open === 1 ? " is" : "s are"} still open. Resolve ${open === 1 ? "it" : "them"} first.`, 409, "OPEN_FINDINGS");
    needPin(auth, "Enter your approval PIN to approve payroll.");
    await tx.update(PayRuns).set({ status: "HR_APPROVED", hrApprovedBy: v.constituentId, hrApprovedAt: new Date() }).where(eq(PayRuns.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "payroll.hr_approved", resource: { type: "hr_pay_run", id }, after: { period: run.period, net: run.net }, request });
  });
}

export async function approveRun(v: Viewer, id: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needStaff(v);
  if (!v.payrollApprove) throw new ApiError("The payroll approver (Finance Director) approves payroll", 403, "FORBIDDEN");
  await dbClient.db.transaction(async (tx) => {
    const run = await loadRun(id, tx, true);
    if (run.status !== "HR_APPROVED") throw new ApiError("HR approves the run first", 409);
    if (run.preparedBy === v.constituentId || run.hrApprovedBy === v.constituentId)
      throw new ApiError("Payroll needs three different people: preparer, HR approver and payroll approver", 403, "SOD_SELF");
    needPin(auth, "Enter your approval PIN to approve payroll.");
    await tx.update(PayRuns).set({ status: "APPROVED", approvedBy: v.constituentId, approvedAt: new Date(), financeRef: `PAYROLL-${run.period}` }).where(eq(PayRuns.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "payroll.approved", resource: { type: "hr_pay_run", id }, after: { period: run.period, net: run.net, financeRef: `PAYROLL-${run.period}` }, request });
  });
}

/**
 * YPF Finance has paid the run: the payroll team records Finance's payment
 * reference. Payslips are released, loan repayments taken, the next month's
 * run opened.
 */
export async function recordRunPaid(v: Viewer, id: string, reference: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!payrollTeam(v)) throw new ApiError("The payroll officer or payroll approver records the payment", 403, "FORBIDDEN");
  const ref = reference.trim();
  if (ref.length < 3 || ref.length > 80) throw new ApiError("Enter YPF Finance's payment reference (voucher or transfer batch)", 422);
  await dbClient.db.transaction(async (tx) => {
    const run = await loadRun(id, tx, true);
    if (run.status !== "APPROVED") throw new ApiError("Only an approved run is paid", 409);
    await tx.update(PayRuns).set({ status: "PAID", paidAt: new Date(), paidBy: v.constituentId, paymentRef: ref }).where(eq(PayRuns.id, id));
    const loans = await tx.select().from(StaffLoans).where(inArray(StaffLoans.status, ["PAID_OUT", "REPAYING"])).for("update");
    const inRunIds = new Set((await tx.select({ id: Payslips.employeeId }).from(Payslips).where(eq(Payslips.runId, id))).map((x) => x.id));
    for (const l of loans) {
      if (!inRunIds.has(l.employeeId) || !l.schedule.some((x) => x.period === run.period && !x.paid)) continue;
      const schedule: LoanRepayment[] = l.schedule.map((x) => (x.period === run.period ? { ...x, paid: true } : x));
      await tx.update(StaffLoans).set({ schedule, status: schedule.every((x) => x.paid) ? "CLEARED" : "REPAYING" }).where(eq(StaffLoans.id, l.id));
    }
    await tx.insert(PayRuns).values({ period: nextPeriod(run.period), packVersion: PACK_VERSION, previous: { gross: m(p(run.gross)), net: m(p(run.net)), headcount: run.headcount } }).onConflictDoNothing();
    await recordAuditEvent(tx, { actor, module: "hr", action: "payroll.paid", resource: { type: "hr_pay_run", id }, after: { period: run.period, paymentRef: ref }, request });
  });
}

// ─── Payslips ───────────────────────────────────────────────────────────────

export async function myPayslips(v: Viewer) {
  if (!v.employeeId) return [];
  return employeePayslips(v.employeeId);
}

/** A person's payslips from paid runs, newest first. */
export async function employeePayslips(employeeId: string) {
  const rows = await dbClient.db
    .select({ s: Payslips })
    .from(Payslips)
    .innerJoin(PayRuns, eq(PayRuns.id, Payslips.runId))
    .where(and(eq(Payslips.employeeId, employeeId), eq(PayRuns.status, "PAID")))
    .orderBy(desc(Payslips.period));
  return slipViews(rows.map((r) => r.s));
}

export async function payslip(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const [row] = await dbClient.db.select({ s: Payslips, status: PayRuns.status }).from(Payslips).innerJoin(PayRuns, eq(PayRuns.id, Payslips.runId)).where(eq(Payslips.id, id));
  if (!row) throw new ApiError("Payslip not found", 404);
  const own = row.s.employeeId === v.employeeId;
  if (!own && !v.pay) throw new ApiError("You can only see your own payslips", 403, "FORBIDDEN");
  if (own && !v.pay && row.status !== "PAID") throw new ApiError("Your payslip is released once YPF Finance has paid", 403, "FORBIDDEN");
  if (!own) await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "payslip.viewed", resource: { type: "hr_payslip", id }, metadata: { employeeId: row.s.employeeId, period: row.s.period }, request });
  return (await slipViews([row.s]))[0];
}

/** GRA PAYE return, SSNIT schedule and bank file rows for a run. */
export async function statutory(v: Viewer, runId: string) {
  needPayView(v);
  await loadRun(runId);
  const rows = await dbClient.db.select({ s: Payslips, personalEnc: Employees.personalEnc }).from(Payslips).innerJoin(Employees, eq(Employees.id, Payslips.employeeId)).where(eq(Payslips.runId, runId)).orderBy(asc(Payslips.employeeName));
  const full = await Promise.all(rows.map(async (r) => ({ s: r.s, c: await openSlip(r.s), personal: await openPersonal(r.personalEnc) })));
  const amt = (c: SlipContent, code: string) => c.lines.find((l) => l.code === code)?.amount ?? "0.00";
  return {
    paye: full.map(({ s, c, personal }) => ({ name: s.employeeName, tin: personal?.tin || personal?.ghanaCard || "Ghana Card", gross: c.gross, ssnit: amt(c, "SSNIT_EE"), chargeable: c.chargeable, tax: amt(c, "PAYE") })),
    ssnit: full
      .filter(({ c }) => !isZero(amt(c, "SSNIT_EE")))
      .map(({ s, c, personal }) => {
        const basic = amt(c, "BASIC");
        return { name: s.employeeName, ssnitNo: personal?.ssnitNo ?? "", basic, employee: amt(c, "SSNIT_EE"), employer: amt(c, "SSNIT_ER"), ...ssnitTiers(basic, amt(c, "SSNIT_EE"), amt(c, "SSNIT_ER")) };
      }),
    bank: full.map(({ s, c }) => ({ name: s.employeeName, account: c.paidTo, amount: c.net, reference: `YPF SALARY ${s.period}` })),
  };
}

// ─── Pay items ──────────────────────────────────────────────────────────────

async function itemViews(rows: ItemRow[]) {
  const emps = await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees).where(inArray(Employees.id, [...new Set(rows.map((r) => r.employeeId)), "00000000-0000-0000-0000-000000000000"]));
  const name = new Map(emps.map((e) => [e.id, e.name]));
  return Promise.all(
    rows.map(async (i) => ({
      id: i.id,
      employeeId: i.employeeId,
      employeeName: name.get(i.employeeId) ?? "",
      kind: i.kind,
      description: i.description,
      amount: await openItem(i),
      hours: i.hours === null ? null : Number(i.hours),
      period: i.period,
      until: i.until,
      taxable: i.taxable,
      status: i.status as "PENDING" | "APPROVED" | "REJECTED",
      source: i.source as "MANUAL" | "LOAN" | "OFFBOARDING",
      requestedBy: i.requestedBy,
      requestedAt: i.requestedAt.toISOString(),
      decidedBy: i.decidedBy,
      note: i.note,
    })),
  );
}

export async function payItems(v: Viewer) {
  needPayView(v);
  const rows = await dbClient.db.select().from(PayItems).orderBy(desc(PayItems.requestedAt));
  return { rows: await itemViews(rows), names: Object.fromEntries(await namesOf(rows.flatMap((r) => [r.requestedBy, r.decidedBy]))) };
}

async function lockedPeriod(period: string, db: DbOrTx) {
  const [run] = await db.select({ status: PayRuns.status }).from(PayRuns).where(eq(PayRuns.period, period));
  return !!run && ["HR_APPROVED", "APPROVED", "PAID"].includes(run.status);
}

export type PayItemInput = { employeeId: string; kind: string; description: string; amount: string; hours: number | null; period: string; until: string | null };

export async function addPayItem(v: Viewer, input: PayItemInput, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.PAYROLL_OFFICER, HrRoles.MANAGER, HrRoles.OFFICER)) throw new ApiError("HR or the payroll officer adds pay items", 403, "FORBIDDEN");
  if (!PAY_ITEM_LABEL[input.kind] || input.kind === "FINAL_PAY" || input.kind === "LOAN_REPAYMENT") throw new ApiError("Choose what kind of pay item it is", 422);
  if (input.description.trim().length < 3) throw new ApiError("Say what it's for", 422);
  if (!PERIOD.test(input.period) || (input.until && !PERIOD.test(input.until))) throw new ApiError("Choose the month", 422);
  if (input.until && input.until < input.period) throw new ApiError("The last month can't be before the first", 422);
  const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, input.employeeId));
  if (!e || e.status === "TERMINATED") throw new ApiError("Choose a person", 422);
  let amount = (input.amount ?? "").trim();
  if (input.kind === "OVERTIME") {
    if (!input.hours || input.hours <= 0 || input.hours > 80) throw new ApiError("Enter the overtime hours (up to 80)", 422);
    const pay = await openPay(e.payEnc);
    if (!pay) throw new ApiError("Their pay isn't on the staff record yet", 409);
    // Hourly rate = basic ÷ (22 days × 8 hours); overtime at time and a half.
    amount = m(div(p(pay.basic) * BigInt(Math.round(input.hours * 100)) * 15n, 176n * 100n * 10n));
  }
  if (!MONEY.test(amount) || isZero(amount)) throw new ApiError("Enter the amount", 422);
  if (await lockedPeriod(input.period, dbClient.db)) throw new ApiError(`${monthLabel(input.period)} payroll is already approved. Add it to next month.`, 409);
  const [row] = await dbClient.db
    .insert(PayItems)
    .values({
      employeeId: e.id,
      kind: input.kind,
      description: input.description.trim(),
      amountEnc: await seal(m(p(amount)), CTX.item),
      hours: input.kind === "OVERTIME" ? String(input.hours) : null,
      period: input.period,
      until: input.until || null,
      taxable: EARNING_ITEMS.includes(input.kind),
      requestedBy: v.constituentId,
    })
    .returning({ id: PayItems.id });
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "pay_item.requested", resource: { type: "hr_pay_item", id: row.id }, after: { employeeId: e.id, kind: input.kind, period: input.period }, request });
  return { id: row.id, amount: m(p(amount)) };
}

export async function decidePayItem(v: Viewer, id: string, decision: "APPROVE" | "REJECT", note: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER, HrRoles.PAYROLL_APPROVER)) throw new ApiError("The HR Manager or payroll approver decides pay items", 403, "FORBIDDEN");
  if (decision === "REJECT" && note.trim().length < 3) throw new ApiError("Say why", 422);
  await dbClient.db.transaction(async (tx) => {
    const [i] = await tx.select().from(PayItems).where(eq(PayItems.id, id)).for("update");
    if (!i || i.status !== "PENDING") throw new ApiError("This isn't waiting for a decision", 409);
    if (i.requestedBy === v.constituentId) throw new ApiError("Someone else approves pay items you added", 403, "SOD_SELF");
    const [mine] = await tx.select({ id: Employees.id }).from(Employees).where(and(eq(Employees.id, i.employeeId), eq(Employees.constituentId, v.constituentId)));
    if (mine) throw new ApiError("You can't approve a pay item for yourself", 403, "SOD_SELF");
    if (decision === "APPROVE" && (await lockedPeriod(i.period, tx))) throw new ApiError(`${monthLabel(i.period)} payroll is already approved. Ask for it to be added to next month.`, 409);
    needPin(auth, "Enter your approval PIN to decide on this pay item.");
    await tx.update(PayItems).set({ status: decision === "APPROVE" ? "APPROVED" : "REJECTED", decidedBy: v.constituentId, decidedAt: new Date(), note: note.trim() || null }).where(eq(PayItems.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: decision === "APPROVE" ? "pay_item.approved" : "pay_item.declined", resource: { type: "hr_pay_item", id }, after: { kind: i.kind, period: i.period }, reason: note.trim() || undefined, request });
  });
}

/**
 * Final pay from offboarding, as pay items for the month of the last day (or
 * the next open month): leave not taken, and advances still held. Waiting for
 * approval like any pay item; recalculating replaces items not yet decided.
 */
export async function queueFinalPay(tx: Tx, input: { offboardingId: string; employeeId: string; lastDay: string; leavePay: string; leaveDays: number; advanceRecovery: string; by: string }) {
  let period = input.lastDay.slice(0, 7);
  while (await lockedPeriod(period, tx)) period = nextPeriod(period);
  const want: { kind: "FINAL_PAY" | "ADVANCE_RECOVERY"; amount: string; description: string }[] = [
    { kind: "FINAL_PAY", amount: input.leavePay, description: `Annual leave not taken (${input.leaveDays} days)` },
    { kind: "ADVANCE_RECOVERY", amount: input.advanceRecovery, description: "Cash advance still held, recovered on leaving" },
  ];
  for (const w of want) {
    const [existing] = await tx.select().from(PayItems).where(and(eq(PayItems.source, "OFFBOARDING"), eq(PayItems.sourceId, input.offboardingId), eq(PayItems.kind, w.kind)));
    if (existing && existing.status !== "PENDING") continue;
    if (isZero(w.amount)) {
      if (existing) await tx.delete(PayItems).where(eq(PayItems.id, existing.id));
      continue;
    }
    const values = { amountEnc: await seal(m(p(w.amount)), CTX.item), description: w.description, period, until: null, requestedBy: input.by, requestedAt: new Date() };
    if (existing) await tx.update(PayItems).set(values).where(eq(PayItems.id, existing.id));
    else await tx.insert(PayItems).values({ ...values, employeeId: input.employeeId, kind: w.kind, taxable: w.kind === "FINAL_PAY", source: "OFFBOARDING", sourceId: input.offboardingId });
  }
  return period;
}

// ─── Staff loans and salary advances ────────────────────────────────────────

const LOAN_STEPS: ApprovalStep[] = [
  { name: "HR Manager", role: HrRoles.MANAGER },
  { name: "Finance Director", role: HrRoles.PAYROLL_APPROVER },
];

async function loanViews(rows: LoanRow[]) {
  const emps = await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees).where(inArray(Employees.id, [...new Set(rows.map((r) => r.employeeId)), "00000000-0000-0000-0000-000000000000"]));
  const name = new Map(emps.map((e) => [e.id, e.name]));
  return rows.map((l) => ({
    id: l.id,
    number: l.number,
    employeeId: l.employeeId,
    employeeName: name.get(l.employeeId) ?? "",
    type: l.type as "SALARY_ADVANCE" | "STAFF_LOAN",
    amount: m(p(l.amount)),
    months: l.months,
    monthly: m(p(l.monthly)),
    reason: l.reason,
    status: l.status as "PENDING" | "APPROVED" | "PAID_OUT" | "REPAYING" | "CLEARED" | "REJECTED",
    steps: l.steps,
    schedule: l.schedule,
    requestedAt: l.requestedAt.toISOString(),
    paidOutAt: iso(l.paidOutAt),
    financeRef: l.financeRef,
  }));
}

export async function loans(v: Viewer, scope: "mine" | "all") {
  needStaff(v);
  let rows: LoanRow[];
  if (scope === "all") {
    if (!v.pay && !v.manage) throw new ApiError("Loans are for HR and payroll", 403, "FORBIDDEN");
    rows = await dbClient.db.select().from(StaffLoans).orderBy(desc(StaffLoans.requestedAt));
  } else {
    rows = v.employeeId ? await dbClient.db.select().from(StaffLoans).where(eq(StaffLoans.employeeId, v.employeeId)).orderBy(desc(StaffLoans.requestedAt)) : [];
  }
  return { rows: await loanViews(rows), names: Object.fromEntries(await namesOf(rows.flatMap((l) => l.steps.map((s) => s.decidedBy)))) };
}

/** An advance up to half a month's net pay; a loan up to three months' net, repaid over at most 12 months. */
export async function loanLimits(v: Viewer) {
  needStaff(v);
  if (!v.employeeId) throw new ApiError("You don't have an employee record", 404);
  const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, v.employeeId));
  const r = await calcFor(e, thisPeriod(), await monthData(thisPeriod()));
  const net = r ? p(r.calc.net) : 0n;
  const [{ n }] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(StaffLoans).where(and(eq(StaffLoans.employeeId, e.id), inArray(StaffLoans.status, ["PENDING", "APPROVED", "PAID_OUT", "REPAYING"])));
  const floorTo = (v2: bigint, step: bigint) => (v2 / step) * step;
  return {
    net: m(net),
    advanceMax: m(floorTo(net / 2n, 1000n)),
    loanMax: m(floorTo(net * 3n, 10000n)),
    open: n,
    eligible: e.status === "ACTIVE" && e.payGroup === "STAFF" && !e.probationEnd && !!r,
  };
}

export async function applyLoan(v: Viewer, input: { type: "SALARY_ADVANCE" | "STAFF_LOAN"; amount: string; months: number; reason: string }, actor: Actor, request?: RequestContext) {
  const lim = await loanLimits(v);
  if (!["SALARY_ADVANCE", "STAFF_LOAN"].includes(input.type)) throw new ApiError("Choose an advance or a loan", 422);
  if (!lim.eligible) throw new ApiError("Loans and advances are for confirmed staff (after probation)", 403, "NOT_ELIGIBLE");
  if (lim.open) throw new ApiError("You already have a loan or advance open. Repay it first.", 409);
  const amount = (input.amount ?? "").trim();
  if (!MONEY.test(amount) || isZero(amount)) throw new ApiError("Enter the amount", 422);
  const max = input.type === "SALARY_ADVANCE" ? lim.advanceMax : lim.loanMax;
  if (p(amount) > p(max)) throw new ApiError(`The most you can ask for is GHS ${max}`, 422);
  if (input.reason.trim().length < 5) throw new ApiError("Say what it's for", 422);
  const months = input.type === "SALARY_ADVANCE" ? 1 : Math.max(1, Math.min(12, Math.round(input.months || 1)));
  const total = p(amount);
  const monthly = (total + BigInt(months) - 1n) / BigInt(months);
  let period = nextPeriod(thisPeriod());
  const schedule: LoanRepayment[] = [];
  for (let i = 0; i < months; i++) {
    schedule.push({ period, amount: m(i === months - 1 ? total - monthly * BigInt(months - 1) : monthly), paid: false });
    period = nextPeriod(period);
  }
  const row = await dbClient.db.transaction(async (tx) => {
    const year = todayIso().slice(0, 4);
    const { number } = await nextDocumentNumber(tx, { docType: "LN", scope: "GH", period: year, width: 3 });
    const [l] = await tx
      .insert(StaffLoans)
      .values({ number, employeeId: v.employeeId!, type: input.type, amount: m(total), months, monthly: m(monthly), reason: input.reason.trim(), steps: LOAN_STEPS.map((s) => ({ ...s })), schedule, requestedBy: v.constituentId })
      .returning();
    await recordAuditEvent(tx, { actor, module: "hr", action: "loan.requested", resource: { type: "hr_loan", id: l.id }, after: { type: input.type, months }, request });
    return l;
  });
  return { id: row.id, number: row.number };
}

export async function decideLoan(v: Viewer, id: string, decision: "APPROVE" | "REJECT", comment: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needStaff(v);
  if (decision === "REJECT" && comment.trim().length < 3) throw new ApiError("Say why", 422);
  return dbClient.db.transaction(async (tx) => {
    const [l] = await tx.select().from(StaffLoans).where(eq(StaffLoans.id, id)).for("update");
    const steps = (l?.steps ?? []).map((s) => ({ ...s }));
    const step = steps.find((s) => !s.decidedBy);
    if (!l || l.status !== "PENDING" || !step) throw new ApiError("This isn't waiting for a decision", 409);
    if (!hasRole(v, step.role)) throw new ApiError(`${step.name} decides this step`, 403, "FORBIDDEN");
    if (l.employeeId === v.employeeId) throw new ApiError("You can't approve your own loan", 403, "SOD_SELF");
    if (steps.some((s) => s.decidedBy === v.constituentId)) throw new ApiError("You've already decided on this", 403, "SOD_TWICE");
    needPin(auth, "Enter your approval PIN to decide on this loan.");
    Object.assign(step, { decidedBy: v.constituentId, decision, at: new Date().toISOString(), ...(comment.trim() ? { comment: comment.trim() } : {}) });
    const next = steps.find((s) => !s.decidedBy);
    const status = decision === "REJECT" ? "REJECTED" : next ? "PENDING" : "APPROVED";
    await tx.update(StaffLoans).set({ steps, status }).where(eq(StaffLoans.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: `loan.${decision.toLowerCase()}`, resource: { type: "hr_loan", id }, after: { step: step.name, status }, reason: comment.trim() || undefined, request });
    return { status };
  });
}

/** YPF Finance has paid the loan out: the payroll team records Finance's reference; repayments then come off payroll. */
export async function recordLoanPaid(v: Viewer, id: string, reference: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!payrollTeam(v)) throw new ApiError("The payroll officer or payroll approver records the payout", 403, "FORBIDDEN");
  const ref = reference.trim();
  if (ref.length < 3 || ref.length > 80) throw new ApiError("Enter YPF Finance's payment reference", 422);
  await dbClient.db.transaction(async (tx) => {
    const [l] = await tx.select().from(StaffLoans).where(eq(StaffLoans.id, id)).for("update");
    if (!l || l.status !== "APPROVED") throw new ApiError("Only an approved loan is paid out", 409);
    // Repayments start in the first month whose payroll isn't approved yet.
    let first = nextPeriod(thisPeriod());
    if (l.schedule[0] && l.schedule[0].period > first) first = l.schedule[0].period;
    while (await lockedPeriod(first, tx)) first = nextPeriod(first);
    let period = first;
    const schedule = l.schedule.map((x) => {
      const row = { ...x, period };
      period = nextPeriod(period);
      return row;
    });
    await tx.update(StaffLoans).set({ status: "REPAYING", paidOutAt: new Date(), paidOutBy: v.constituentId, financeRef: ref, schedule }).where(eq(StaffLoans.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "loan.paid_out", resource: { type: "hr_loan", id }, after: { financeRef: ref, firstRepayment: first }, request });
  });
}

// ─── Cost allocation, posting to Finance, leave liability ───────────────────

type Split = { projectId: string | null; pct: number; basis: string }[];

/** Each person's split for the month: approved timesheets, else HR's standing split, else the position's funding. */
async function splitsFor(run: RunRow, employeeIds: string[]) {
  const { start, end } = monthBounds(run.period);
  const [sheets, emps, positions] = await Promise.all([
    employeeIds.length
      ? dbClient.db.select().from(Timesheets).where(and(inArray(Timesheets.employeeId, employeeIds), eq(Timesheets.status, "APPROVED"), gte(Timesheets.weekStart, start), lte(Timesheets.weekStart, end)))
      : Promise.resolve([]),
    employeeIds.length ? dbClient.db.select({ id: Employees.id, positionId: Employees.positionId, split: Employees.programmeSplit }).from(Employees).where(inArray(Employees.id, employeeIds)) : Promise.resolve([]),
    dbClient.db.select({ id: Positions.id, funding: Positions.funding }).from(Positions),
  ]);
  const funding = new Map(positions.map((x) => [x.id, x.funding]));
  const out = new Map<string, Split>();
  for (const id of employeeIds) {
    const mine = sheets.filter((t) => t.employeeId === id);
    const by = new Map<string | null, number>();
    for (const t of mine) for (const l of t.lines) by.set(l.projectId, (by.get(l.projectId) ?? 0) + l.hours.reduce((a, b) => a + b, 0));
    const total = [...by.values()].reduce((a, b) => a + b, 0);
    if (total > 0) {
      out.set(id, [...by.entries()].map(([projectId, h]) => ({ projectId, pct: (h / total) * 100, basis: "Timesheets" })));
      continue;
    }
    const e = emps.find((x) => x.id === id);
    const standing: FundingSplit | null = e?.split?.length ? e.split : null;
    const f: FundingSplit = standing ?? (e?.positionId ? funding.get(e.positionId) : null) ?? [{ projectId: null, pct: 100 }];
    out.set(id, f.map((x) => ({ ...x, basis: standing ? "Programme split" : "Position funding" })));
  }
  return out;
}

/** Splits pesewas by percentages so the parts add up exactly (largest remainder). */
function allocate(total: bigint, split: Split): { projectId: string | null; amount: bigint }[] {
  const scaled = split.map((s) => ({ projectId: s.projectId, w: BigInt(Math.round(s.pct * 10000)) }));
  const W = scaled.reduce((a, s) => a + s.w, 0n) || 1n;
  const parts = scaled.map((s) => ({ projectId: s.projectId, amount: (total * s.w) / W, rem: (total * s.w) % W }));
  let left = total - parts.reduce((a, x) => a + x.amount, 0n);
  for (const x of [...parts].sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : 0))) {
    if (left <= 0n) break;
    x.amount += 1n;
    left -= 1n;
  }
  return parts;
}

async function runCosts(run: RunRow) {
  const slips = await dbClient.db.select().from(Payslips).where(eq(Payslips.runId, run.id));
  const contents = await Promise.all(slips.map(async (s) => ({ s, c: await openSlip(s) })));
  const splits = await splitsFor(run, slips.map((s) => s.employeeId));
  return { contents, splits };
}

export async function costAllocation(v: Viewer, runId: string) {
  needPayView(v);
  const run = await loadRun(runId);
  const { contents, splits } = await runCosts(run);
  const project = await projectNames();
  const rows = new Map<string, { programme: string; cost: bigint; people: Set<string>; basis: Set<string> }>();
  for (const { s, c } of contents) {
    const split = splits.get(s.employeeId)!;
    const parts = allocate(p(c.employerCost), split);
    split.forEach((x, i) => {
      const name = project(x.projectId);
      const r = rows.get(name) ?? { programme: name, cost: 0n, people: new Set<string>(), basis: new Set<string>() };
      r.cost += parts[i].amount;
      r.people.add(s.employeeId);
      r.basis.add(x.basis);
      rows.set(name, r);
    });
  }
  return {
    rows: [...rows.values()].map((r) => ({ programme: r.programme, cost: m(r.cost), people: r.people.size, basis: [...r.basis].join(" + ") })).sort((a, b) => (p(b.cost) > p(a.cost) ? 1 : -1)),
    total: m(p(run.employerCost)),
    posting: run.journalRef ? { runId, ref: run.journalRef, at: iso(run.postedAt), by: run.postedBy } : null,
  };
}

/** The cost journal for a run (balanced: debits = gross + employer SSNIT = credits). */
export async function payrollJournalLines(run: RunRow): Promise<PayrollJournalLine[]> {
  const { contents, splits } = await runCosts(run);
  const project = await projectNames();
  const debit = new Map<string, { code: string; projectId: string | null; amount: bigint }>();
  const add = (code: string, projectId: string | null, amount: bigint) => {
    const k = `${code}|${projectId ?? ""}`;
    const cur = debit.get(k) ?? { code, projectId, amount: 0n };
    cur.amount += amount;
    debit.set(k, cur);
  };
  let paye = 0n, ssnit = 0n, loansBack = 0n, other = 0n, net = 0n;
  for (const { s, c } of contents) {
    const split = splits.get(s.employeeId)!;
    const er = p(c.lines.find((l) => l.code === "SSNIT_ER")?.amount ?? "0");
    for (const x of allocate(p(c.gross), split)) add("6100", x.projectId, x.amount);
    for (const x of allocate(er, split)) add("6110", x.projectId, x.amount);
    const ee = p(c.lines.find((l) => l.code === "SSNIT_EE")?.amount ?? "0");
    const tax = p(c.lines.find((l) => l.code === "PAYE")?.amount ?? "0");
    const loanBack = p(c.loanDeductions);
    paye += tax;
    ssnit += ee + er;
    loansBack += loanBack;
    other += p(c.deductions) - ee - tax - loanBack;
    net += p(c.net);
  }
  const label = monthLabel(run.period);
  const all: PayrollJournalLine[] = [
    ...[...debit.values()].filter((d) => d.amount > 0n).map((d) => ({ code: d.code, debit: m(d.amount), projectId: d.projectId, description: `${d.code === "6100" ? "Salaries" : "Employer SSNIT"} ${label}: ${project(d.projectId)}` })),
    { code: "2310", credit: m(paye), description: `PAYE ${label}` },
    { code: "2320", credit: m(ssnit), description: `SSNIT ${label} (employee and employer)` },
    { code: "1240", credit: m(loansBack), description: `Staff loan and advance repayments ${label}` },
    { code: "2200", credit: m(other), description: `Welfare dues and other deductions ${label}` },
    { code: "2330", credit: m(net), description: `Net pay ${label}` },
  ];
  return all.filter((l) => !isZero(l.debit ?? l.credit ?? "0"));
}

/**
 * Posts the approved run's cost to YPF Finance as one journal:
 *   Dr 6100 salaries (gross) and Dr 6110 employer SSNIT, by programme, General fund
 *   Cr 2310 PAYE · Cr 2320 SSNIT (employee + employer) · Cr 1240 staff loan
 *   repayments · Cr 2200 welfare dues and other deductions · Cr 2330 net pay
 * Finance pays net pay, PAYE and SSNIT from there.
 */
export async function postToFinance(v: Viewer, runId: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!payrollTeam(v)) throw new ApiError("The payroll officer or payroll approver posts payroll", 403, "FORBIDDEN");
  const run = await loadRun(runId);
  if (!["APPROVED", "PAID"].includes(run.status)) throw new ApiError("Post the cost split once payroll is approved", 409);
  if (run.journalRef) throw new ApiError("Already posted", 409);
  const lines = await payrollJournalLines(run);
  const label = monthLabel(run.period);
  const ref = await dbClient.db.transaction(async (tx) => {
    const [locked] = await tx.select().from(PayRuns).where(eq(PayRuns.id, runId)).for("update");
    if (locked.journalRef) throw new ApiError("Already posted", 409);
    const j = await postPayrollJournal(tx, { runId, period: run.period, postingDate: monthBounds(run.period).end, memo: `Payroll ${label} (YPF People ${run.financeRef ?? run.period})`, lines }, actor);
    const journalRef = j.number ?? `JV-PAY-${run.period}`;
    await tx.update(PayRuns).set({ journalId: j.id, journalRef, postedBy: v.constituentId, postedAt: new Date() }).where(eq(PayRuns.id, runId));
    await recordAuditEvent(tx, { actor, module: "hr", action: "payroll.cost_posted", resource: { type: "hr_pay_run", id: runId }, after: { journalRef }, request });
    return journalRef;
  });
  return ref;
}

/** Leave earned but not taken, valued at each person's daily rate (basic ÷ 22): the provision Finance books. */
export async function leaveLiability(v: Viewer) {
  needPayView(v);
  const emps = await dbClient.db
    .select({ e: Employees, department: Departments.name })
    .from(Employees)
    .innerJoin(Departments, eq(Departments.id, Employees.departmentId))
    .where(and(inArray(Employees.status, ["ACTIVE", "NOTICE", "ON_LEAVE"]), eq(Employees.payGroup, "STAFF")))
    .orderBy(asc(Employees.name));
  const rows = [];
  for (const { e, department } of emps) {
    const pay = await openPay(e.payEnc);
    if (!pay) continue;
    const days = Math.max(0, (await balancesFor(e.id)).find((b) => b.code === "ANNUAL")?.left ?? 0);
    const daily = div(p(pay.basic), 22n);
    rows.push({ employeeId: e.id, name: e.name, department, days, daily: m(daily), value: m(daily * BigInt(days)) });
  }
  return { rows, total: m(rows.reduce((a, r) => a + p(r.value), 0n)), days: rows.reduce((a, r) => a + r.days, 0) };
}

export async function payrollConfig(v: Viewer) {
  needStaff(v);
  const grades = await dbClient.db.select().from(Grades).orderBy(asc(Grades.code));
  const show = v.pay || v.manage;
  return {
    pack: PACK_VERSION,
    paye: PAYE_BANDS,
    ssnit: { employee: Number(SSNIT.employee), employer: Number(SSNIT.employer) },
    welfare: WELFARE_DUES,
    allowances: ALLOWANCES,
    grades: grades.map((g) => ({ id: g.id, code: g.code, name: g.name, min: show ? g.min : "", mid: show ? g.mid : "", max: show ? g.max : "" })),
  };
}

// ─── Inbox ──────────────────────────────────────────────────────────────────

export async function payrollTasks(v: Viewer) {
  needStaff(v);
  const out: { id: string; kind: "PAYROLL"; title: string; detail: string; href: string; at: string; amount?: string }[] = [];
  if (!v.roles.length) return out;
  if (v.pay) {
    for (const r of await dbClient.db.select().from(PayRuns).where(ne(PayRuns.status, "PAID"))) {
      const label = monthLabel(r.period);
      const net = m(p(r.net));
      if (r.status === "DRAFT" && hasRole(v, HrRoles.PAYROLL_OFFICER) && r.period <= thisPeriod()) out.push({ id: r.id, kind: "PAYROLL", title: `Payroll: calculate ${label}`, detail: "Run the calculation and review what changed", href: `/payroll/${r.id}`, at: r.createdAt.toISOString() });
      if (r.status === "CALCULATED" && hasRole(v, HrRoles.MANAGER) && r.preparedBy !== v.constituentId) out.push({ id: r.id, kind: "PAYROLL", title: `Payroll: HR check for ${label}`, detail: `${r.headcount} people · net GHS ${net}`, href: `/payroll/${r.id}`, at: iso(r.calculatedAt) ?? "", amount: net });
      if (r.status === "HR_APPROVED" && hasRole(v, HrRoles.PAYROLL_APPROVER) && r.preparedBy !== v.constituentId && r.hrApprovedBy !== v.constituentId) out.push({ id: r.id, kind: "PAYROLL", title: `Payroll: approve ${label}`, detail: `${r.headcount} people · net GHS ${net}`, href: `/payroll/${r.id}`, at: iso(r.hrApprovedAt) ?? "", amount: net });
      if (r.status === "APPROVED" && payrollTeam(v)) out.push({ id: r.id, kind: "PAYROLL", title: `Payroll: record payment for ${label}`, detail: "Once YPF Finance has paid, record its payment reference", href: `/payroll/${r.id}`, at: iso(r.approvedAt) ?? "", amount: net });
    }
  }
  if (hasRole(v, HrRoles.MANAGER, HrRoles.PAYROLL_APPROVER)) {
    const items = await dbClient.db.select().from(PayItems).where(and(eq(PayItems.status, "PENDING"), ne(PayItems.requestedBy, v.constituentId)));
    if (items.length) out.push({ id: "pay-items", kind: "PAYROLL", title: `${items.length} pay item${items.length === 1 ? "" : "s"} to approve`, detail: "Bonuses, overtime, deductions and final pay", href: "/payroll/items", at: items[0].requestedAt.toISOString() });
  }
  for (const l of await dbClient.db.select().from(StaffLoans).where(eq(StaffLoans.status, "PENDING"))) {
    const step = l.steps.find((s) => !s.decidedBy);
    if (step && hasRole(v, step.role) && l.employeeId !== v.employeeId && !l.steps.some((s) => s.decidedBy === v.constituentId))
      out.push({ id: l.id, kind: "PAYROLL", title: `${l.type === "SALARY_ADVANCE" ? "Salary advance" : "Staff loan"} ${l.number}`, detail: `${step.name} · GHS ${m(p(l.amount))}`, href: "/loans", at: l.requestedAt.toISOString(), amount: m(p(l.amount)) });
  }
  return out;
}
