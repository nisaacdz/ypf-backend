/**
 * Leave (People release 2), on the Ghana leave pack.
 *
 *  · Days are working days (Monday to Friday, not public holidays).
 *  · You can't take more than you have left, overlap your own leave, or
 *    choose someone to cover who is away then. Sick, maternity and study leave
 *    of 2 days or more need a supporting document.
 *  · Your line manager decides; people without a manager go to the HR
 *    Manager. Never your own. A refusal says why.
 *  · Who's away shows names and dates only, never the reason.
 */
import { and, desc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { activeRoleHolders, recordAuditEvent, type Actor, type RequestContext } from "@/modules/core/public";
import { Departments, Employees, LeaveCarryOver, LeaveRequests } from "../db/schema";
import { HOLIDAYS, LEAVE_TYPES, leaveType, todayIso, workingDays } from "../domain/ghanaLeave";
import { HrRoles } from "../policies";
import { hasRole, needStaff, type Viewer } from "./records";

type Row = typeof LeaveRequests.$inferSelect;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ACTIVE = ["PENDING", "APPROVED"] as const;

export function leaveSetup(v: Viewer) {
  needStaff(v);
  return { types: LEAVE_TYPES, holidays: HOLIDAYS };
}

async function names(ids: (string | null)[]) {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map<string, string>();
  const rows = await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees).where(inArray(Employees.id, want));
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function views(rows: Row[]) {
  const name = await names(rows.flatMap((r) => [r.employeeId, r.reliefId]));
  return rows.map((l) => ({
    id: l.id,
    employeeId: l.employeeId,
    employeeName: name.get(l.employeeId) ?? "",
    type: l.type,
    typeName: leaveType(l.type)?.name ?? l.type,
    start: l.startDate,
    end: l.endDate,
    days: l.days,
    reason: l.reason,
    reliefId: l.reliefId,
    reliefName: l.reliefId ? (name.get(l.reliefId) ?? null) : null,
    status: l.status as "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED",
    approverId: l.approverId,
    decidedBy: l.decidedBy,
    decidedAt: l.decidedAt?.toISOString() ?? null,
    comment: l.comment,
    createdAt: l.createdAt.toISOString(),
    hasDocument: l.hasDocument,
  }));
}

/** Balances for the leave year: entitlement plus days carried in, less taken and booked. */
export async function balancesFor(employeeId: string, year = Number(todayIso().slice(0, 4))) {
  const [rows, carried] = await Promise.all([
    dbClient.db
      .select()
      .from(LeaveRequests)
      .where(and(eq(LeaveRequests.employeeId, employeeId), inArray(LeaveRequests.status, [...ACTIVE]), gte(LeaveRequests.startDate, `${year}-01-01`), lte(LeaveRequests.startDate, `${year}-12-31`))),
    dbClient.db.select().from(LeaveCarryOver).where(and(eq(LeaveCarryOver.employeeId, employeeId), eq(LeaveCarryOver.year, year))),
  ]);
  const t = todayIso();
  return LEAVE_TYPES.map((lt) => {
    const mine = rows.filter((l) => l.type === lt.code);
    const taken = mine.filter((l) => l.status === "APPROVED" && l.endDate < t).reduce((s, l) => s + l.days, 0);
    const booked = mine.filter((l) => (l.status === "APPROVED" && l.endDate >= t) || l.status === "PENDING").reduce((s, l) => s + l.days, 0);
    const entitled = lt.entitlement + (carried.find((c) => c.type === lt.code)?.days ?? 0);
    return { code: lt.code, name: lt.name, entitled, taken, booked, left: entitled - taken - booked };
  });
}

export async function myLeave(v: Viewer) {
  needStaff(v);
  if (!v.employeeId) return { balances: [], requests: [] };
  const rows = await dbClient.db.select().from(LeaveRequests).where(eq(LeaveRequests.employeeId, v.employeeId)).orderBy(desc(LeaveRequests.startDate));
  return { balances: await balancesFor(v.employeeId), requests: await views(rows) };
}

/** "team": your reports and what you approve. "all": HR and the Executive Director. */
export async function leaveRequests(v: Viewer, scope: "team" | "all") {
  needStaff(v);
  if (scope === "all") {
    if (!v.manage && !v.viewAll && !hasRole(v, HrRoles.EXECUTIVE)) throw new ApiError("Only HR sees everyone's leave", 403, "FORBIDDEN");
    return views(await dbClient.db.select().from(LeaveRequests).orderBy(desc(LeaveRequests.startDate)).limit(2000));
  }
  if (!v.employeeId) return [];
  const team = (await dbClient.db.select({ id: Employees.id }).from(Employees).where(eq(Employees.managerId, v.employeeId))).map((e) => e.id);
  const rows = await dbClient.db
    .select()
    .from(LeaveRequests)
    .where(team.length ? or(inArray(LeaveRequests.employeeId, team), eq(LeaveRequests.approverId, v.employeeId)) : eq(LeaveRequests.approverId, v.employeeId))
    .orderBy(desc(LeaveRequests.startDate));
  return views(rows);
}

/** Everyone away (or asking to be) in a date range. Names and dates only, never the reason. */
export async function whoIsAway(v: Viewer, start: string, end: string) {
  needStaff(v);
  if (!DATE.test(start) || !DATE.test(end) || end < start) throw new ApiError("Check the dates", 422);
  const rows = await dbClient.db
    .select({ id: LeaveRequests.id, employeeId: LeaveRequests.employeeId, start: LeaveRequests.startDate, end: LeaveRequests.endDate, status: LeaveRequests.status, name: Employees.name, department: Departments.name })
    .from(LeaveRequests)
    .innerJoin(Employees, eq(Employees.id, LeaveRequests.employeeId))
    .leftJoin(Departments, eq(Departments.id, Employees.departmentId))
    .where(and(inArray(LeaveRequests.status, [...ACTIVE]), lte(LeaveRequests.startDate, end), gte(LeaveRequests.endDate, start)));
  return rows.map((r) => ({ ...r, department: r.department ?? "", status: r.status as "PENDING" | "APPROVED" }));
}

/** The HR Manager's employee record, for people who have no line manager. */
async function hrManagerEmployee(exceptEmployeeId: string) {
  const holders = await activeRoleHolders(HrRoles.MANAGER);
  if (!holders.length) return null;
  const rows = await dbClient.db.select({ id: Employees.id }).from(Employees).where(inArray(Employees.constituentId, holders));
  return rows.find((h) => h.id !== exceptEmployeeId)?.id ?? null;
}

export async function requestLeave(
  v: Viewer,
  input: { type: string; start: string; end: string; reason: string; reliefId: string | null; hasDocument: boolean },
  actor: Actor,
  request?: RequestContext,
) {
  needStaff(v);
  if (!v.employeeId) throw new ApiError("You don't have an employee record", 404);
  const t = leaveType(input.type);
  if (!t) throw new ApiError("Choose the kind of leave", 422);
  if (!DATE.test(input.start) || !DATE.test(input.end) || input.end < input.start) throw new ApiError("Check the dates", 422);
  const days = workingDays(input.start, input.end);
  if (!days) throw new ApiError("Those dates are all weekends or public holidays", 422);
  if (t.needsDocument && days >= 2 && !input.hasDocument) throw new ApiError(`${t.name} of 2 days or more needs a supporting document`, 422);
  const me = v.employeeId;
  return dbClient.db.transaction(async (tx) => {
    // One request at a time per person, so two can't both pass the balance check.
    const [e] = await tx.select().from(Employees).where(eq(Employees.id, me)).for("update");
    const year = Number(input.start.slice(0, 4));
    const bal = (await balancesFor(me, year)).find((b) => b.code === t.code)!;
    if (days > bal.left) throw new ApiError(`You have ${bal.left} day${bal.left === 1 ? "" : "s"} of ${t.name.toLowerCase()} left; this is ${days}.`, 422, "NOT_ENOUGH_LEAVE");
    const overlap = await tx
      .select({ id: LeaveRequests.id })
      .from(LeaveRequests)
      .where(and(eq(LeaveRequests.employeeId, me), inArray(LeaveRequests.status, [...ACTIVE]), lte(LeaveRequests.startDate, input.end), gte(LeaveRequests.endDate, input.start)));
    if (overlap.length) throw new ApiError("You already have leave on some of those days", 409);
    let reliefName: string | null = null;
    if (input.reliefId) {
      if (input.reliefId === me) throw new ApiError("Choose someone else to cover", 422);
      const [r] = await tx.select({ id: Employees.id, name: Employees.name }).from(Employees).where(eq(Employees.id, input.reliefId));
      if (!r) throw new ApiError("Choose who covers from the list", 422);
      const away = await tx
        .select({ id: LeaveRequests.id })
        .from(LeaveRequests)
        .where(and(eq(LeaveRequests.employeeId, r.id), eq(LeaveRequests.status, "APPROVED"), lte(LeaveRequests.startDate, input.end), gte(LeaveRequests.endDate, input.start)));
      if (away.length) throw new ApiError(`${r.name} is also away then. Choose someone else to cover.`, 409);
      reliefName = r.name;
    }
    const approverId = e.managerId ?? (await hrManagerEmployee(me));
    const [row] = await tx
      .insert(LeaveRequests)
      .values({ employeeId: me, type: t.code, startDate: input.start, endDate: input.end, days, reason: input.reason.trim().slice(0, 1000), reliefId: input.reliefId, approverId, hasDocument: input.hasDocument })
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: "leave.requested",
      resource: { type: "hr_leave", id: row.id },
      metadata: { employeeId: me, type: t.code, start: input.start, end: input.end, days, relief: reliefName },
      request,
    });
    return (await views([row]))[0];
  });
}

