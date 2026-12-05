/**
 * Timesheets and attendance (People release 2).
 *
 * Timesheets fill themselves from clock-ins in any YPF app: time in to time
 * out, less an hour's lunch when the day is over 5 hours, to the half hour.
 * Leave days and public holidays are 0; a missing clock-out counts 8 hours
 * until HR checks it. Hours are split across programmes by HR's standing
 * split for the person (or their position's funding). A week is DRAFT while
 * it runs and SUBMITTED once it ends; HR adjusts days with a reason and
 * approves (never their own). Approved weeks never change.
 *
 * Staff see only their own hours; HR sees everyone's. Flagged clock-ins are
 * looked at by the person's manager or HR.
 */
import { and, desc, eq, gte, inArray, isNotNull, lte, ne } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type RequestContext } from "@/modules/core/public";
import { Projects } from "@/db/schema/activities";
import { ClockEntries, Departments, Employees, Positions, Timesheets, type TimesheetLine } from "../db/schema";
import { addDays, holidayOn, leaveType, mondayOf, niceDay, todayIso } from "../domain/ghanaLeave";
import { approvedLeaveBetween } from "./leave";
import { needStaff, projectNames, type Viewer } from "./records";
import { listColumnsForReview, toEntryDto } from "./clock";

const WEEKS = 5;
type Split = { projectId: string | null; pct: number }[];
type TsRow = typeof Timesheets.$inferSelect;
type Emp = Pick<typeof Employees.$inferSelect, "id" | "name" | "constituentId" | "hireDate" | "status" | "positionId" | "programmeSplit" | "managerId">;
const APP_NAME: Record<string, string> = { UMS: "UMS", FINANCE: "Finance", PEOPLE: "People", STUDIO: "Studio", PULSE: "Pulse" };

function linesFor(split: Split, perDay: number[], name: (id: string | null) => string): TimesheetLine[] {
  const parts = split.map((x) => ({ projectId: x.projectId, pct: x.pct / 100 }));
  return parts.map((x, i) => ({
    projectId: x.projectId,
    projectName: name(x.projectId),
    hours: perDay.map((h) => {
      if (i < parts.length - 1) return Math.round(h * x.pct * 2) / 2;
      const others = parts.slice(0, -1).reduce((a, y) => a + Math.round(h * y.pct * 2) / 2, 0);
      return Math.max(0, h - others);
    }),
  }));
}

