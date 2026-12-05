/**
 * YPF People payroll against a real database: the Ghana pack in exact
 * pesewas; pay items approved by someone else with the PIN; staff loans
 * through two approvers and Finance's payout reference; a pay run calculated
 * from records, its checks, three different signers, statutory files, the
 * cost journal for YPF Finance (balanced), recording Finance's payment,
 * payslips released to staff only then; final pay from offboarding.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { type Actor, type SessionAuthState } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { HrRoles } from "@/modules/hr/policies";
import { Departments, Employees, Grades, PayItems, PayRuns, Payslips, StaffLoans } from "@/modules/hr/db/schema";
import { PACK_VERSION, calculatePay, p, paye, ssnitTiers } from "@/modules/hr/domain/ghanaPay";
import * as R from "@/modules/hr/services/records";
import * as PR from "@/modules/hr/services/payroll";
import { listPeopleNotifications } from "@/modules/hr/services/notifications";

const tag = randomUUID().slice(0, 8);
const P = "2091-03";
const NEXT = "2091-04";
const pin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: new Date() });
const noPin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: null });
const made: string[] = [];

async function person(label: string, role?: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: label, lastName: `Pay${tag}`, email: `hrp-${label.toLowerCase()}-${tag}@ypf.test` })
    .returning();
  made.push(c.id);
  if (role) await dbClient.db.insert(RoleAssignments).values({ constituentId: c.id, role, scopeType: "global" });
  return { id: c.id, email: c.email!, name: `${label} Pay${tag}`, actor: { type: "USER", constituentId: c.id } as Actor };
}

async function cookieFor(x: { id: string; email: string }) {
  const userId = randomUUID();
  const s = await createSession({ constituentId: x.id, userId });
  await dbClient.db.transaction((tx) => markMfaVerified(tx, s.id, "TOTP"));
  return `access_token=${encodeData({ id: userId, constituentId: x.id, email: x.email, fullName: "HR Test", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
}

describe("Ghana pay pack (exact pesewas)", () => {
  it("works out SSNIT, PAYE, welfare and net for staff, and none of SSNIT or welfare for interns", () => {
    const c = calculatePay({ basic: "5000.00", allowances: [{ code: "TRANSPORT", amount: "300.00" }], payGroup: "STAFF" });
    expect(c.ssnitEmployee).toBe("275.00");
    expect(c.ssnitEmployer).toBe("650.00");
    expect(c.chargeable).toBe("5025.00");
    // 0 + 110×5% + 130×10% + 3166.67×17.5% + 1128.33×25% = 854.74975
    expect(c.paye).toBe("854.75");
    expect(c.net).toBe("4150.25");
    expect(c.employerCost).toBe("5950.00");
    const nss = calculatePay({ basic: "0", allowances: [{ code: "NSS", amount: "715.57" }], payGroup: "INTERN_NSS" });
    expect(nss.ssnitEmployee).toBe("0.00");
    expect(nss.paye).toBe("0.00");
    expect(nss.net).toBe("715.57");
    expect(paye(p("490.00"))).toBe(0n);
    expect(ssnitTiers("5000.00", "275.00", "650.00")).toEqual({ tier1: "675.00", tier2: "250.00" });
  });

  it("prorates joiners and takes unpaid days off basic", () => {
    const c = calculatePay({ basic: "2200.00", allowances: [], payGroup: "STAFF", prorate: { num: 11, den: 22 }, unpaidDays: 1 });
    // 1100.00 for half the month, less one day at 1100 ÷ 22 = 50.00
    expect(c.lines.find((l) => l.code === "BASIC")?.amount).toBe("1050.00");
    expect(c.gross).toBe("1050.00");
  });
});

describe("People payroll", () => {
  let officer: Awaited<ReturnType<typeof person>>;
  let hrm: Awaited<ReturnType<typeof person>>;
  let fd: Awaited<ReturnType<typeof person>>;
  let staff: Awaited<ReturnType<typeof person>>;
  let staff2: Awaited<ReturnType<typeof person>>;
  let dept: string;
  let grade: string;
  let runId: string;
  let staffEmp: string;
  let staff2Emp: string;
  let loanId: string;
  const emps: string[] = [];
  const v = (x: { id: string }) => R.viewerFor(x.id);

  // The test months are fixed, so a run that crashed before its clean-up
  // would block the next one: clear them on the way in as well as out.
  const dropTestRuns = async () => {
    const runs = await dbClient.db.select({ id: PayRuns.id }).from(PayRuns).where(inArray(PayRuns.period, [P, NEXT]));
    if (runs.length) {
      await dbClient.db.delete(Payslips).where(inArray(Payslips.runId, runs.map((r) => r.id)));
      await dbClient.db.delete(PayRuns).where(inArray(PayRuns.id, runs.map((r) => r.id)));
    }
  };

  beforeAll(async () => {
    await dropTestRuns();
    [officer, hrm, fd, staff, staff2] = await Promise.all([person("Officer", HrRoles.PAYROLL_OFFICER), person("Akosua", HrRoles.MANAGER), person("Fin", HrRoles.PAYROLL_APPROVER), person("Staff"), person("Second")]);
    dept = (await R.saveDepartment(await v(hrm), { name: `Payroll ${tag}` }, hrm.actor)).id;
    grade = (await R.saveGrade(await v(hrm), { code: `P${tag.slice(0, 4)}`, name: "Officer", min: "2000.00", mid: "4000.00", max: "6000.00" }, hrm.actor, pin())).id;
    const add = async (x: typeof staff, pay: { basic: string; allowances: { code: string; amount: string }[] }) => {
      const id = (await R.createEmployee(await v(hrm), { name: x.name, email: x.email, title: "Officer", departmentId: dept, contractType: "PERMANENT", hireDate: "2025-01-06", probationEnd: null, pay }, hrm.actor, pin())).id;
      emps.push(id);
      return id;
    };
    staffEmp = await add(staff, { basic: "5000.00", allowances: [{ code: "TRANSPORT", amount: "300.00" }] });
    staff2Emp = await add(staff2, { basic: "3000.00", allowances: [] });
    const [run] = await dbClient.db.insert(PayRuns).values({ period: P, packVersion: PACK_VERSION }).returning();
    runId = run.id;
  });

  afterAll(async () => {
    if (emps.length) {
      await dbClient.db.delete(PayItems).where(inArray(PayItems.employeeId, emps));
      await dbClient.db.delete(StaffLoans).where(inArray(StaffLoans.employeeId, emps));
    }
    await dropTestRuns();
    if (emps.length) await dbClient.db.delete(Employees).where(inArray(Employees.id, emps));
    if (grade) await dbClient.db.delete(Grades).where(eq(Grades.id, grade));
    if (dept) await dbClient.db.delete(Departments).where(eq(Departments.id, dept));
    await dbClient.db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
    await dbClient.db.delete(schema.Constituents).where(inArray(schema.Constituents.id, made));
  });

  it("pay items: worked out overtime, approved by someone else with the PIN", async () => {
    await expect(PR.addPayItem(await v(staff), { employeeId: staffEmp, kind: "BONUS", description: "Me", amount: "100.00", hours: null, period: P, until: null }, staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    const bonus = await PR.addPayItem(await v(officer), { employeeId: staffEmp, kind: "BONUS", description: "Year-end bonus", amount: "500.00", hours: null, period: P, until: null }, officer.actor);
    const ot = await PR.addPayItem(await v(officer), { employeeId: staff2Emp, kind: "OVERTIME", description: "Weekend event", amount: "", hours: 10, period: P, until: null }, officer.actor);
    // 3000 ÷ 176 × 1.5 × 10 = 255.68
    expect(ot.amount).toBe("255.68");
    await expect(PR.decidePayItem(await v(officer), bonus.id, "APPROVE", "", officer.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await expect(PR.decidePayItem(await v(hrm), bonus.id, "APPROVE", "", hrm.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await expect(PR.decidePayItem(await v(hrm), ot.id, "REJECT", "", hrm.actor, pin())).rejects.toMatchObject({ statusCode: 422 });
    await PR.decidePayItem(await v(hrm), bonus.id, "APPROVE", "", hrm.actor, pin());
    await PR.decidePayItem(await v(fd), ot.id, "APPROVE", "Agreed", fd.actor, pin());
    const list = await PR.payItems(await v(hrm));
    expect(list.rows.filter((i) => emps.includes(i.employeeId)).every((i) => i.status === "APPROVED")).toBe(true);
    await expect(PR.payItems(await v(staff))).rejects.toMatchObject({ statusCode: 403 });
  });

  it("loans: limits, two approvers (never your own), Finance's payout reference", async () => {
    const lim = await PR.loanLimits(await v(staff));
    expect(lim.eligible).toBe(true);
    expect(lim.net).toBe("4150.25");
    expect(lim.advanceMax).toBe("2070.00");
    expect(lim.loanMax).toBe("12400.00");
    await expect(PR.applyLoan(await v(staff), { type: "STAFF_LOAN", amount: "20000.00", months: 3, reason: "School fees" }, staff.actor)).rejects.toMatchObject({ statusCode: 422 });
    const l = await PR.applyLoan(await v(staff), { type: "STAFF_LOAN", amount: "1200.00", months: 3, reason: "School fees" }, staff.actor);
    loanId = l.id;
    await expect(PR.applyLoan(await v(staff), { type: "SALARY_ADVANCE", amount: "100.00", months: 1, reason: "Rent due" }, staff.actor)).rejects.toMatchObject({ statusCode: 409 });
    await expect(PR.decideLoan(await v(fd), loanId, "APPROVE", "", fd.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await PR.decideLoan(await v(hrm), loanId, "APPROVE", "", hrm.actor, pin());
    expect(await PR.payrollTasks(await v(fd))).toEqual(expect.arrayContaining([expect.objectContaining({ id: loanId })]));
    expect((await PR.decideLoan(await v(fd), loanId, "APPROVE", "", fd.actor, pin())).status).toBe("APPROVED");
    expect((await listPeopleNotifications(await v(staff))).some((n) => n.id === `loan:${loanId}:approved`)).toBe(true);
    await expect(PR.recordLoanPaid(await v(staff), loanId, "PV-1", staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    await PR.recordLoanPaid(await v(officer), loanId, `PV-${tag}`, officer.actor);
    const mine = await PR.loans(await v(staff), "mine");
    expect(mine.rows[0]).toMatchObject({ status: "REPAYING", monthly: "400.00", financeRef: `PV-${tag}` });
    expect(mine.rows[0].schedule.map((x) => x.amount)).toEqual(["400.00", "400.00", "400.00"]);
    // The test month is far ahead; move the first repayment into it.
    const [row] = await dbClient.db.select().from(StaffLoans).where(eq(StaffLoans.id, loanId));
    await dbClient.db.update(StaffLoans).set({ schedule: row.schedule.map((x, i) => ({ ...x, period: i === 0 ? P : `2091-0${i + 4}` })) }).where(eq(StaffLoans.id, loanId));
  });

  it("calculates from records, checks, three different signers, statutory files and a balanced journal", async () => {
    await expect(PR.calculateRun(await v(hrm), runId, hrm.actor)).rejects.toMatchObject({ statusCode: 403 });
    // Two people paid into one account: a serious check.
    await dbClient.db.update(Employees).set({ bankBidx: `same-${tag}`, bankMasked: "•••• 1234" }).where(inArray(Employees.id, emps));
    await PR.calculateRun(await v(officer), runId, officer.actor);
    const { run, payslips } = await PR.payRun(await v(hrm), runId);
    expect(run.status).toBe("CALCULATED");
    const mine = payslips.find((s) => s.employeeId === staffEmp)!;
    expect(mine.gross).toBe("5800.00");
    expect(mine.lines.map((l) => l.code)).toEqual(expect.arrayContaining(["BASIC", "TRANSPORT", "SSNIT_EE", "PAYE", "WELFARE", "SSNIT_ER", `LOAN-${loanId}`]));
    expect(mine.lines.some((l) => l.code.startsWith("BONUS-"))).toBe(true);
    expect(payslips.find((s) => s.employeeId === staff2Emp)!.gross).toBe("3255.68");
    const shared = run.findings.filter((f) => f.detector === "SHARED_BANK" && emps.includes(f.employeeId));
    expect(shared).toHaveLength(2);

    await expect(PR.postToFinance(await v(officer), runId, officer.actor)).rejects.toMatchObject({ statusCode: 409 });
    await expect(PR.hrApproveRun(await v(hrm), runId, hrm.actor, pin())).rejects.toMatchObject({ code: "OPEN_FINDINGS" });
    await expect(PR.resolveFinding(await v(officer), runId, shared[0].id, "ACCEPTED", "ok", officer.actor)).rejects.toMatchObject({ statusCode: 422 });
    for (const f of (await PR.payRun(await v(hrm), runId)).run.findings.filter((x) => x.status === "OPEN" && x.severity === "HIGH")) {
      await PR.resolveFinding(await v(officer), runId, f.id, "FIXED", "Called both; the second account was a typo and HR corrected it.", officer.actor);
    }
    await expect(PR.approveRun(await v(fd), runId, fd.actor, pin())).rejects.toMatchObject({ statusCode: 409 });
    await expect(PR.hrApproveRun(await v(hrm), runId, hrm.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await PR.hrApproveRun(await v(hrm), runId, hrm.actor, pin());
    expect(await PR.payrollTasks(await v(fd))).toEqual(expect.arrayContaining([expect.objectContaining({ id: runId, title: expect.stringContaining("approve") })]));
    await expect(PR.approveRun(await v(hrm), runId, hrm.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await PR.approveRun(await v(fd), runId, fd.actor, pin());
    expect((await PR.payRun(await v(fd), runId)).run).toMatchObject({ status: "APPROVED", financeRef: `PAYROLL-${P}` });

    const stat = await PR.statutory(await v(officer), runId);
    expect(stat.ssnit.find((r) => r.name === staff.name)).toMatchObject({ basic: "5000.00", employee: "275.00", employer: "650.00", tier1: "675.00", tier2: "250.00" });
    expect(stat.bank.find((r) => r.name === staff.name)?.reference).toBe(`YPF SALARY ${P}`);

    const split = await PR.costAllocation(await v(officer), runId);
    expect(split.rows.reduce((a, r) => a + p(r.cost), 0n)).toBe(p(split.total));
    const runRow = (await dbClient.db.select().from(PayRuns).where(eq(PayRuns.id, runId)))[0];
    const lines = await PR.payrollJournalLines(runRow);
    const dr = lines.reduce((a, l) => a + p(l.debit ?? "0"), 0n);
    const cr = lines.reduce((a, l) => a + p(l.credit ?? "0"), 0n);
    expect(dr).toBe(cr);
    expect(dr).toBe(p(runRow.employerCost));
    expect(lines.find((l) => l.code === "2330")?.credit).toBe(runRow.net);
    expect(p(lines.find((l) => l.code === "1240")?.credit ?? "0")).toBeGreaterThanOrEqual(p("400.00"));
  });

  it("payslips reach staff once Finance's payment is recorded; loans repaid; next month opened", async () => {
    const slip = (await PR.payRun(await v(officer), runId)).payslips.find((s) => s.employeeId === staffEmp)!;
    expect(await PR.myPayslips(await v(staff))).toHaveLength(0);
    await expect(PR.payslip(await v(staff), slip.id, staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(PR.recordRunPaid(await v(officer), runId, "x", officer.actor)).rejects.toMatchObject({ statusCode: 422 });
    await PR.recordRunPaid(await v(officer), runId, `TRF-${tag}`, officer.actor);
    expect((await PR.myPayslips(await v(staff))).map((s) => s.id)).toEqual([slip.id]);
    expect((await PR.payslip(await v(staff), slip.id, staff.actor)).net).toBe(slip.net);
    await expect(PR.payslip(await v(staff2), slip.id, staff2.actor)).rejects.toMatchObject({ statusCode: 403 });
    expect((await listPeopleNotifications(await v(staff))).some((n) => n.id === `slip:${slip.id}`)).toBe(true);
    const [loan] = await dbClient.db.select().from(StaffLoans).where(eq(StaffLoans.id, loanId));
    expect(loan.schedule[0].paid).toBe(true);
    expect(loan.status).toBe("REPAYING");
    expect((await dbClient.db.select().from(PayRuns).where(eq(PayRuns.period, NEXT))).length).toBe(1);
    await expect(PR.addPayItem(await v(officer), { employeeId: staffEmp, kind: "BONUS", description: "Late", amount: "10.00", hours: null, period: P, until: null }, officer.actor)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("final pay from offboarding goes to the next open month as pay items", async () => {
    const offboardingId = randomUUID();
    const period = await dbClient.db.transaction((tx) => PR.queueFinalPay(tx, { offboardingId, employeeId: staff2Emp, lastDay: `${P}-20`, leavePay: "540.00", leaveDays: 4, advanceRecovery: "0.00", by: hrm.id }));
    expect(period).toBe(NEXT);
    const items = await dbClient.db.select().from(PayItems).where(eq(PayItems.sourceId, offboardingId));
    expect(items.map((i) => [i.kind, i.status, i.period])).toEqual([["FINAL_PAY", "PENDING", NEXT]]);
    // Recalculating replaces an undecided item instead of adding another.
    await dbClient.db.transaction((tx) => PR.queueFinalPay(tx, { offboardingId, employeeId: staff2Emp, lastDay: `${P}-20`, leavePay: "600.00", leaveDays: 5, advanceRecovery: "150.00", by: hrm.id }));
    expect((await dbClient.db.select().from(PayItems).where(eq(PayItems.sourceId, offboardingId))).map((i) => i.kind).sort()).toEqual(["ADVANCE_RECOVERY", "FINAL_PAY"]);
  });

  it("leave liability, settings and the HTTP routes", async () => {
    const liab = await PR.leaveLiability(await v(fd));
    const row = liab.rows.find((r) => r.employeeId === staffEmp)!;
    expect(row.daily).toBe("227.27");
    expect((await PR.payrollConfig(await v(staff))).pack).toBe(PACK_VERSION);
    const staffCookie = await cookieFor(staff);
    expect((await request(server).get("/api/v1/hr/pay-runs").set("Cookie", staffCookie)).status).toBe(403);
    expect((await request(server).get("/api/v1/hr/payslips/mine").set("Cookie", staffCookie)).body.data).toHaveLength(1);
    const res = await request(server).get("/api/v1/hr/pay-runs").set("Cookie", await cookieFor(officer));
    expect(res.status).toBe(200);
    expect(res.body.data.rows.some((r: { id: string }) => r.id === runId)).toBe(true);
    expect((await request(server).get(`/api/v1/hr/employees/${staffEmp}/payslips`).set("Cookie", await cookieFor(staff2))).body.data).toEqual([]);
  });
});
