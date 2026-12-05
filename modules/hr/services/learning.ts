/**
 * Learning (People release 5): the course catalogue, training assigned and
 * completed (with expiry for courses that must be renewed), and requests for
 * funded training.
 *
 *  · HR keeps the catalogue and assigns courses; everyone sees their own.
 *  · Completing a course with a validity sets when it must be done again.
 *  · A training request is decided by the HR Manager (never their own); YPF
 *    Finance pays the provider.
 */
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type RequestContext } from "@/modules/core/public";
import { Courses, Employees, TrainingRecords, TrainingRequests } from "../db/schema";
import { MONEY, money } from "../domain/records";
import { addDays, todayIso } from "../domain/ghanaLeave";
import { HrRoles } from "../policies";
import { hasRole, namesOf, needStaff, type Viewer } from "./records";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isHR = (v: Viewer) => hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER);
// Auditors and the UMS super admin (both hold the audit read) see everyone's training.
const seesAll = (v: Viewer) => isHR(v) || hasRole(v, HrRoles.EXECUTIVE, HrRoles.AUDITOR) || v.audit;

const courseView = (c: typeof Courses.$inferSelect) => ({ id: c.id, title: c.title, provider: c.provider, kind: c.kind as "ONLINE" | "IN_PERSON", hours: Number(c.hours), mandatory: c.mandatory, validMonths: c.validMonths, description: c.description, link: c.link, content: c.content });

export async function learning(v: Viewer) {
  needStaff(v);
  const all = seesAll(v);
  const mine = v.employeeId ?? "00000000-0000-0000-0000-000000000000";
  const [courses, records, requests] = await Promise.all([
    dbClient.db.select().from(Courses).where(eq(Courses.active, true)).orderBy(desc(Courses.mandatory), asc(Courses.title)),
    dbClient.db
      .select({ t: TrainingRecords, name: Employees.name, title: Courses.title })
      .from(TrainingRecords)
      .innerJoin(Employees, eq(Employees.id, TrainingRecords.employeeId))
      .innerJoin(Courses, eq(Courses.id, TrainingRecords.courseId))
      .where(all ? undefined : eq(TrainingRecords.employeeId, mine))
      .orderBy(desc(TrainingRecords.createdAt)),
    dbClient.db
      .select({ r: TrainingRequests, name: Employees.name })
      .from(TrainingRequests)
      .innerJoin(Employees, eq(Employees.id, TrainingRequests.employeeId))
      .where(all ? undefined : eq(TrainingRequests.employeeId, mine))
      .orderBy(desc(TrainingRequests.at)),
  ]);
  const today = todayIso();
  return {
    courses: courses.map(courseView),
    records: records.map(({ t, name, title }) => ({
      id: t.id,
      employeeId: t.employeeId,
      employeeName: name,
      courseId: t.courseId,
      courseTitle: title,
      status: t.status as "ASSIGNED" | "IN_PROGRESS" | "COMPLETED",
      due: t.due,
      completedAt: t.completedAt,
      expiresAt: t.expiresAt,
      certificate: t.certificate,
      expired: !!t.expiresAt && t.expiresAt < today,
    })),
    requests: requests.map(({ r, name }) => ({
      id: r.id,
      employeeId: r.employeeId,
      employeeName: name,
      title: r.title,
      provider: r.provider,
      cost: money(r.cost),
      reason: r.reason,
      status: r.status as "PENDING" | "APPROVED" | "REJECTED",
      decidedBy: r.decidedBy,
      note: r.note,
      at: r.at.toISOString(),
      budgetCheck: r.budgetCheck,
    })),
    canSeeAll: all,
    names: Object.fromEntries(await namesOf(requests.map((x) => x.r.decidedBy))),
  };
}

export type CourseInput = { id?: string; title: string; provider: string; kind: "ONLINE" | "IN_PERSON"; hours: number; mandatory: boolean; validMonths: number | null; description: string; link?: string | null; content?: string; active?: boolean };

/** HR adds or changes a course (or takes it out of the catalogue). */
export async function saveCourse(v: Viewer, input: CourseInput, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!isHR(v)) throw new ApiError("HR keeps the course catalogue", 403, "FORBIDDEN");
  if (input.title.trim().length < 3 || input.provider.trim().length < 2) throw new ApiError("Add the course title and who runs it", 422);
  if (!(input.hours > 0 && input.hours <= 500)) throw new ApiError("Enter the hours", 422);
  if (input.validMonths !== null && !(Number.isInteger(input.validMonths) && input.validMonths > 0 && input.validMonths <= 120)) throw new ApiError("Valid for: whole months, or leave empty", 422);
  const link = input.link?.trim() || null;
  if (link && !/^https:\/\/[^\s]+\.[^\s]+$/i.test(link)) throw new ApiError("The link must be a web address starting with https://", 422);
  const values = { title: input.title.trim(), provider: input.provider.trim(), kind: input.kind, hours: String(input.hours), mandatory: input.mandatory, validMonths: input.validMonths, description: input.description.trim(), link, content: (input.content ?? "").trim(), active: input.active ?? true, updatedBy: v.constituentId, updatedAt: new Date() };
  let id = input.id;
  if (id) {
    const [c] = await dbClient.db.update(Courses).set(values).where(eq(Courses.id, id)).returning({ id: Courses.id });
    if (!c) throw new ApiError("Course not found", 404);
  } else id = (await dbClient.db.insert(Courses).values(values).returning({ id: Courses.id }))[0].id;
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: input.id ? "course.updated" : "course.created", resource: { type: "hr_course", id }, after: { title: values.title, mandatory: values.mandatory, active: values.active }, request });
  return { id };
}

