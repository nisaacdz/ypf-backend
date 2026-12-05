/**
 * Probation, contracts and the compliance calendar.
 *
 * Probation: anyone with a probation end date has a probation review, with
 * check-ins at 30, 60 and 90 days (their manager or HR records them). The HR
 * Manager then confirms (a confirmation letter is issued), extends (a new end
 * date) or ends it (with the approval PIN).
 *
 * Contracts and the compliance calendar are worked out from records and
 * dates; marking a calendar item done is remembered.
 */
import { and, eq, isNull, ne } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type RequestContext, type SessionAuthState } from "@/modules/core/public";
import { ComplianceDone, Departments, EmployeeDocuments, Employees, JobChanges, Probations, type ProbationCheckin } from "../db/schema";
import { issueSystemLetter } from "./letters";
import { needPin, needStaff, type Viewer } from "./records";

const DAY = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const daysTo = (iso: string) => Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${today()}T00:00:00Z`)) / DAY);

function checkinsFor(start: string, end: string): ProbationCheckin[] {
  return ([30, 60, 90] as const).map((day) => {
    const due = addDays(start, day);
    return { day, due: due < end ? due : end, done: false, rating: null, notes: null, by: null, at: null };
  });
}

/** Makes sure everyone with a probation end date has an open review. */
export async function syncProbations() {
  const [people, open] = await Promise.all([
    dbClient.db
      .select({ id: Employees.id, hireDate: Employees.hireDate, probationEnd: Employees.probationEnd })
      .from(Employees)
      .where(ne(Employees.status, "TERMINATED")),
    dbClient.db.select({ employeeId: Probations.employeeId }).from(Probations).where(isNull(Probations.outcome)),
  ]);
  const has = new Set(open.map((p) => p.employeeId));
  const missing = people.filter((e) => e.probationEnd && !has.has(e.id));
  if (missing.length) {
    await dbClient.db
      .insert(Probations)
      .values(missing.map((e) => ({ employeeId: e.id, startDate: e.hireDate, endDate: e.probationEnd!, checkins: checkinsFor(e.hireDate, e.probationEnd!) })))
      .onConflictDoNothing();
  }
}

export async function listProbations(v: Viewer) {
  needStaff(v);
  await syncProbations();
  const [rows, staff] = await Promise.all([
    dbClient.db.select().from(Probations),
    dbClient.db.select({ id: Employees.id, name: Employees.name, managerId: Employees.managerId }).from(Employees),
  ]);
  const emp = new Map(staff.map((e) => [e.id, e]));
  return rows
    .map((p) => ({ p, e: emp.get(p.employeeId) }))
    .filter(({ p, e }) => v.manage || v.read || p.employeeId === v.employeeId || (!!v.employeeId && e?.managerId === v.employeeId))
    .map(({ p, e }) => ({
      id: p.id,
      employeeId: p.employeeId,
      employeeName: e?.name ?? "",
      managerId: e?.managerId ?? null,
      startDate: p.startDate,
      endDate: p.endDate,
      checkins: p.checkins,
      outcome: p.outcome as "CONFIRMED" | "ENDED" | null,
      outcomeNote: p.outcomeNote,
      decidedBy: p.decidedBy,
      decidedAt: p.decidedAt?.toISOString() ?? null,
      extendedTo: p.extendedTo,
    }))
    .sort((a, b) => a.endDate.localeCompare(b.endDate));
}

/** Their manager or HR records a check-in (never their own). */
export async function saveCheckin(v: Viewer, id: string, day: 30 | 60 | 90, rating: number, notes: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || notes.trim().length < 10) throw new ApiError("Rate 1 to 5 and write what you've seen (a sentence or two)", 422);
  await dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(Probations).where(eq(Probations.id, id)).for("update");
    if (!p || p.outcome) throw new ApiError("This probation isn't open", 409);
    const [e] = await tx.select({ managerId: Employees.managerId }).from(Employees).where(eq(Employees.id, p.employeeId));
    if (p.employeeId === v.employeeId) throw new ApiError("Your manager or HR records your check-ins", 403, "SOD_SELF");
    if (!(v.manage || (v.employeeId && e?.managerId === v.employeeId))) throw new ApiError("Their manager or HR records check-ins", 403, "FORBIDDEN");
    const checkins = p.checkins.map((c) => (c.day === day ? { ...c, done: true, rating, notes: notes.trim(), by: v.constituentId, at: new Date().toISOString() } : c));
    if (!checkins.some((c) => c.day === day)) throw new ApiError("Check-ins are at 30, 60 and 90 days", 422);
    await tx.update(Probations).set({ checkins }).where(eq(Probations.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "probation.checkin", resource: { type: "hr_probation", id }, metadata: { employeeId: p.employeeId, day, rating }, request });
  });
}

/** The HR Manager confirms, extends or ends a probation. Ending it needs the PIN. */
export async function decideProbation(
  v: Viewer,
  id: string,
  outcome: "CONFIRMED" | "EXTENDED" | "ENDED",
  note: string,
  extendTo: string | undefined,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
) {
  if (!v.approveJobChange) throw new ApiError("Only the HR Manager decides probations", 403, "FORBIDDEN");
  if (note.trim().length < 10) throw new ApiError("Record the reason (it goes in their letter and file)", 422);
  return dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(Probations).where(eq(Probations.id, id)).for("update");
    if (!p || p.outcome) throw new ApiError("This isn't waiting for a decision", 409);
    if (p.employeeId === v.employeeId) throw new ApiError("Someone else decides your own probation", 403, "SOD_SELF");
    if (outcome === "EXTENDED" && (!extendTo || !/^\d{4}-\d{2}-\d{2}$/.test(extendTo) || extendTo <= p.endDate)) throw new ApiError("Choose a new end date after the current one", 422);
    if (outcome === "ENDED") needPin(auth, "Enter your approval PIN to end a probation.");
    const [e] = await tx.select().from(Employees).where(eq(Employees.id, p.employeeId));
    const now = new Date();
    let letter: string | null = null;
    if (outcome === "EXTENDED") {
      await tx.update(Probations).set({ endDate: extendTo!, extendedTo: extendTo!, outcomeNote: note.trim() }).where(eq(Probations.id, id));
      await tx.update(Employees).set({ probationEnd: extendTo!, updatedAt: now }).where(eq(Employees.id, e.id));
    } else {
      await tx.update(Probations).set({ outcome, outcomeNote: note.trim(), decidedBy: v.constituentId, decidedAt: now }).where(eq(Probations.id, id));
      await tx.update(Employees).set({ probationEnd: null, updatedAt: now }).where(eq(Employees.id, e.id));
      if (outcome === "CONFIRMED") letter = (await issueSystemLetter(tx, e, "PROBATION", "Confirmation of appointment", v.constituentId)).number;
    }
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: `probation.${outcome.toLowerCase()}`,
      resource: { type: "hr_probation", id },
      metadata: { employeeId: e.id, extendTo: extendTo ?? null, letter },
      reason: note.trim(),
      request,
    });
    return { id, outcome, letter };
  });
}

// ─── Contracts ──────────────────────────────────────────────────────────────

export async function listContracts(v: Viewer) {
  if (!(v.manage || v.read || v.pay)) throw new ApiError("Contracts are for HR", 403, "FORBIDDEN");
  const [staff, depts, renewals] = await Promise.all([
    dbClient.db.select().from(Employees).where(ne(Employees.status, "TERMINATED")),
    dbClient.db.select({ id: Departments.id, name: Departments.name }).from(Departments),
    dbClient.db.select({ employeeId: JobChanges.employeeId }).from(JobChanges).where(and(eq(JobChanges.type, "CONTRACT_RENEWAL"), eq(JobChanges.status, "PENDING"))),
  ]);
  const dept = new Map(depts.map((d) => [d.id, d.name]));
  const renewing = new Set(renewals.map((r) => r.employeeId));
  return staff.map((e) => ({
    employeeId: e.id,
    name: e.name,
    title: e.title,
    department: dept.get(e.departmentId) ?? "",
    type: e.contractType as "PERMANENT" | "FIXED" | "INTERN" | "NSS" | "CONSULTANT",
    start: e.hireDate,
    end: e.contractEnd,
    probationEnd: e.probationEnd,
    daysLeft: e.contractEnd ? daysTo(e.contractEnd) : null,
    status: e.status as "PRE_HIRE" | "ACTIVE" | "ON_LEAVE" | "NOTICE",
    renewal: renewing.has(e.id) ? ("PENDING" as const) : null,
    // Exits arrive with offboarding (release 3).
    leaving: e.status === "NOTICE",
  }));
}

// ─── Compliance calendar ────────────────────────────────────────────────────

type Item = {
  id: string;
  date: string;
  kind: "CONTRACT_END" | "PROBATION_END" | "DOCUMENT_EXPIRY" | "PAYE_DUE" | "SSNIT_DUE" | "POLICY_REVIEW" | "NSS_END" | "LEAVE_YEAR_END" | "ANNUAL_RETURN";
  title: string;
  detail: string;
  href: string;
  owner: string;
  severity: "INFO" | "WARN" | "HIGH";
  done: boolean;
};
const severity = (iso: string): Item["severity"] => (daysTo(iso) <= 14 ? "HIGH" : daysTo(iso) <= 45 ? "WARN" : "INFO");

export async function complianceCalendar(v: Viewer) {
  if (!(v.manage || v.pay)) throw new ApiError("The compliance calendar is for HR and payroll", 403, "FORBIDDEN");
  const [staff, docs, done] = await Promise.all([
    dbClient.db.select().from(Employees).where(ne(Employees.status, "TERMINATED")),
    dbClient.db.select().from(EmployeeDocuments),
    dbClient.db.select({ id: ComplianceDone.itemId }).from(ComplianceDone),
  ]);
  const name = new Map(staff.map((e) => [e.id, e.name]));
  const items: Omit<Item, "done">[] = [];
  for (const e of staff) {
    if (e.contractEnd && daysTo(e.contractEnd) <= 120) {
      items.push({ id: `ce-${e.id}-${e.contractEnd}`, date: e.contractEnd, kind: e.contractType === "NSS" ? "NSS_END" : "CONTRACT_END", title: `${e.contractType === "NSS" ? "National service ends" : "Contract ends"}: ${e.name}`, detail: `${e.title}. Renew, or start their exit.`, href: "/contracts", owner: "HR Manager", severity: severity(e.contractEnd) });
    }
    if (e.probationEnd && daysTo(e.probationEnd) <= 90) {
      items.push({ id: `pe-${e.id}-${e.probationEnd}`, date: e.probationEnd, kind: "PROBATION_END", title: `Probation ends: ${e.name}`, detail: "Confirm, extend or end.", href: "/probation", owner: "HR Manager", severity: severity(e.probationEnd) });
    }
  }
  for (const d of docs) {
    if (d.expiresAt && d.category !== "CONTRACT" && d.status !== "REJECTED" && name.has(d.employeeId) && daysTo(d.expiresAt) <= 90) {
      items.push({ id: `de-${d.id}`, date: d.expiresAt, kind: "DOCUMENT_EXPIRY", title: `${d.name} expires: ${name.get(d.employeeId)}`, detail: "Ask for a new copy.", href: "/documents", owner: "HR Officer", severity: severity(d.expiresAt) });
    }
  }
  const t = today();
  const year = Number(t.slice(0, 4));
  for (let m = 0; m < 3; m++) {
    const dt = new Date(`${t.slice(0, 7)}-01T00:00:00Z`);
    dt.setUTCMonth(dt.getUTCMonth() + m);
    const ym = dt.toISOString().slice(0, 7);
    const prev = new Date(dt);
    prev.setUTCMonth(prev.getUTCMonth() - 1);
    const label = prev.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
    items.push({ id: `ssnit-${ym}`, date: `${ym}-14`, kind: "SSNIT_DUE", title: `SSNIT contributions for ${label}`, detail: "Tier 1 to SSNIT, Tier 2 to the trustee.", href: "/payroll", owner: "Payroll Officer", severity: severity(`${ym}-14`) });
    items.push({ id: `paye-${ym}`, date: `${ym}-15`, kind: "PAYE_DUE", title: `PAYE return for ${label}`, detail: "File with GRA.", href: "/payroll", owner: "Payroll Officer", severity: severity(`${ym}-15`) });
  }
  items.push({ id: `leave-ye-${year}`, date: `${year}-12-31`, kind: "LEAVE_YEAR_END", title: "Leave year ends", detail: "Up to 5 annual-leave days carry over; the rest expire. Remind staff to book leave.", href: "/leave?tab=all", owner: "HR Manager", severity: severity(`${year}-12-31`) });
  items.push({ id: `annual-${year + 1}`, date: `${year + 1}-03-31`, kind: "ANNUAL_RETURN", title: `Annual PAYE return for ${year}`, detail: "GRA annual employer return.", href: "/payroll", owner: "Payroll Officer", severity: severity(`${year + 1}-03-31`) });
  const doneIds = new Set(done.map((d) => d.id));
  return items.map((i) => ({ ...i, done: doneIds.has(i.id) })).sort((a, b) => a.date.localeCompare(b.date));
}

export async function markCompliance(v: Viewer, id: string, done: boolean, actor: Actor, request?: RequestContext) {
  if (!(v.manage || v.pay)) throw new ApiError("HR or payroll marks these", 403, "FORBIDDEN");
  if (!/^[a-z0-9-]{3,120}$/i.test(id)) throw new ApiError("Unknown item", 422);
  await dbClient.db.transaction(async (tx) => {
    if (done) await tx.insert(ComplianceDone).values({ itemId: id, doneBy: v.constituentId }).onConflictDoNothing();
    else await tx.delete(ComplianceDone).where(eq(ComplianceDone.itemId, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: done ? "compliance.done" : "compliance.reopened", resource: { type: "hr_compliance", id }, request });
  });
}