export async function decideLeave(v: Viewer, id: string, decision: "APPROVE" | "REJECT", comment: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (decision === "REJECT" && comment.trim().length < 3) throw new ApiError("Say why, and suggest other dates if you can", 422);
  return dbClient.db.transaction(async (tx) => {
    const [l] = await tx.select().from(LeaveRequests).where(eq(LeaveRequests.id, id)).for("update");
    if (!l || l.status !== "PENDING") throw new ApiError("This isn't waiting for a decision", 409);
    if (l.employeeId === v.employeeId) throw new ApiError("You can't approve your own leave", 403, "SOD_SELF");
    if (!(v.employeeId && l.approverId === v.employeeId) && !hasRole(v, HrRoles.MANAGER)) throw new ApiError("Their line manager (or the HR Manager) decides", 403, "FORBIDDEN");
    const [row] = await tx
      .update(LeaveRequests)
      .set({ status: decision === "APPROVE" ? "APPROVED" : "REJECTED", decidedBy: v.employeeId ?? v.constituentId, decidedAt: new Date(), comment: comment.trim() || null })
      .where(eq(LeaveRequests.id, id))
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: decision === "APPROVE" ? "leave.approved" : "leave.declined",
      resource: { type: "hr_leave", id },
      metadata: { employeeId: l.employeeId, type: l.type, start: l.startDate, end: l.endDate },
      reason: comment.trim() || undefined,
      request,
    });
    return (await views([row]))[0];
  });
}