/** Builds or refreshes every unapproved timesheet for the last five weeks. */
export async function syncTimesheets(onlyEmployeeId?: string) {
  const thisWeek = mondayOf(todayIso());
  const from = addDays(thisWeek, -7 * (WEEKS - 1));
  const to = addDays(thisWeek, 6);
  const [staff, positions, clock, leave, existing, name] = await Promise.all([
    dbClient.db
      .select({ id: Employees.id, name: Employees.name, constituentId: Employees.constituentId, hireDate: Employees.hireDate, status: Employees.status, positionId: Employees.positionId, programmeSplit: Employees.programmeSplit, managerId: Employees.managerId })
      .from(Employees)
      .where(and(isNotNull(Employees.constituentId), ne(Employees.status, "TERMINATED"), onlyEmployeeId ? eq(Employees.id, onlyEmployeeId) : undefined)),
    dbClient.db.select({ id: Positions.id, funding: Positions.funding }).from(Positions),
    dbClient.db
      .select({ constituentId: ClockEntries.constituentId, workDate: ClockEntries.workDate, in: ClockEntries.clockInAt, out: ClockEntries.clockOutAt, app: ClockEntries.app })
      .from(ClockEntries)
      .where(and(gte(ClockEntries.workDate, from), lte(ClockEntries.workDate, to))),
    approvedLeaveBetween(from, to),
    dbClient.db.select().from(Timesheets).where(and(gte(Timesheets.weekStart, from), onlyEmployeeId ? eq(Timesheets.employeeId, onlyEmployeeId) : undefined)),
    projectNames(),
  ]);
  const funding = new Map(positions.map((p) => [p.id, p.funding]));
  const t = todayIso();
  for (const e of staff as Emp[]) {
    const split: Split = e.programmeSplit?.length ? e.programmeSplit : (e.positionId && funding.get(e.positionId)) || [{ projectId: null, pct: 100 }];
    for (let w = 0; w < WEEKS; w++) {
      const weekStart = addDays(thisWeek, -7 * w);
      if (e.hireDate > addDays(weekStart, 6)) continue;
      const row = existing.find((x) => x.employeeId === e.id && x.weekStart === weekStart);
      if (row?.status === "APPROVED") continue;
      const notes: string[] = [];
      const apps = new Set<string>();
      const perDay = [0, 1, 2, 3, 4, 5, 6].map((i) => {
        const day = addDays(weekStart, i);
        const hol = holidayOn(day);
        if (hol) {
          notes.push(`${niceDay(day)}: public holiday`);
          return 0;
        }
        const lv = leave.find((l) => l.employeeId === e.id && l.startDate <= day && l.endDate >= day);
        if (lv) {
          notes.push(`${niceDay(day)}: ${(leaveType(lv.type)?.name ?? "leave").toLowerCase()}`);
          return 0;
        }
        const c = clock.find((x) => x.constituentId === e.constituentId && x.workDate === day);
        if (!c) return 0;
        apps.add(APP_NAME[c.app] ?? c.app);
        if (!c.out && day === t) {
          notes.push(`${niceDay(day)}: still clocked in`);
          return 0;
        }
        if (!c.out) {
          notes.push(`${niceDay(day)}: no clock-out, 8 hours assumed until HR checks`);
          return 8;
        }
        const h = (c.out.getTime() - c.in.getTime()) / 3_600_000;
        return Math.max(0, Math.round((h > 5 ? h - 1 : h) * 2) / 2);
      });
      for (const a of row?.adjustments ?? []) {
        perDay[a.day] = a.hours;
        notes.push(`${niceDay(addDays(weekStart, a.day))}: set to ${a.hours} h by HR (${a.reason})`);
      }
      const total = perDay.reduce((a, b) => a + b, 0);
      if (!row && total === 0 && !notes.length) continue;
      const ended = addDays(weekStart, 6) < t;
      // A week HR sent back stays RETURNED until it changes; otherwise it follows the calendar.
      const status = row?.status === "RETURNED" ? "RETURNED" : ended ? "SUBMITTED" : "DRAFT";
      const values = { lines: linesFor(split, perDay, name).filter((l) => l.hours.some((h) => h > 0)), total: total.toFixed(1), notes, apps: [...apps], status, updatedAt: new Date() };
      if (row) await dbClient.db.update(Timesheets).set(values).where(and(eq(Timesheets.id, row.id), ne(Timesheets.status, "APPROVED")));
      else await dbClient.db.insert(Timesheets).values({ employeeId: e.id, weekStart, ...values }).onConflictDoNothing();
    }
  }
}

async function tsViews(rows: TsRow[]) {
  const staff = new Map((await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees)).map((e) => [e.id, e.name]));
  return rows.map((r) => ({
    id: r.id,
    employeeId: r.employeeId,
    employeeName: staff.get(r.employeeId) ?? "",
    weekStart: r.weekStart,
    lines: r.lines,
    total: Number(r.total),
    status: r.status as "DRAFT" | "SUBMITTED" | "APPROVED" | "RETURNED",
    approvedBy: r.approvedBy,
    comment: r.comment,
    auto: true,
    notes: r.notes,
    adjustments: r.adjustments,
    apps: r.apps,
  }));
}

export async function myTimesheets(v: Viewer) {
  needStaff(v);
  if (!v.employeeId) return [];
  await syncTimesheets(v.employeeId);
  return tsViews(await dbClient.db.select().from(Timesheets).where(eq(Timesheets.employeeId, v.employeeId)).orderBy(desc(Timesheets.weekStart)));
}

/** Everyone's timesheets. HR only: nobody else sees other people's hours. */
export async function teamTimesheets(v: Viewer) {
  if (!v.timesheets && !v.viewAll) throw new ApiError("Only HR sees everyone's timesheets", 403, "FORBIDDEN");
  await syncTimesheets();
  const rows = await tsViews(await dbClient.db.select().from(Timesheets).orderBy(desc(Timesheets.weekStart)).limit(3000));
  return rows.sort((a, b) => b.weekStart.localeCompare(a.weekStart) || a.employeeName.localeCompare(b.employeeName));
}

async function loadForHr(v: Viewer, id: string) {
  if (!v.timesheets) throw new ApiError("Only HR adjusts and approves timesheets", 403, "FORBIDDEN");
  const [t] = await dbClient.db.select().from(Timesheets).where(eq(Timesheets.id, id));
  if (!t) throw new ApiError("Not found", 404);
  if (t.employeeId === v.employeeId) throw new ApiError("Another HR person handles your own timesheet", 403, "SOD_SELF");
  return t;
}

