/**
 * Joiners and leavers (People release 3), plus policies.
 *
 *  · A signed offer becomes a staff record (starting soon) with an onboarding
 *    checklist. Their YPF login is linked by email when they already have one.
 *  · Checklist tasks belong to HR, the manager, the person, IT or Finance;
 *    people tick only their own (HR can tick any).
 *  · Leaving: HR starts the exit, YPF Pulse hears about it (admin accounts,
 *    keys, devices), Finance says what's owed, final pay is worked out from
 *    leave not taken, and on the last day every staff role and session ends.
 *  · Policies: everyone acknowledges the current version of mandatory ones.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import {
  getFieldEncryptor,
  nextDocumentNumber,
  publishEvent,
  recordAuditEvent,
  revokeAllRoles,
  revokeAllSessions,
  type Actor,
  type RequestContext,
  type SessionAuthState,
  type Tx,
} from "@/modules/core/public";
import { financeClearanceFor } from "@/modules/finance/public";
import { JobApplications, Departments, Employees, Jobs, Offboardings, Onboardings, Offers, Policies, PolicyAcks, Positions, Requisitions, type ChecklistTask } from "../db/schema";
import { addDays, todayIso } from "../domain/ghanaLeave";
import { offboardingTasks, onboardingTasks } from "../domain/hiring";
import { cmpMoney, fromPesewas, toPesewas } from "../domain/records";
import { openOffer } from "./hiring";
import { balancesFor } from "./leave";
import { queueFinalPay } from "./payroll";
import { monthLabel } from "../domain/ghanaPay";
import { needManage, needPin, needStaff, namesOf, openPay, sealPay, type Viewer } from "./records";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CTX_FINAL = "hr.offboardings.final_pay";
type FinalPay = { leaveDays: number; leavePay: string; advanceRecovery: string; note: string };

const actorId = (a: Actor) => (a.type === "USER" ? a.constituentId : null);

// ─── Signed offer → staff record ────────────────────────────────────────────

/** Used by HR and when the candidate signs (the "add signed candidates" automation). */
export async function convertOffer(tx: Tx, offerId: string, actor: Actor, request?: RequestContext): Promise<string> {
  const [o] = await tx.select().from(Offers).where(eq(Offers.id, offerId)).for("update");
  if (!o || o.status !== "SIGNED" || o.employeeId) throw new ApiError("Only a signed offer can become an employee, once", 409);
  const [a] = await tx.select().from(JobApplications).where(eq(JobApplications.id, o.applicationId));
  const [j] = await tx.select().from(Jobs).where(eq(Jobs.id, a.jobId));
  const [r] = await tx.select().from(Requisitions).where(eq(Requisitions.id, j.requisitionId));
  const [dept] = await tx.select().from(Departments).where(eq(Departments.id, r.departmentId));
  const [pos] = await tx
    .select({ id: Positions.id })
    .from(Positions)
    .where(and(eq(Positions.departmentId, r.departmentId), eq(Positions.status, "VACANT"), sql`lower(${Positions.title}) = lower(${j.title})`))
    .limit(1);
  const email = a.candidate.email.trim().toLowerCase();
  const [login] = await tx.select({ id: Constituents.id }).from(Constituents).where(sql`lower(${Constituents.email}) = ${email}`).limit(1);
  const [taken] = login ? await tx.select({ id: Employees.id }).from(Employees).where(eq(Employees.constituentId, login.id)) : [];
  const content = await openOffer(o);
  const { number } = await nextDocumentNumber(tx, { docType: "EMP", scope: "GH", width: 4 });
  const intern = o.contractType === "INTERN" || o.contractType === "NSS";
  const [e] = await tx
    .insert(Employees)
    .values({
      employeeNo: number,
      constituentId: login && !taken ? login.id : null,
      name: a.candidate.name,
      title: j.title,
      positionId: pos?.id ?? null,
      departmentId: r.departmentId,
      managerId: dept?.headEmployeeId ?? null,
      status: o.startDate > todayIso() ? "PRE_HIRE" : "ACTIVE",
      contractType: o.contractType,
      hireDate: o.startDate,
      contractEnd: o.contractType === "FIXED" ? addDays(o.startDate, 365) : null,
      probationEnd: o.probationMonths ? addDays(o.startDate, o.probationMonths * 30) : null,
      email,
      phone: a.candidate.phone,
      location: "Accra",
      payGroup: intern ? "INTERN_NSS" : "STAFF",
      payEnc: await sealPay({ basic: content.basic, allowances: content.allowances }),
      createdBy: actorId(actor),
    })
    .returning();
  if (pos) await tx.update(Positions).set({ status: "FILLED", updatedAt: new Date() }).where(eq(Positions.id, pos.id));
  await tx.update(Offers).set({ employeeId: e.id }).where(eq(Offers.id, o.id));
  await tx.update(JobApplications).set({ stage: "HIRED", events: [{ at: new Date().toISOString(), by: "YPF People", text: `Staff record ${number} created` }, ...a.events] }).where(eq(JobApplications.id, a.id));
  await tx.update(Requisitions).set({ status: "FILLED" }).where(eq(Requisitions.id, r.id));
  await tx.update(Jobs).set({ status: "CLOSED" }).where(eq(Jobs.id, j.id));
  await tx.insert(Onboardings).values({ employeeId: e.id, startDate: o.startDate, probationEnd: e.probationEnd, tasks: onboardingTasks(o.startDate, o.probationMonths) });
  await recordAuditEvent(tx, { actor, module: "hr", action: "employee.created_from_offer", resource: { type: "hr_employee", id: e.id }, after: { employeeNo: number, name: e.name, title: e.title, offerId: o.id, linkedLogin: Boolean(e.constituentId) }, request });
  return e.id;
}