/** You cancel your own leave; approved leave that has started goes through HR. */
export async function cancelLeave(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  await dbClient.db.transaction(async (tx) => {
    const [l] = await tx.select().from(LeaveRequests).where(eq(LeaveRequests.id, id)).for("update");
    if (!l) throw new ApiError("Not found", 404);
    if (l.employeeId !== v.employeeId) throw new ApiError("Only you can cancel your leave", 403, "FORBIDDEN");
    if (!ACTIVE.includes(l.status as (typeof ACTIVE)[number])) throw new ApiError("This leave is already closed", 409);
    if (l.status === "APPROVED" && l.startDate <= todayIso()) throw new ApiError("Leave that has started can't be cancelled here; ask HR", 409);
    await tx.update(LeaveRequests).set({ status: "CANCELLED" }).where(eq(LeaveRequests.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "leave.cancelled", resource: { type: "hr_leave", id }, metadata: { employeeId: l.employeeId }, request });
  });
}

/** Approved leave in a range, for timesheets and payroll (unpaid days). */
export async function approvedLeaveBetween(from: string, to: string) {
  return dbClient.db
    .select()
    .from(LeaveRequests)
    .where(and(eq(LeaveRequests.status, "APPROVED"), lte(LeaveRequests.startDate, to), gte(LeaveRequests.endDate, from)));
}

/**
 * Year end: annual leave left over carries into the next year up to the
 * type's limit; the rest expires. Safe to run again (recomputes the rows).
 */
export async function carryOverLeave(year: number, opts: { preview?: boolean } = {}) {
  const staff = await dbClient.db.select({ id: Employees.id }).from(Employees).where(sql`${Employees.status} <> 'TERMINATED'`);
  let carried = 0;
  let expired = 0;
  for (const e of staff) {
    for (const t of LEAVE_TYPES.filter((x) => x.carryOverMax > 0)) {
      const left = Math.max(0, (await balancesFor(e.id, year)).find((b) => b.code === t.code)!.left);
      const c = Math.min(left, t.carryOverMax);
      carried += c;
      expired += left - c;
      if (opts.preview) continue;
      await dbClient.db
        .insert(LeaveCarryOver)
        .values({ employeeId: e.id, year: year + 1, type: t.code, days: c, expired: left - c })
        .onConflictDoUpdate({ target: [LeaveCarryOver.employeeId, LeaveCarryOver.year, LeaveCarryOver.type], set: { days: c, expired: left - c } });
    }
  }
  return { people: staff.length, carried, expired };
}

/** One person's balances and requests: for them, their manager, HR and the Executive Director. */
export async function employeeLeave(v: Viewer, employeeId: string) {
  needStaff(v);
  const [e] = await dbClient.db.select({ id: Employees.id, managerId: Employees.managerId }).from(Employees).where(eq(Employees.id, employeeId));
  if (!e) throw new ApiError("Employee not found", 404);
  const allowed = employeeId === v.employeeId || (!!v.employeeId && e.managerId === v.employeeId) || v.manage || v.viewAll || hasRole(v, HrRoles.EXECUTIVE);
  if (!allowed) return { balances: [], requests: [] };
  const rows = await dbClient.db.select().from(LeaveRequests).where(eq(LeaveRequests.employeeId, employeeId)).orderBy(desc(LeaveRequests.startDate));
  return { balances: await balancesFor(employeeId), requests: await views(rows) };
}