/** HR sets a day's hours by hand (e.g. a forgotten clock-out), with the reason. */
export async function adjustTimesheetDay(v: Viewer, id: string, day: number, hours: number, reason: string, actor: Actor, request?: RequestContext) {
  const t = await loadForHr(v, id);
  if (t.status === "APPROVED") throw new ApiError("This week is approved; it can't change now", 409);
  if (!(Number.isInteger(day) && day >= 0 && day <= 6) || !(hours >= 0 && hours <= 16)) throw new ApiError("Hours are 0 to 16 a day", 422);
  if (reason.trim().length < 5) throw new ApiError("Say why (e.g. forgot to clock out, confirmed with their manager)", 422);
  const adj = { day, hours: Math.round(hours * 2) / 2, reason: reason.trim(), by: v.constituentId, at: new Date().toISOString() };
  await dbClient.db.transaction(async (tx) => {
    await tx.update(Timesheets).set({ adjustments: [...t.adjustments.filter((a) => a.day !== day), adj], status: t.status === "RETURNED" ? "SUBMITTED" : t.status }).where(eq(Timesheets.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "timesheet.adjusted", resource: { type: "hr_timesheet", id }, metadata: { employeeId: t.employeeId, date: addDays(t.weekStart, day), hours: adj.hours }, reason: adj.reason, request });
  });
  await syncTimesheets(t.employeeId);
}

export async function decideTimesheet(v: Viewer, id: string, decision: "APPROVE" | "RETURN", comment: string, actor: Actor, request?: RequestContext) {
  const t0 = await loadForHr(v, id);
  if (decision === "RETURN" && comment.trim().length < 3) throw new ApiError("Say what to fix", 422);
  await syncTimesheets(t0.employeeId);
  await dbClient.db.transaction(async (tx) => {
    const [t] = await tx.select().from(Timesheets).where(eq(Timesheets.id, id)).for("update");
    if (!t || t.status !== "SUBMITTED") throw new ApiError("This isn't waiting for a decision", 409);
    await tx
      .update(Timesheets)
      .set({ status: decision === "APPROVE" ? "APPROVED" : "RETURNED", approvedBy: decision === "APPROVE" ? v.constituentId : null, approvedAt: decision === "APPROVE" ? new Date() : null, comment: comment.trim() || null })
      .where(eq(Timesheets.id, id));
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: decision === "APPROVE" ? "timesheet.approved" : "timesheet.returned",
      resource: { type: "hr_timesheet", id },
      metadata: { employeeId: t.employeeId, weekStart: t.weekStart, total: t.total },
      reason: comment.trim() || undefined,
      request,
    });
  });
}

/** Your week as it will fill from your clock-ins, with notes on anything to check. */
export async function suggestTimesheet(v: Viewer, weekStart: string) {
  needStaff(v);
  if (!v.employeeId) throw new ApiError("You don't have an employee record", 404);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) throw new ApiError("Week start is YYYY-MM-DD", 422);
  await syncTimesheets(v.employeeId);
  const [t] = await dbClient.db.select().from(Timesheets).where(and(eq(Timesheets.employeeId, v.employeeId), eq(Timesheets.weekStart, mondayOf(weekStart))));
  return { lines: (t?.lines ?? []).map((l) => ({ projectId: l.projectId, hours: l.hours })), notes: t?.notes ?? [] };
}

export async function programmes(v: Viewer) {
  needStaff(v);
  const name = await projectNames();
  const rows = await dbClient.db.select({ id: Projects.id }).from(Projects);
  return [{ id: null as string | null, name: name(null) }, ...rows.map((r) => ({ id: r.id as string | null, name: name(r.id) }))];
}