export async function convertToEmployee(v: Viewer, offerId: string, actor: Actor, request?: RequestContext) {
  needManage(v);
  return dbClient.db.transaction((tx) => convertOffer(tx, offerId, actor, request));
}

// ─── Checklists ─────────────────────────────────────────────────────────────

async function scopeIds(v: Viewer): Promise<string[] | null> {
  if (v.manage) return null; // everyone
  if (!v.employeeId) return [];
  const reports = await dbClient.db.select({ id: Employees.id }).from(Employees).where(eq(Employees.managerId, v.employeeId));
  return [v.employeeId, ...reports.map((r) => r.id)];
}

async function employeeNames(ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees).where(inArray(Employees.id, [...new Set(ids)]));
  return new Map(rows.map((r) => [r.id, r.name]));
}

export async function onboardings(v: Viewer) {
  needStaff(v);
  const ids = await scopeIds(v);
  if (ids && !ids.length) return { rows: [], names: {} };
  const rows = await dbClient.db.select().from(Onboardings).where(ids ? inArray(Onboardings.employeeId, ids) : undefined).orderBy(desc(Onboardings.startDate));
  const name = await employeeNames(rows.map((r) => r.employeeId));
  const people = await namesOf(rows.flatMap((r) => r.tasks.map((t) => t.doneBy)));
  return {
    rows: rows.map((r) => ({ id: r.id, employeeId: r.employeeId, employeeName: name.get(r.employeeId) ?? "", startDate: r.startDate, probationEnd: r.probationEnd, status: r.status, tasks: r.tasks })),
    names: Object.fromEntries(people),
  };
}

