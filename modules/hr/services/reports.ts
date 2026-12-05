/**
 * People reports and the Management Board summary (People release 5).
 *
 *  · Reports (hr.reports.read): headcount, contracts, payroll by month and cost
 *    by programme (only for people who may see pay), leave taken, the hiring
 *    funnel, a 12-month headcount trend, turnover, sick days, mandatory
 *    training completion and the latest eNPS.
 *  · Board summary (hr.summary.read): totals only. No names, no one's pay, and
 *    nothing about who a case concerns.
 */
import { and, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { Courses, Departments, Employees, JobApplications, Jobs, LeaveRequests, Offboardings, PayRuns, TrainingRecords } from "../db/schema";
import { LEAVE_TYPES, addDays, todayIso } from "../domain/ghanaLeave";
import { monthLabel } from "../domain/ghanaPay";
import { caseCounts } from "./cases";
import { costAllocation } from "./payroll";
import { needStaff, type Viewer } from "./records";
import { latestEnps } from "./surveys";

const IN_POST = ["ACTIVE", "NOTICE", "ON_LEAVE"];
const STAGES = ["APPLIED", "SCREEN", "INTERVIEW", "OFFER", "HIRED"] as const;
const CONTRACTS = ["PERMANENT", "FIXED", "INTERN", "NSS", "CONSULTANT"] as const;

const pct1 = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);

async function staffFacts() {
  return dbClient.db
    .select({ id: Employees.id, status: Employees.status, departmentId: Employees.departmentId, contractType: Employees.contractType, hireDate: Employees.hireDate, terminationDate: Employees.terminationDate })
    .from(Employees);
}

export async function reports(v: Viewer) {
  needStaff(v);
  if (!v.reports) throw new ApiError("Reports are for HR and leadership", 403, "FORBIDDEN");
  const t = todayIso();
  const year = t.slice(0, 4);
  const yearAgo = addDays(t, -365);
  const [staff, depts, runs, leave, apps, offs, courses, training, enps] = await Promise.all([
    staffFacts(),
    dbClient.db.select({ id: Departments.id, name: Departments.name }).from(Departments).orderBy(Departments.name),
    v.pay ? dbClient.db.select().from(PayRuns).where(inArray(PayRuns.status, ["CALCULATED", "HR_APPROVED", "APPROVED", "PAID"])).orderBy(PayRuns.period) : Promise.resolve([]),
    dbClient.db.select({ type: LeaveRequests.type, days: LeaveRequests.days }).from(LeaveRequests).where(and(eq(LeaveRequests.status, "APPROVED"), gte(LeaveRequests.startDate, `${year}-01-01`), sql`${LeaveRequests.startDate} <= ${`${year}-12-31`}`)),
    dbClient.db.select({ stage: JobApplications.stage, events: JobApplications.events }).from(JobApplications),
    dbClient.db.select({ employeeId: Offboardings.employeeId, lastDay: Offboardings.lastDay }).from(Offboardings).where(and(gte(Offboardings.lastDay, yearAgo), ne(Offboardings.status, "CANCELLED"))),
    dbClient.db.select({ id: Courses.id, title: Courses.title }).from(Courses).where(and(eq(Courses.mandatory, true), eq(Courses.active, true))),
    dbClient.db.select({ courseId: TrainingRecords.courseId, employeeId: TrainingRecords.employeeId, status: TrainingRecords.status, expiresAt: TrainingRecords.expiresAt }).from(TrainingRecords),
    latestEnps(),
  ]);
  const active = staff.filter((e) => IN_POST.includes(e.status));
  const activeIds = new Set(active.map((e) => e.id));

  // Applicants who reached each stage (a rejected applicant counts for the stages they passed).
  const reached = (a: (typeof apps)[number]) => {
    if (a.stage !== "REJECTED") return STAGES.indexOf(a.stage as (typeof STAGES)[number]);
    const seen = (a.events ?? []).map((e) => STAGES.indexOf((/^Moved to (\w+)/.exec(e.text)?.[1] ?? (/offer/i.test(e.text) ? "offer" : "")).toUpperCase() as (typeof STAGES)[number])).filter((i) => i >= 0);
    return seen.length ? Math.max(...seen) : 0;
  };
  const funnel = STAGES.map((stage, i) => ({ stage, count: apps.filter((a) => reached(a) >= i).length }));

  const lastPaid = [...runs].reverse().find((r) => r.status === "PAID");
  const costByProgramme = v.pay && lastPaid ? (await costAllocation(v, lastPaid.id)).rows.map((r) => ({ label: r.programme, value: Number(r.cost) })) : [];

  const leaverIds = new Set(offs.map((o) => o.employeeId));
  for (const e of staff) if (e.status === "TERMINATED" && e.terminationDate && e.terminationDate >= yearAgo) leaverIds.add(e.id);

  const now = new Date(`${t}T00:00:00Z`);
  const headcountTrend = Array.from({ length: 12 }, (_, i) => {
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + i + 1, 0));
    const iso = end > now ? t : end.toISOString().slice(0, 10);
    return {
      label: end.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" }),
      count: staff.filter((e) => e.status !== "PRE_HIRE" && e.hireDate <= iso && (!e.terminationDate || e.terminationDate > iso)).length,
    };
  });

  return {
    headcountByDept: depts.map((d) => ({ label: d.name, count: active.filter((e) => e.departmentId === d.id).length })),
    byContract: CONTRACTS.map((c) => ({ label: c, count: active.filter((e) => e.contractType === c).length })).filter((x) => x.count || x.label !== "CONSULTANT"),
    payrollByMonth: runs.map((r) => ({ label: monthLabel(r.period), gross: Number(r.gross), net: Number(r.net), employerCost: Number(r.employerCost), status: r.status })),
    costByProgramme,
    leaveByType: LEAVE_TYPES.map((lt) => ({ label: lt.name, days: leave.filter((l) => l.type === lt.code).reduce((s, l) => s + Number(l.days), 0) })).filter((x) => x.days),
    funnel,
    genderNote: "Diversity figures are shown only for groups of 5 or more, to protect privacy.",
    headcountTrend,
    turnover: { leavers: leaverIds.size, rate: pct1(leaverIds.size, active.length) },
    sickDays: leave.filter((l) => l.type === "SICK").reduce((s, l) => s + Number(l.days), 0),
    training: courses.map((c) => {
      const rs = training.filter((x) => x.courseId === c.id && activeIds.has(x.employeeId));
      const done = rs.filter((x) => x.status === "COMPLETED" && (!x.expiresAt || x.expiresAt >= t)).length;
      return { label: c.title, pct: rs.length ? Math.round((done / rs.length) * 100) : 0 };
    }),
    enps,
  };
}