/** Each person's split and where it comes from, for HR. */
export async function programmeSplits(v: Viewer) {
  if (!v.manage && !v.viewAll) throw new ApiError("Only HR sees programme splits", 403, "FORBIDDEN");
  const [staff, positions, depts, name] = await Promise.all([
    dbClient.db.select().from(Employees).where(and(isNotNull(Employees.constituentId), ne(Employees.status, "TERMINATED"))),
    dbClient.db.select({ id: Positions.id, funding: Positions.funding }).from(Positions),
    dbClient.db.select({ id: Departments.id, name: Departments.name }).from(Departments),
    projectNames(),
  ]);
  const funding = new Map(positions.map((p) => [p.id, p.funding]));
  const dept = new Map(depts.map((d) => [d.id, d.name]));
  return staff
    .map((e) => {
      const split: Split = e.programmeSplit?.length ? e.programmeSplit : (e.positionId && funding.get(e.positionId)) || [{ projectId: null, pct: 100 }];
      return { employeeId: e.id, name: e.name, title: e.title, department: dept.get(e.departmentId) ?? "", fromHr: !!e.programmeSplit?.length, split: split.map((x) => ({ projectId: x.projectId, name: name(x.projectId), pct: x.pct })) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Approved hours by programme, for charging salaries to grants. */
export async function hoursByProgramme(v: Viewer) {
  needStaff(v);
  const rows = await dbClient.db.select({ employeeId: Timesheets.employeeId, lines: Timesheets.lines }).from(Timesheets).where(eq(Timesheets.status, "APPROVED"));
  const m = new Map<string, { hours: number; people: Set<string> }>();
  for (const t of rows)
    for (const l of t.lines) {
      const g = m.get(l.projectName) ?? { hours: 0, people: new Set<string>() };
      g.hours += l.hours.reduce((a, b) => a + b, 0);
      g.people.add(t.employeeId);
      m.set(l.projectName, g);
    }
  return [...m.entries()].map(([programme, g]) => ({ programme, hours: g.hours, people: g.people.size }));
}

/** Waiting HR timesheet approvals, grouped by week (for the inbox). */
export async function timesheetsToApprove(v: Viewer) {
  if (!v.timesheets) return [];
  await syncTimesheets();
  const rows = await dbClient.db.select({ weekStart: Timesheets.weekStart, employeeId: Timesheets.employeeId }).from(Timesheets).where(eq(Timesheets.status, "SUBMITTED"));
  return rows.filter((r) => r.employeeId !== v.employeeId);
}

// ─── Attendance ─────────────────────────────────────────────────────────────

/** Clock-ins for HR (everyone) or a manager (their team), last 60 days, with names. */
export async function attendance(v: Viewer) {
  needStaff(v);
  const staff = await dbClient.db.select({ id: Employees.id, name: Employees.name, constituentId: Employees.constituentId, managerId: Employees.managerId }).from(Employees);
  const hr = v.manage || v.attendance;
  const visible = staff.filter((e) => e.constituentId && (hr || (!!v.employeeId && e.managerId === v.employeeId)));
  if (!visible.length) return [];
  const byLogin = new Map(visible.map((e) => [e.constituentId!, e]));
  const rows = await dbClient.db
    .select(listColumnsForReview)
    .from(ClockEntries)
    .where(and(gte(ClockEntries.workDate, addDays(todayIso(), -60)), inArray(ClockEntries.constituentId, [...byLogin.keys()])))
    .orderBy(desc(ClockEntries.workDate));
  return rows
    .map((r) => {
      const e = byLogin.get(r.constituentId)!;
      const { userId: _u, ...dto } = toEntryDto({ ...r, photoIn: null, photoInType: null, photoOut: null, photoOutType: null } as Parameters<typeof toEntryDto>[0], false);
      void _u;
      return { ...dto, app: APP_NAME[dto.app] ?? dto.app, employeeId: e.id, employeeName: e.name };
    })
    .sort((a, b) => b.date.localeCompare(a.date) || a.employeeName.localeCompare(b.employeeName));
}

/** The manager or HR looks at a flagged clock-in: accept it, or ask the person about it. */
export async function reviewClock(v: Viewer, id: string, accept: boolean, note: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!accept && note.trim().length < 5) throw new ApiError("Say what you'd like them to explain", 422);
  await dbClient.db.transaction(async (tx) => {
    const [c] = await tx.select({ id: ClockEntries.id, constituentId: ClockEntries.constituentId, workDate: ClockEntries.workDate }).from(ClockEntries).where(eq(ClockEntries.id, id)).for("update");
    if (!c) throw new ApiError("Not found", 404);
    if (c.constituentId === v.constituentId) throw new ApiError("Someone else reviews your clock-ins", 403, "SOD_SELF");
    const [e] = await tx.select({ id: Employees.id, managerId: Employees.managerId }).from(Employees).where(eq(Employees.constituentId, c.constituentId));
    if (!(v.manage || v.attendance) && !(v.employeeId && e?.managerId === v.employeeId)) throw new ApiError("Their manager or HR reviews this", 403, "FORBIDDEN");
    await tx.update(ClockEntries).set({ review: { status: accept ? "ACCEPTED" : "QUERIED", by: v.constituentId, note: note.trim(), at: new Date().toISOString() } }).where(eq(ClockEntries.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: accept ? "attendance.accepted" : "attendance.queried", resource: { type: "hr_clock_entry", id }, metadata: { employeeId: e?.id ?? null, date: c.workDate }, reason: note.trim() || undefined, request });
  });
}