export async function assignTraining(v: Viewer, courseId: string, employeeIds: string[], due: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!isHR(v)) throw new ApiError("HR assigns training", 403, "FORBIDDEN");
  const ids = [...new Set(employeeIds)];
  const [c] = await dbClient.db.select().from(Courses).where(and(eq(Courses.id, courseId), eq(Courses.active, true)));
  if (!c || !ids.length) throw new ApiError("Choose a course and people", 422);
  if (!DATE.test(due) || due < todayIso()) throw new ApiError("Choose a due date in the future", 422);
  const people = await dbClient.db.select({ id: Employees.id }).from(Employees).where(and(inArray(Employees.id, ids), ne(Employees.status, "TERMINATED")));
  if (people.length !== ids.length) throw new ApiError("Someone chosen isn't on the staff list", 422);
  await dbClient.db.transaction(async (tx) => {
    // Re-assigning replaces anything not yet completed.
    await tx.delete(TrainingRecords).where(and(eq(TrainingRecords.courseId, courseId), inArray(TrainingRecords.employeeId, ids), ne(TrainingRecords.status, "COMPLETED")));
    await tx.insert(TrainingRecords).values(ids.map((employeeId) => ({ employeeId, courseId, due, assignedBy: v.constituentId })));
    await recordAuditEvent(tx, { actor, module: "hr", action: "training.assigned", resource: { type: "hr_course", id: courseId }, after: { people: ids.length, due }, request });
  });
  return { assigned: ids.length };
}

export async function completeTraining(v: Viewer, id: string, certificate: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const [row] = await dbClient.db.select({ t: TrainingRecords, validMonths: Courses.validMonths }).from(TrainingRecords).innerJoin(Courses, eq(Courses.id, TrainingRecords.courseId)).where(eq(TrainingRecords.id, id));
  if (!row || (row.t.employeeId !== v.employeeId && !isHR(v))) throw new ApiError("Not yours", 403, "FORBIDDEN");
  if (row.t.status === "COMPLETED") throw new ApiError("Already completed", 409);
  const now = todayIso();
  await dbClient.db
    .update(TrainingRecords)
    .set({ status: "COMPLETED", completedAt: now, certificate: certificate.trim().slice(0, 200) || null, expiresAt: row.validMonths ? addDays(now, row.validMonths * 30) : null, due: null })
    .where(eq(TrainingRecords.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "training.completed", resource: { type: "hr_training", id }, metadata: { employeeId: row.t.employeeId }, request });
}

export async function requestTraining(v: Viewer, input: { title: string; provider: string; cost: string; reason: string }, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!v.employeeId) throw new ApiError("You don't have an employee record", 404);
  if (input.title.trim().length < 3 || input.provider.trim().length < 2) throw new ApiError("Say what the training is and who runs it", 422);
  if (!MONEY.test(input.cost.trim())) throw new ApiError("Enter the cost (0 if free)", 422);
  if (input.reason.trim().length < 10) throw new ApiError("Say how it helps your work", 422);
  const free = Number(input.cost) === 0;
  const budgetCheck = free
    ? "Free: no budget needed."
    : "YPF Finance has no separate training budget line yet. The HR Manager decides; Finance checks funds when it pays the provider.";
  const [r] = await dbClient.db
    .insert(TrainingRequests)
    .values({ employeeId: v.employeeId, title: input.title.trim(), provider: input.provider.trim(), cost: money(input.cost.trim()), reason: input.reason.trim(), budgetCheck })
    .returning({ id: TrainingRequests.id });
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "training.requested", resource: { type: "hr_training_request", id: r.id }, request });
  return { id: r.id };
}

export async function decideTraining(v: Viewer, id: string, approve: boolean, note: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager decides training requests", 403, "FORBIDDEN");
  if (!approve && note.trim().length < 3) throw new ApiError("Say why", 422);
  await dbClient.db.transaction(async (tx) => {
    const [r] = await tx.select().from(TrainingRequests).where(eq(TrainingRequests.id, id)).for("update");
    if (!r || r.status !== "PENDING") throw new ApiError("Not waiting", 409);
    if (r.employeeId === v.employeeId) throw new ApiError("Someone else decides your own request", 403, "SOD_SELF");
    await tx.update(TrainingRequests).set({ status: approve ? "APPROVED" : "REJECTED", decidedBy: v.constituentId, note: note.trim() || null }).where(eq(TrainingRequests.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: approve ? "training.approved" : "training.declined", resource: { type: "hr_training_request", id }, reason: note.trim() || undefined, request });
  });
}