export async function boardSummary(v: Viewer) {
  needStaff(v);
  if (!v.summary) throw new ApiError("You don't have permission to do that.", 403, "FORBIDDEN");
  const t = todayIso();
  const yearAgo = addDays(t, -365);
  const [staff, depts, open, runs, cases] = await Promise.all([
    staffFacts(),
    dbClient.db.select({ id: Departments.id, name: Departments.name }).from(Departments).orderBy(Departments.name),
    dbClient.db.select({ n: sql<number>`count(*)::int` }).from(Jobs).where(eq(Jobs.status, "OPEN")),
    dbClient.db.select().from(PayRuns).where(inArray(PayRuns.status, ["APPROVED", "PAID"])).orderBy(desc(PayRuns.period)).limit(6),
    caseCounts(),
  ]);
  const active = staff.filter((e) => IN_POST.includes(e.status));
  const leavers = staff.filter((e) => e.terminationDate && e.terminationDate >= yearAgo && e.terminationDate <= t).length;
  return {
    asOf: new Date().toISOString(),
    headcount: active.length,
    byDepartment: depts.map((d) => ({ name: d.name, count: active.filter((e) => e.departmentId === d.id).length })).filter((x) => x.count),
    byContract: CONTRACTS.map((type) => ({ type, count: active.filter((e) => e.contractType === type).length })).filter((x) => x.count),
    starters12m: staff.filter((e) => e.status !== "PRE_HIRE" && e.hireDate >= yearAgo && e.hireDate <= t).length,
    leavers12m: leavers,
    turnoverPct: pct1(leavers, active.length),
    openRoles: open[0]?.n ?? 0,
    payroll: runs.reverse().map((r) => ({ period: r.period, label: monthLabel(r.period), headcount: r.headcount, gross: r.gross, employerCost: r.employerCost })),
    cases: { open: cases.open, overdue: cases.overdue, closed12m: cases.closed12m },
    breakGlass90d: cases.breakGlass90d,
  };
}