export async function offboardings(v: Viewer) {
  needStaff(v);
  const ids = await scopeIds(v);
  if (ids && !ids.length) return { rows: [], names: {} };
  const rows = await dbClient.db.select().from(Offboardings).where(ids ? inArray(Offboardings.employeeId, ids) : undefined).orderBy(desc(Offboardings.lastDay));
  const name = await employeeNames(rows.map((r) => r.employeeId));
  const people = await namesOf(rows.flatMap((r) => [r.createdBy, ...r.tasks.map((t) => t.doneBy)]));
  const seesPay = v.manage || v.pay;
  return {
    rows: await Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        employeeId: r.employeeId,
        employeeName: name.get(r.employeeId) ?? "",
        type: r.type,
        noticeDate: r.noticeDate,
        lastDay: r.lastDay,
        reason: v.manage ? r.reason : "",
        tasks: r.tasks,
        financeClearance: v.manage ? r.financeClearance : null,
        accessRevoked: r.accessRevoked,
        finalPay: seesPay && r.finalPayEnc ? (JSON.parse(await getFieldEncryptor().decrypt(r.finalPayEnc, CTX_FINAL)) as FinalPay) : null,
        status: r.status,
        createdBy: r.createdBy ?? "",
        pulseNotifiedAt: r.pulseNotifiedAt?.toISOString() ?? null,
      })),
    ),
    names: Object.fromEntries(people),
  };
}

export async function toggleTask(v: Viewer, kind: "on" | "off", planId: string, taskId: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const table = kind === "on" ? Onboardings : Offboardings;
  await dbClient.db.transaction(async (tx) => {
    const [plan] = await tx.select({ id: table.id, employeeId: table.employeeId, tasks: table.tasks }).from(table).where(eq(table.id, planId)).for("update");
    const tasks = plan?.tasks.map((t) => ({ ...t })) ?? [];
    const t = tasks.find((x) => x.id === taskId);
    if (!plan || !t) throw new ApiError("Not found", 404);
    const [emp] = await tx.select({ id: Employees.id, managerId: Employees.managerId }).from(Employees).where(eq(Employees.id, plan.employeeId));
    const mine = (t.owner === "MANAGER" && v.employeeId && emp?.managerId === v.employeeId) || (t.owner === "EMPLOYEE" && v.employeeId && emp?.id === v.employeeId);
    if (!v.manage && !mine) throw new ApiError("This task belongs to someone else", 403, "FORBIDDEN");
    t.done = !t.done;
    t.doneBy = t.done ? v.constituentId : null;
    t.doneAt = t.done ? new Date().toISOString() : null;
    const status = tasks.every((x) => x.done) ? "DONE" : "IN_PROGRESS";
    await tx.update(table).set({ tasks, status }).where(eq(table.id, planId));
    await recordAuditEvent(tx, { actor, module: "hr", action: `${kind === "on" ? "onboarding" : "offboarding"}.task_${t.done ? "done" : "reopened"}`, resource: { type: kind === "on" ? "hr_onboarding" : "hr_offboarding", id: planId }, after: { task: t.title }, request });
  });
}

// ─── Leaving ────────────────────────────────────────────────────────────────

export async function startOffboarding(
  v: Viewer,
  employeeId: string,
  input: { type: "RESIGNATION" | "END_OF_CONTRACT" | "TERMINATION"; noticeDate: string; lastDay: string; reason: string },
  actor: Actor,
  request?: RequestContext,
) {
  needManage(v);
  if (!DATE.test(input.noticeDate) || !DATE.test(input.lastDay)) throw new ApiError("Dates are YYYY-MM-DD", 422);
  if (input.lastDay < input.noticeDate) throw new ApiError("The last day can't be before the notice date", 422);
  if (employeeId === v.employeeId) throw new ApiError("Someone else in HR records your own exit", 403, "SOD_SELF");
  return dbClient.db.transaction(async (tx) => {
    const [e] = await tx.select().from(Employees).where(eq(Employees.id, employeeId)).for("update");
    if (!e || e.status === "TERMINATED") throw new ApiError("Not found", 404);
    const [open] = await tx.select({ id: Offboardings.id }).from(Offboardings).where(and(eq(Offboardings.employeeId, employeeId), eq(Offboardings.status, "IN_PROGRESS")));
    if (open) throw new ApiError("An exit is already in progress", 409);
    const [o] = await tx
      .insert(Offboardings)
      .values({ employeeId, type: input.type, noticeDate: input.noticeDate, lastDay: input.lastDay, reason: input.reason.trim(), tasks: offboardingTasks(input.noticeDate, input.lastDay), createdBy: v.constituentId, pulseNotifiedAt: new Date() })
      .returning();
    await tx.update(Employees).set({ status: "NOTICE", terminationDate: input.lastDay, updatedAt: new Date() }).where(eq(Employees.id, employeeId));
    // YPF Pulse builds the technical checklist (admin accounts, shared keys, devices) from this.
    await publishEvent(tx, { type: "hr.employee.leaving", aggregate: { type: "hr_employee", id: employeeId }, payload: { constituentId: e.constituentId, name: e.name, email: e.email, title: e.title, lastDay: input.lastDay }, actor });
    await recordAuditEvent(tx, { actor, module: "hr", action: "offboarding.started", resource: { type: "hr_employee", id: employeeId }, after: { type: input.type, lastDay: input.lastDay }, reason: input.reason.trim() || undefined, request });
    return { id: o.id };
  });
}

async function loadOffboarding(id: string) {
  const [o] = await dbClient.db.select().from(Offboardings).where(eq(Offboardings.id, id));
  if (!o) throw new ApiError("Not found", 404);
  return o;
}

/** Asks YPF Finance for advances still held and approved claims not yet paid. */
export async function financeClearance(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needManage(v);
  const o = await loadOffboarding(id);
  const [e] = await dbClient.db.select({ constituentId: Employees.constituentId }).from(Employees).where(eq(Employees.id, o.employeeId));
  const f = await financeClearanceFor(e?.constituentId ?? null);
  const clearance = { ...f, checkedAt: new Date().toISOString() };
  const tasks = o.tasks.map((t) => (t.owner === "FINANCE" && !t.done && cmpMoney(f.advancesOutstanding, "0") === 0 ? { ...t, done: true, doneBy: v.constituentId, doneAt: clearance.checkedAt, note: "Cleared by YPF Finance" } : t));
  await dbClient.db.update(Offboardings).set({ financeClearance: clearance, tasks }).where(eq(Offboardings.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "offboarding.finance_checked", resource: { type: "hr_offboarding", id }, after: clearance, request });
  return clearance;
}

/**
 * Annual leave not taken, earned to the last day, paid at basic ÷ 22 a day;
 * advances still held are recovered. Payroll pays it in the leaver's last run
 * (payroll is release 4: until then HR pays it from this figure by hand).
 */
export async function calculateFinalPay(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needManage(v);
  const o = await loadOffboarding(id);
  if (!o.financeClearance) throw new ApiError("Run the Finance clearance first, so advances can be recovered", 409);
  const [e] = await dbClient.db.select({ payEnc: Employees.payEnc }).from(Employees).where(eq(Employees.id, o.employeeId));
  const pay = await openPay(e?.payEnc ?? null);
  if (!pay) throw new ApiError("Their pay isn't on the staff record yet", 409);
  const year = Number(o.lastDay.slice(0, 4));
  const left = Math.max(0, (await balancesFor(o.employeeId, year)).find((b) => b.code === "ANNUAL")?.left ?? 0);
  const month = Number(o.lastDay.slice(5, 7));
  const days = Math.round((left * month) / 12);
  const dailyP = toPesewas(pay.basic) / 22n;
  const finalPay: FinalPay = {
    leaveDays: days,
    leavePay: fromPesewas(dailyP * BigInt(days)),
    advanceRecovery: o.financeClearance.advancesOutstanding,
    note: "",
  };
  await dbClient.db.transaction(async (tx) => {
    const at = await queueFinalPay(tx, { offboardingId: id, employeeId: o.employeeId, lastDay: o.lastDay, leavePay: finalPay.leavePay, leaveDays: days, advanceRecovery: finalPay.advanceRecovery, by: v.constituentId });
    finalPay.note = `Annual leave not taken, earned to the last day (${days} days at GHS ${fromPesewas(dailyP)}). Advances still with them are recovered from final pay. Added as pay items for ${monthLabel(at)} payroll, waiting for approval.`;
    await tx.update(Offboardings).set({ finalPayEnc: await getFieldEncryptor().encrypt(JSON.stringify(finalPay), CTX_FINAL) }).where(eq(Offboardings.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "offboarding.final_pay_calculated", resource: { type: "hr_offboarding", id }, after: { leaveDays: days, period: at }, request });
  });
  return finalPay;
}

/** Ends every staff role and session. HR, or the last-day job at the end of the last day. */
export async function revokeFor(tx: Tx, o: typeof Offboardings.$inferSelect, actor: Actor, request?: RequestContext) {
  const [e] = await tx.select().from(Employees).where(eq(Employees.id, o.employeeId)).for("update");
  if (!e) throw new ApiError("Not found", 404);
  let roles = 0;
  let sessions = 0;
  if (e.constituentId) {
    roles = await revokeAllRoles(tx, e.constituentId, `Left YPF on ${o.lastDay}`, actor);
    sessions = await revokeAllSessions(tx, e.constituentId, "Left YPF", actor, { request });
  }
  const at = new Date().toISOString();
  const by = actorId(actor);
  const tasks: ChecklistTask[] = o.tasks.map((t) => (t.owner === "IT" ? { ...t, done: true, doneBy: by, doneAt: at, note: "Staff roles removed in every YPF app; sessions ended." } : t));
  await tx.update(Offboardings).set({ accessRevoked: true, tasks, status: tasks.every((t) => t.done) ? "DONE" : "IN_PROGRESS" }).where(eq(Offboardings.id, o.id));
  await tx.update(Employees).set({ status: "TERMINATED", updatedAt: new Date() }).where(eq(Employees.id, e.id));
  if (e.positionId) await tx.update(Positions).set({ status: "VACANT", updatedAt: new Date() }).where(eq(Positions.id, e.positionId));
  await recordAuditEvent(tx, { actor, module: "hr", action: "employee.access_revoked", resource: { type: "hr_employee", id: e.id }, after: { roles, sessions }, request });
  return { roles, sessions };
}

export async function revokeAccess(v: Viewer, id: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needManage(v);
  const o = await loadOffboarding(id);
  if (o.accessRevoked) throw new ApiError("Access has already been removed", 409);
  if (o.lastDay > todayIso()) throw new ApiError(`Access is removed on the last day (${o.lastDay}). It happens automatically at the end of that day.`, 409);
  needPin(auth, "Enter your approval PIN to remove their access.");
  return dbClient.db.transaction((tx) => revokeFor(tx, o, actor, request));
}

/** Leavers whose last day has passed and who still have access (run nightly). */
export async function revokeDueLeavers(actor: Actor) {
  const due = await dbClient.db.select().from(Offboardings).where(and(eq(Offboardings.accessRevoked, false), sql`${Offboardings.lastDay} < ${todayIso()}`));
  for (const o of due) await dbClient.db.transaction((tx) => revokeFor(tx, o, actor));
  return due.length;
}

// ─── Policies ───────────────────────────────────────────────────────────────

const LIVE = ["ACTIVE", "NOTICE", "ON_LEAVE"];

export async function policies(v: Viewer) {
  needStaff(v);
  const [rows, staff] = await Promise.all([
    dbClient.db.select().from(Policies).orderBy(asc(Policies.title)),
    dbClient.db.select({ id: Employees.id }).from(Employees).where(inArray(Employees.status, LIVE)),
  ]);
  const acks = rows.length ? await dbClient.db.select().from(PolicyAcks).where(inArray(PolicyAcks.policyId, rows.map((p) => p.id))) : [];
  const live = new Set(staff.map((s) => s.id));
  return rows.map((p) => {
    const current = acks.filter((a) => a.policyId === p.id && a.version === p.version);
    return {
      id: p.id,
      title: p.title,
      version: p.version,
      summary: p.summary,
      body: p.body,
      mandatory: p.mandatory,
      publishedAt: p.publishedAt,
      acknowledgedAt: current.find((a) => a.employeeId === v.employeeId)?.at.toISOString() ?? null,
      acknowledged: v.manage || v.viewAll ? current.filter((a) => live.has(a.employeeId)).length : 0,
      required: (v.manage || v.viewAll) && p.mandatory ? live.size : 0,
    };
  });
}

export async function acknowledge(v: Viewer, policyId: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!v.employeeId) throw new ApiError("You don't have an employee record", 404);
  const [p] = await dbClient.db.select().from(Policies).where(eq(Policies.id, policyId));
  if (!p) throw new ApiError("Policy not found", 404);
  const added = await dbClient.db.insert(PolicyAcks).values({ policyId, version: p.version, employeeId: v.employeeId }).onConflictDoNothing().returning();
  if (added.length) await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "policy.acknowledged", resource: { type: "hr_policy", id: policyId }, after: { title: p.title, version: p.version }, request });
}

export async function policyGaps(v: Viewer) {
  if (!v.viewAll) needManage(v); // the UMS super admin views, read-only
  const [rows, staff] = await Promise.all([
    dbClient.db.select().from(Policies).where(eq(Policies.mandatory, true)),
    dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees).where(inArray(Employees.status, LIVE)).orderBy(asc(Employees.name)),
  ]);
  const acks = rows.length ? await dbClient.db.select().from(PolicyAcks).where(inArray(PolicyAcks.policyId, rows.map((p) => p.id))) : [];
  const has = new Set(acks.map((a) => `${a.policyId}|${a.version}|${a.employeeId}`));
  return staff
    .map((e) => ({ employee: e.name, missing: rows.filter((p) => !has.has(`${p.id}|${p.version}|${e.id}`)).map((p) => p.title) }))
    .filter((x) => x.missing.length);
}

/** HR publishes a policy or a new version (a new version asks everyone to acknowledge again). */
export async function savePolicy(
  v: Viewer,
  input: { id?: string; title: string; version: string; summary: string; body: string; mandatory: boolean },
  actor: Actor,
  request?: RequestContext,
) {
  needManage(v);
  if (input.title.trim().length < 3 || input.summary.trim().length < 10 || input.body.trim().length < 20) throw new ApiError("Give the policy a title, a summary and the full text", 422);
  if (!/^\d+(\.\d+)*$/.test(input.version.trim())) throw new ApiError("Versions look like 1.0 or 2.1", 422);
  const values = { title: input.title.trim(), version: input.version.trim(), summary: input.summary.trim(), body: input.body.trim(), mandatory: input.mandatory, publishedAt: todayIso(), updatedBy: v.constituentId, updatedAt: new Date() };
  return dbClient.db.transaction(async (tx) => {
    let id = input.id;
    if (id) {
      const [before] = await tx.select().from(Policies).where(eq(Policies.id, id)).for("update");
      if (!before) throw new ApiError("Policy not found", 404);
      if (before.version === values.version && (before.body !== values.body || before.mandatory !== values.mandatory)) throw new ApiError("Changing the text needs a new version number, so staff acknowledge it again", 422);
      await tx.update(Policies).set(before.version === values.version ? { ...values, publishedAt: before.publishedAt } : values).where(eq(Policies.id, id));
    } else {
      [{ id }] = await tx.insert(Policies).values(values).returning({ id: Policies.id });
    }
    await recordAuditEvent(tx, { actor, module: "hr", action: "policy.published", resource: { type: "hr_policy", id: id! }, after: { title: values.title, version: values.version, mandatory: values.mandatory }, request });
    return { id: id! };
  });
}
