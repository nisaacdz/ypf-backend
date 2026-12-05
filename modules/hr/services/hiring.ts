/**
 * Recruitment (People release 3): requests to hire, jobs, the pipeline,
 * interviews and scorecards, offers, and the hiring extras.
 *
 *  · Line managers and HR ask to hire. HR Manager, then Finance (budget), then
 *    the Executive Director approve: never your own, never twice, with the PIN.
 *  · The screening score is advice only; a person reads every application,
 *    and rejecting always records a reason.
 *  · Scoring is independent: panel members see others' scores only after
 *    sending their own (recruiters always see them).
 *  · Offers: HR Manager, Finance Director when outside the band, then the
 *    Executive Director; never whoever prepared it. Pay and the letter are
 *    encrypted. The candidate signs through a private link.
 */
import { randomBytes } from "crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { Constituents } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import { sendEmail } from "@/shared/utils/email";
import { getPeopleUrl } from "@/shared/utils/appUrls";
import { activeRoleHolders, getFieldEncryptor, nextDocumentNumber, recordAuditEvent, type Actor, type DbOrTx, type RequestContext, type SessionAuthState } from "@/modules/core/public";
import { staffBudgetCheck } from "@/modules/finance/public";
import {
  JobApplications,
  Departments,
  Employees,
  Grades,
  Interviews,
  JobAlerts,
  Jobs,
  Offers,
  Requisitions,
  Scorecards,
  type ApprovalStep,
  type Criterion,
  type JobQuestion,
} from "../db/schema";
import { ALLOWANCES, MONEY, cmpMoney, money } from "../domain/records";
import { todayIso } from "../domain/ghanaLeave";
import { DEFAULT_CHECKS, EMAIL, REQUISITION_STEPS, draftJob as draftJobText, interviewKit, offerLetter, offerSteps, type Stage } from "../domain/hiring";
import { HrRoles } from "../policies";
import { hasRole, namesOf, needPin, needStaff, type Viewer } from "./records";

type ReqRow = typeof Requisitions.$inferSelect;
type JobRow = typeof Jobs.$inferSelect;
type AppRow = typeof JobApplications.$inferSelect;
type IvRow = typeof Interviews.$inferSelect;
type OfferRow = typeof Offers.$inferSelect;
export type OfferContent = { basic: string; allowances: { code: string; amount: string }[]; letter: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CTX = { offer: "hr.offers.content", token: "hr.offers.token" } as const;
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const CONTRACTS = ["PERMANENT", "FIXED", "INTERN", "NSS", "CONSULTANT"];

/** Sees every request to hire and job: HR, recruiters, the executive and the Finance Director. */
const seesAllHiring = (v: Viewer) => v.recruit || v.viewAll || hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER, HrRoles.RECRUITER, HrRoles.EXECUTIVE, HrRoles.PAYROLL_APPROVER);
const leadership = (v: Viewer) => v.recruit || v.viewAll || hasRole(v, HrRoles.EXECUTIVE);
export function needRecruit(v: Viewer) {
  if (!v.recruit) throw new ApiError("Recruitment is run by HR and recruiters", 403, "FORBIDDEN");
}

// ─── Small helpers ──────────────────────────────────────────────────────────

/** Sends an email after the change is saved; a failed email never undoes the change. */
export function mail(to: string, subject: string, paragraphs: string[]) {
  void sendEmail(to, subject, paragraphs.map((p) => `<p>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br/>")}</p>`).join("")).catch((err: unknown) =>
    logger.warn({ err, subject }, "People email not sent"),
  );
}

export async function sealOffer(c: OfferContent) {
  return getFieldEncryptor().encrypt(JSON.stringify(c), CTX.offer);
}
export async function openOffer(row: { contentEnc: string }): Promise<OfferContent> {
  return JSON.parse(await getFieldEncryptor().decrypt(row.contentEnc, CTX.offer)) as OfferContent;
}
const tokenIndex = (token: string) => getFieldEncryptor().blindIndex(token, CTX.token, (s) => s.trim());

async function myName(v: Viewer) {
  return (await namesOf([v.constituentId])).get(v.constituentId) ?? "HR";
}
const event = (by: string, text: string) => ({ at: new Date().toISOString(), by, text });

async function reportsOf(employeeId: string | null) {
  if (!employeeId) return 0;
  const [r] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(Employees).where(eq(Employees.managerId, employeeId));
  return r.n;
}

/** Whoever holds a People role today (constituent ids). */
export const roleHolders = (role: string) => activeRoleHolders(role);

function nameMap(m: Map<string, string>) {
  return Object.fromEntries(m);
}

// ─── Views ──────────────────────────────────────────────────────────────────

async function deptNames(ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await dbClient.db.select({ id: Departments.id, name: Departments.name }).from(Departments).where(inArray(Departments.id, [...new Set(ids)]));
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function requisitionViews(rows: ReqRow[]) {
  const dept = await deptNames(rows.map((r) => r.departmentId));
  const names = await namesOf(rows.flatMap((r) => [r.requestedBy, ...r.steps.map((s) => s.decidedBy)]));
  return {
    rows: rows.map((r) => ({
      id: r.id,
      number: r.number,
      title: r.title,
      departmentId: r.departmentId,
      departmentName: dept.get(r.departmentId) ?? "",
      gradeId: r.gradeId,
      reason: r.reason,
      justification: r.justification,
      startDate: r.startDate,
      contractType: r.contractType,
      monthlyCost: money(r.monthlyCost),
      funding: r.funding,
      budgetCheck: r.budgetCheck,
      status: r.status,
      steps: r.steps,
      requestedBy: r.requestedBy,
      createdAt: r.createdAt.toISOString(),
      jobId: r.jobId,
    })),
    names: nameMap(names),
  };
}

async function jobViews(rows: JobRow[]) {
  const reqs = rows.length ? await dbClient.db.select({ id: Requisitions.id, departmentId: Requisitions.departmentId }).from(Requisitions).where(inArray(Requisitions.id, rows.map((r) => r.requisitionId))) : [];
  const dept = await deptNames(reqs.map((r) => r.departmentId));
  const deptOf = new Map(reqs.map((r) => [r.id, dept.get(r.departmentId) ?? ""]));
  return rows.map((j) => jobView(j, deptOf.get(j.requisitionId) ?? ""));
}
export function jobView(j: JobRow, departmentName: string) {
  return {
    id: j.id,
    requisitionId: j.requisitionId,
    title: j.title,
    departmentName,
    location: j.location,
    contractType: j.contractType,
    summary: j.summary,
    description: j.description,
    criteria: j.criteria,
    status: j.status,
    openAt: j.openAt,
    closeAt: j.closeAt,
    internal: j.internal,
    questions: j.questions,
    kit: j.kit ?? undefined,
  };
}

function appView(a: AppRow) {
  return {
    id: a.id,
    jobId: a.jobId,
    candidate: a.candidate,
    alias: a.alias,
    stage: a.stage as Stage,
    source: a.source,
    appliedAt: a.appliedAt.toISOString(),
    cv: a.cv,
    answers: a.answers,
    ai: a.ai,
    rejectionReason: a.rejectionReason,
    events: a.events,
    flags: a.flags,
    assessment: a.assessment ?? undefined,
    references: a.references ?? undefined,
    checks: a.checks ?? undefined,
    tags: a.tags,
  };
}

const ivView = (i: IvRow) => ({ id: i.id, applicationId: i.applicationId, stage: i.stage, at: i.at.toISOString(), minutes: i.minutes, mode: i.mode, location: i.location, panel: i.panel, status: i.status });

export async function offerView(o: OfferRow, opts: { candidateName: string; jobTitle: string; withToken: boolean; forCandidate?: boolean }) {
  const c = await openOffer(o);
  return {
    id: o.id,
    applicationId: o.applicationId,
    candidateName: opts.candidateName,
    jobTitle: opts.jobTitle,
    basic: c.basic,
    allowances: c.allowances,
    startDate: o.startDate,
    contractType: o.contractType,
    probationMonths: o.probationMonths,
    inBand: o.inBand,
    status: o.status,
    steps: opts.forCandidate ? o.steps.map((s) => ({ name: s.name, role: s.role, decision: s.decision, at: s.at })) : o.steps,
    letter: c.letter,
    token: opts.withToken && o.tokenEnc ? await getFieldEncryptor().decrypt(o.tokenEnc, CTX.token) : "",
    signedAt: iso(o.signedAt),
    signatureName: o.signatureName,
    createdBy: opts.forCandidate ? "" : o.createdBy,
    employeeId: opts.forCandidate ? null : o.employeeId,
  };
}

/** Who may see the offer's pay: recruiters, offer approvers and pay holders. */
const seesOffers = (v: Viewer) => v.recruit || v.approveOffer || v.pay || v.viewAll;

// ─── Requests to hire ───────────────────────────────────────────────────────

export async function requisitions(v: Viewer) {
  needStaff(v);
  const rows = await dbClient.db
    .select()
    .from(Requisitions)
    .where(seesAllHiring(v) ? undefined : eq(Requisitions.requestedBy, v.constituentId))
    .orderBy(desc(Requisitions.createdAt));
  return requisitionViews(rows);
}

async function loadRequisition(v: Viewer, id: string) {
  const [r] = await dbClient.db.select().from(Requisitions).where(eq(Requisitions.id, id));
  if (!r || (!seesAllHiring(v) && r.requestedBy !== v.constituentId)) throw new ApiError("Requisition not found", 404);
  return r;
}

export async function requisition(v: Viewer, id: string) {
  needStaff(v);
  const r = await loadRequisition(v, id);
  const views = await requisitionViews([r]);
  return { ...views.rows[0], names: views.names };
}

export type RequisitionInput = {
  title: string;
  departmentId: string;
  gradeId: string;
  reason: "NEW" | "REPLACEMENT";
  justification: string;
  startDate: string;
  contractType: string;
  monthlyCost: string;
  funding: string;
};

export async function createRequisition(v: Viewer, input: RequisitionInput, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!v.manage && !v.recruit && !hasRole(v, HrRoles.EXECUTIVE) && !(await reportsOf(v.employeeId))) throw new ApiError("Line managers and HR can ask to hire", 403, "FORBIDDEN");
  if (input.title.trim().length < 3) throw new ApiError("Name the role", 422);
  if (input.justification.trim().length < 20) throw new ApiError("Explain why the role is needed (a few sentences)", 422);
  if (!MONEY.test(input.monthlyCost)) throw new ApiError("Enter the monthly cost", 422);
  if (!DATE.test(input.startDate)) throw new ApiError("Choose a start date", 422);
  if (!CONTRACTS.includes(input.contractType)) throw new ApiError("Choose the contract type", 422);
  const [grade] = await dbClient.db.select().from(Grades).where(eq(Grades.id, input.gradeId));
  if (!grade) throw new ApiError("Choose a grade", 422);
  const [dept] = await dbClient.db.select().from(Departments).where(eq(Departments.id, input.departmentId));
  if (!dept) throw new ApiError("Choose a department", 422);
  const budgetCheck = await staffBudgetCheck(money(input.monthlyCost), input.startDate);
  const row = await dbClient.db.transaction(async (tx) => {
    const { number } = await nextDocumentNumber(tx, { docType: "REQ", scope: "GH", period: String(new Date().getUTCFullYear()), width: 3 });
    const [r] = await tx
      .insert(Requisitions)
      .values({
        number,
        title: input.title.trim(),
        departmentId: dept.id,
        gradeId: grade.id,
        reason: input.reason,
        justification: input.justification.trim(),
        startDate: input.startDate,
        contractType: input.contractType,
        monthlyCost: money(input.monthlyCost),
        funding: input.funding.trim() || "General fund",
        budgetCheck,
        steps: REQUISITION_STEPS.map((s) => ({ ...s })),
        requestedBy: v.constituentId,
      })
      .returning();
    await recordAuditEvent(tx, { actor, module: "hr", action: "requisition.created", resource: { type: "hr_requisition", id: r.id }, after: { number, title: r.title, monthlyCost: r.monthlyCost, budgetOk: budgetCheck.ok }, request });
    return r;
  });
  return (await requisitionViews([row])).rows[0];
}

/** Records one step's decision on a stepped approval (requests to hire, offers). */
function decideStep(v: Viewer, steps: ApprovalStep[], createdBy: string, decision: "APPROVE" | "REJECT", comment: string, what: string) {
  const step = steps.find((s) => !s.decidedBy);
  if (!step) throw new ApiError("This isn't waiting for a decision", 409);
  if (!hasRole(v, step.role)) throw new ApiError(`${step.name} decides this step`, 403, "FORBIDDEN");
  if (createdBy === v.constituentId) throw new ApiError(`Someone other than the person who prepared it approves ${what}`, 403, "SOD_SELF");
  if (steps.some((s) => s.decidedBy === v.constituentId)) throw new ApiError("You've already decided on this", 403, "SOD_TWICE");
  if (decision === "REJECT" && comment.trim().length < 3) throw new ApiError("Say why", 422);
  Object.assign(step, { decidedBy: v.constituentId, decision, at: new Date().toISOString(), ...(comment.trim() ? { comment: comment.trim() } : {}) });
  return { step, next: steps.find((s) => !s.decidedBy) ?? null };
}

export async function decideRequisition(v: Viewer, id: string, decision: "APPROVE" | "REJECT", comment: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needStaff(v);
  needPin(auth, "Enter your approval PIN to decide on this request to hire.");
  return dbClient.db.transaction(async (tx) => {
    const [r] = await tx.select().from(Requisitions).where(eq(Requisitions.id, id)).for("update");
    if (!r) throw new ApiError("Requisition not found", 404);
    if (r.status !== "PENDING") throw new ApiError("This isn't waiting for a decision", 409);
    if (r.requestedBy === v.constituentId) throw new ApiError("You can't approve your own request to hire", 403, "SOD_SELF");
    const steps = r.steps.map((s) => ({ ...s }));
    const { step, next } = decideStep(v, steps, r.requestedBy, decision, comment, "a request to hire");
    const status = decision === "REJECT" ? "REJECTED" : next ? "PENDING" : "APPROVED";
    await tx.update(Requisitions).set({ steps, status }).where(eq(Requisitions.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: `requisition.${decision.toLowerCase()}`, resource: { type: "hr_requisition", id }, after: { step: step.name, status }, reason: comment.trim() || undefined, request });
    return { status };
  });
}

export async function draftJob(v: Viewer, requisitionId: string) {
  needRecruit(v);
  const r = await loadRequisition(v, requisitionId);
  const [[dept], [grade]] = await Promise.all([
    dbClient.db.select({ name: Departments.name }).from(Departments).where(eq(Departments.id, r.departmentId)),
    dbClient.db.select({ code: Grades.code }).from(Grades).where(eq(Grades.id, r.gradeId)),
  ]);
  return draftJobText({ title: r.title, departmentName: dept?.name ?? "", justification: r.justification, contractType: r.contractType, startDate: r.startDate, gradeCode: grade?.code ?? "" });
}

export async function openJob(
  v: Viewer,
  requisitionId: string,
  input: { summary: string; description: string; criteria: { text: string; type: "MUST" | "NICE" }[]; closeAt: string; location: string; internal: boolean },
  actor: Actor,
  request?: RequestContext,
) {
  needRecruit(v);
  if (input.criteria.filter((c) => c.type === "MUST" && c.text.trim()).length < 1) throw new ApiError("Add at least one must-have", 422);
  if (input.summary.trim().length < 10 || input.description.trim().length < 50) throw new ApiError("Write a summary and a full description", 422);
  if (!DATE.test(input.closeAt) || input.closeAt < todayIso()) throw new ApiError("Choose a closing date in the future", 422);
  const row = await dbClient.db.transaction(async (tx) => {
    const [r] = await tx.select().from(Requisitions).where(eq(Requisitions.id, requisitionId)).for("update");
    if (!r || r.status !== "APPROVED") throw new ApiError("Only an approved request to hire can be advertised", 409);
    const criteria: Criterion[] = input.criteria.filter((c) => c.text.trim()).map((c, i) => ({ id: `c${i + 1}`, text: c.text.trim(), type: c.type }));
    const [j] = await tx
      .insert(Jobs)
      .values({ requisitionId: r.id, title: r.title, location: input.location.trim() || "Accra", contractType: r.contractType, summary: input.summary.trim(), description: input.description.trim(), criteria, status: "OPEN", openAt: todayIso(), closeAt: input.closeAt, internal: input.internal, createdBy: v.constituentId })
      .returning();
    await tx.update(Requisitions).set({ status: "OPEN", jobId: j.id }).where(eq(Requisitions.id, r.id));
    await recordAuditEvent(tx, { actor, module: "hr", action: "job.opened", resource: { type: "hr_job", id: j.id }, after: { title: j.title, internal: j.internal, closeAt: j.closeAt }, request });
    return j;
  });
  const alerts = row.internal ? [] : await dbClient.db.select().from(JobAlerts);
  const link = `${getPeopleUrl()}/careers/${row.id}`;
  for (const a of alerts) {
    const words = `${row.title} ${row.summary}`.toLowerCase();
    if (a.interests.length && !a.interests.some((i) => words.includes(i.toLowerCase()))) continue;
    mail(a.email, `New job at YPF Africa: ${row.title}`, [`A new role is open at YPF Africa: ${row.title}.`, row.summary, `Read more and apply: ${link}`, "You get this because you asked for job alerts. Reply to stop them."]);
  }
  return (await jobViews([row]))[0];
}

const STAGE_LIST = ["APPLIED", "SCREEN", "INTERVIEW", "REFERENCE", "OFFER", "HIRED", "REJECTED"] as const;

export async function jobs(v: Viewer) {
  needStaff(v);
  const rows = await dbClient.db.select().from(Jobs).orderBy(desc(Jobs.createdAt));
  const counts = rows.length
    ? await dbClient.db
        .select({ jobId: JobApplications.jobId, stage: JobApplications.stage, n: sql<number>`count(*)::int` })
        .from(JobApplications)
        .where(inArray(JobApplications.jobId, rows.map((r) => r.id)))
        .groupBy(JobApplications.jobId, JobApplications.stage)
    : [];
  const views = await jobViews(rows);
  return views.map((j) => ({ ...j, counts: Object.fromEntries(STAGE_LIST.map((s) => [s, counts.find((c) => c.jobId === j.id && c.stage === s)?.n ?? 0])) }));
}

async function loadJob(id: string) {
  const [j] = await dbClient.db.select().from(Jobs).where(eq(Jobs.id, id));
  if (!j) throw new ApiError("Job not found", 404);
  return j;
}

/** Panel members who aren't HR (and didn't ask for the role) see only the candidates they interview. */
export async function job(v: Viewer, id: string) {
  needStaff(v);
  const j = await loadJob(id);
  const [req] = await dbClient.db.select({ requestedBy: Requisitions.requestedBy }).from(Requisitions).where(eq(Requisitions.id, j.requisitionId));
  const panelOnly = !leadership(v) && req?.requestedBy !== v.constituentId;
  let apps = await dbClient.db.select().from(JobApplications).where(eq(JobApplications.jobId, id)).orderBy(desc(JobApplications.appliedAt));
  let ivs = apps.length ? await dbClient.db.select().from(Interviews).where(inArray(Interviews.applicationId, apps.map((a) => a.id))) : [];
  if (panelOnly) {
    const mine = new Set(ivs.filter((i) => i.panel.includes(v.constituentId)).map((i) => i.applicationId));
    apps = apps.filter((a) => mine.has(a.id));
    ivs = ivs.filter((i) => mine.has(i.applicationId));
  }
  const names = await namesOf(ivs.flatMap((i) => i.panel));
  return { job: (await jobViews([j]))[0], applications: apps.map(appView), interviews: ivs.map(ivView), names: nameMap(names) };
}

async function loadApplication(id: string) {
  const [a] = await dbClient.db.select().from(JobApplications).where(eq(JobApplications.id, id));
  if (!a) throw new ApiError("Candidate not found", 404);
  return a;
}

export async function application(v: Viewer, id: string) {
  needStaff(v);
  const a = await loadApplication(id);
  const j = await loadJob(a.jobId);
  const [req] = await dbClient.db.select({ requestedBy: Requisitions.requestedBy }).from(Requisitions).where(eq(Requisitions.id, j.requisitionId));
  const ivs = await dbClient.db.select().from(Interviews).where(eq(Interviews.applicationId, id)).orderBy(Interviews.at);
  const onPanel = ivs.some((i) => i.panel.includes(v.constituentId));
  if (!leadership(v) && req?.requestedBy !== v.constituentId && !onPanel) throw new ApiError("Candidate not found", 404);
  const cards = ivs.length ? await dbClient.db.select().from(Scorecards).where(inArray(Scorecards.interviewId, ivs.map((i) => i.id))) : [];
  const due = ivs.filter((i) => i.panel.includes(v.constituentId) && i.status !== "CANCELLED" && !cards.some((c) => c.interviewId === i.id && c.interviewer === v.constituentId)).map((i) => i.id);
  const canSeeScores = v.recruit ? true : due.length === 0;
  const visible = cards.filter((c) => canSeeScores || c.interviewer === v.constituentId);
  const [offer] = await dbClient.db.select().from(Offers).where(eq(Offers.applicationId, id)).orderBy(desc(Offers.createdAt)).limit(1);
  const names = await namesOf([...ivs.flatMap((i) => i.panel), ...visible.map((c) => c.interviewer), ...(offer ? [offer.createdBy, ...offer.steps.map((s) => s.decidedBy)] : [])]);
  return {
    application: appView(a),
    job: (await jobViews([j]))[0],
    interviews: ivs.map(ivView),
    scorecards: visible.map((c) => ({ id: c.id, interviewId: c.interviewId, interviewer: c.interviewer, ratings: c.ratings, recommendation: c.recommendation, notes: c.notes, submittedAt: c.submittedAt.toISOString() })),
    myScorecardDue: due,
    offer: offer && seesOffers(v) ? await offerView(offer, { candidateName: a.candidate.name, jobTitle: j.title, withToken: v.recruit }) : null,
    canSeeScores,
    names: nameMap(names),
  };
}

// ─── Moving candidates ──────────────────────────────────────────────────────

async function updateApplication(id: string, change: (a: AppRow) => Partial<AppRow> | Promise<Partial<AppRow>>, db: DbOrTx = dbClient.db) {
  const [a] = await db.select().from(JobApplications).where(eq(JobApplications.id, id));
  if (!a) throw new ApiError("Not found", 404);
  const patch = await change(a);
  await db.update(JobApplications).set(patch).where(eq(JobApplications.id, id));
  return { ...a, ...patch };
}

export async function moveApplication(v: Viewer, id: string, stage: Stage, note: string) {
  needRecruit(v);
  if (stage === "HIRED" || stage === "OFFER") throw new ApiError("Make an offer from the candidate page; hiring happens when they sign", 409);
  if (stage === "REJECTED") throw new ApiError("Use Reject so the candidate gets a respectful message", 409);
  const by = await myName(v);
  await updateApplication(id, (a) => {
    if (a.stage === "HIRED") throw new ApiError("This candidate has been hired", 409);
    return { stage, events: [event(by, `Moved to ${stage.toLowerCase()}${note.trim() ? `: ${note.trim()}` : ""}`), ...a.events] };
  });
}

export async function rejectApplication(v: Viewer, id: string, reason: string, sendThanks: boolean, actor: Actor, request?: RequestContext) {
  needRecruit(v);
  if (reason.trim().length < 5) throw new ApiError("Record the reason (kept for fairness checks, not sent to the candidate)", 422);
  const by = await myName(v);
  const a = await dbClient.db.transaction(async (tx) => {
    const row = await updateApplication(
      id,
      (a) => {
        if (a.stage === "HIRED") throw new ApiError("This candidate has been hired", 409);
        return { stage: "REJECTED", rejectionReason: reason.trim(), events: [event(by, `Not taken forward${sendThanks ? "; thank-you email sent" : ""}`), ...a.events] };
      },
      tx,
    );
    await recordAuditEvent(tx, { actor, module: "hr", action: "application.rejected", resource: { type: "hr_application", id }, reason: reason.trim(), request });
    return row;
  });
  if (sendThanks) {
    const j = await loadJob(a.jobId);
    mail(a.candidate.email, `Your application for ${j.title} at YPF Africa`, [
      `Dear ${a.candidate.name.split(" ")[0]},`,
      `Thank you for applying for ${j.title} and for the time you put into it. We've decided not to take your application further this time.`,
      `We'd be glad to hear from you again. You can sign up for job alerts on our careers page: ${getPeopleUrl()}/careers`,
      "With best wishes,\nThe YPF Africa People team",
    ]);
  }
}

export async function moveMany(v: Viewer, ids: string[], stage: Stage) {
  for (const id of ids) await moveApplication(v, id, stage, "bulk move");
}
export async function rejectMany(v: Viewer, ids: string[], reason: string, template: string, actor: Actor, request?: RequestContext) {
  for (const id of ids) await rejectApplication(v, id, `${reason}${template ? ` · email: ${template}` : ""}`, true, actor, request);
}

// ─── Interviews and scorecards ──────────────────────────────────────────────

export async function scheduleInterview(
  v: Viewer,
  applicationId: string,
  input: { stage: "SCREEN" | "INTERVIEW"; at: string; minutes: number; mode: "IN_PERSON" | "VIDEO"; location: string; panel: string[] },
) {
  needRecruit(v);
  const panel = [...new Set(input.panel)];
  if (!panel.length) throw new ApiError("Add at least one interviewer", 422);
  if (input.stage === "INTERVIEW" && panel.length < 2) throw new ApiError("Interviews need a panel of at least two, for fairness", 422);
  const at = new Date(input.at);
  if (Number.isNaN(at.getTime()) || at.getTime() < Date.now()) throw new ApiError("Choose a time in the future", 422);
  const found = await dbClient.db.select({ id: Constituents.id }).from(Constituents).where(inArray(Constituents.id, panel));
  if (found.length !== panel.length) throw new ApiError("Choose interviewers from the staff list", 422);
  const by = await myName(v);
  const location = input.location.trim() || (input.mode === "VIDEO" ? "Video call link sent by email" : "YPF office, Accra");
  const when = at.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Accra" });
  const { a, iv } = await dbClient.db.transaction(async (tx) => {
    const [iv] = await tx.insert(Interviews).values({ applicationId, stage: input.stage, at, minutes: input.minutes, mode: input.mode, location, panel, createdBy: v.constituentId }).returning();
    const a = await updateApplication(
      applicationId,
      (a) => {
        if (a.stage === "HIRED" || a.stage === "REJECTED") throw new ApiError("This application is closed", 409);
        const moveTo = a.stage === "APPLIED" || (a.stage === "SCREEN" && input.stage === "INTERVIEW") ? input.stage : a.stage;
        return { stage: moveTo, events: [event(by, `${input.stage === "SCREEN" ? "Screening call" : "Interview"} booked for ${when}`), ...a.events] };
      },
      tx,
    );
    return { a, iv };
  });
  const j = await loadJob(a.jobId);
  mail(a.candidate.email, `${input.stage === "SCREEN" ? "Screening call" : "Interview"} for ${j.title} at YPF Africa`, [
    `Dear ${a.candidate.name.split(" ")[0]},`,
    `Thank you for your application for ${j.title}. We'd like to invite you to ${input.stage === "SCREEN" ? "a short screening call" : "an interview"} on ${when} (Accra time), for about ${input.minutes} minutes.`,
    `Where: ${location}`,
    "If this time doesn't work, just reply to this email and we'll find another.",
    "The YPF Africa People team",
  ]);
  return ivView(iv);
}

export async function submitScorecard(
  v: Viewer,
  interviewId: string,
  input: { ratings: { competency: string; score: number; note: string }[]; recommendation: "STRONG_YES" | "YES" | "NO" | "STRONG_NO"; notes: string },
) {
  needStaff(v);
  const [iv] = await dbClient.db.select().from(Interviews).where(eq(Interviews.id, interviewId));
  if (!iv) throw new ApiError("Interview not found", 404);
  if (!iv.panel.includes(v.constituentId)) throw new ApiError("Only panel members submit scorecards", 403, "FORBIDDEN");
  if (iv.status === "CANCELLED") throw new ApiError("This interview was cancelled", 409);
  if (!input.ratings.length) throw new ApiError("Rate each competency from 1 to 5", 422);
  if (input.ratings.some((r) => !Number.isInteger(r.score) || r.score < 1 || r.score > 5)) throw new ApiError("Rate each competency from 1 to 5", 422);
  if (input.notes.trim().length < 10) throw new ApiError("Add evidence for your scores (what they said or did)", 422);
  await dbClient.db.transaction(async (tx) => {
    const inserted = await tx
      .insert(Scorecards)
      .values({ interviewId, interviewer: v.constituentId, ratings: input.ratings, recommendation: input.recommendation, notes: input.notes.trim() })
      .onConflictDoNothing()
      .returning({ id: Scorecards.id });
    if (!inserted.length) throw new ApiError("You've already submitted your scorecard", 409);
    if (iv.at.getTime() < Date.now()) await tx.update(Interviews).set({ status: "DONE" }).where(eq(Interviews.id, interviewId));
  });
}

// ─── Offers ─────────────────────────────────────────────────────────────────

/** A current HR Manager's name, to sign offer letters. */
async function hrManagerName() {
  const ids = await roleHolders(HrRoles.MANAGER);
  const names = await namesOf(ids);
  return names.get(ids[0] ?? "") ?? "The HR Manager";
}

export async function createOffer(
  v: Viewer,
  applicationId: string,
  input: { basic: string; allowances: { code: string; amount: string }[]; startDate: string; contractType: string; probationMonths: number },
  actor: Actor,
  request?: RequestContext,
) {
  needRecruit(v);
  if (!MONEY.test(input.basic) || cmpMoney(input.basic, "0") <= 0) throw new ApiError("Enter the basic salary", 422);
  if (!DATE.test(input.startDate) || input.startDate < todayIso()) throw new ApiError("Choose a start date in the future", 422);
  if (!CONTRACTS.includes(input.contractType)) throw new ApiError("Choose the contract type", 422);
  if (!Number.isInteger(input.probationMonths) || input.probationMonths < 0 || input.probationMonths > 12) throw new ApiError("Probation is 0 to 12 months", 422);
  const allowances = input.allowances.filter((x) => MONEY.test(x.amount) && cmpMoney(x.amount, "0") > 0).map((x) => ({ code: x.code, amount: money(x.amount) }));
  for (const x of allowances) if (!ALLOWANCES[x.code]) throw new ApiError(`Unknown allowance ${x.code}`, 422);
  const a = await loadApplication(applicationId);
  if (a.stage === "HIRED" || a.stage === "REJECTED") throw new ApiError("This application is closed", 409);
  const j = await loadJob(a.jobId);
  const [req] = await dbClient.db.select().from(Requisitions).where(eq(Requisitions.id, j.requisitionId));
  const [grade] = req ? await dbClient.db.select().from(Grades).where(eq(Grades.id, req.gradeId)) : [];
  const basic = money(input.basic);
  const inBand = !grade || (cmpMoney(basic, grade.min) >= 0 && cmpMoney(basic, grade.max) <= 0);
  const letter = offerLetter({ candidateName: a.candidate.name, jobTitle: j.title, contractType: input.contractType, startDate: input.startDate, basic, hasAllowances: allowances.length > 0, probationMonths: input.probationMonths, signer: await hrManagerName() });
  const by = await myName(v);
  return dbClient.db.transaction(async (tx) => {
    const [live] = await tx.select({ id: Offers.id }).from(Offers).where(and(eq(Offers.applicationId, applicationId), sql`${Offers.status} NOT IN ('DECLINED', 'WITHDRAWN')`));
    if (live) throw new ApiError("There's already an offer for this candidate", 409);
    const [o] = await tx
      .insert(Offers)
      .values({ applicationId, contentEnc: await sealOffer({ basic, allowances, letter }), startDate: input.startDate, contractType: input.contractType, probationMonths: input.probationMonths, inBand, steps: offerSteps(inBand), createdBy: v.constituentId })
      .returning();
    await updateApplication(applicationId, (row) => ({ stage: "OFFER", events: [event(by, `Offer prepared${inBand ? "" : " (outside the band)"}`), ...row.events] }), tx);
    await recordAuditEvent(tx, { actor, module: "hr", action: "offer.created", resource: { type: "hr_offer", id: o.id }, after: { candidate: a.candidate.name, inBand }, request });
    return { id: o.id, inBand };
  });
}

export async function decideOffer(v: Viewer, id: string, decision: "APPROVE" | "REJECT", comment: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needStaff(v);
  needPin(auth, "Enter your approval PIN to decide on this offer.");
  return dbClient.db.transaction(async (tx) => {
    const [o] = await tx.select().from(Offers).where(eq(Offers.id, id)).for("update");
    if (!o || o.status !== "PENDING_APPROVAL") throw new ApiError("This isn't waiting for a decision", 409);
    const steps = o.steps.map((s) => ({ ...s }));
    const { step, next } = decideStep(v, steps, o.createdBy, decision, comment, "an offer");
    const status = decision === "REJECT" ? "WITHDRAWN" : next ? "PENDING_APPROVAL" : "APPROVED";
    await tx.update(Offers).set({ steps, status }).where(eq(Offers.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: `offer.${decision.toLowerCase()}`, resource: { type: "hr_offer", id }, after: { step: step.name, status }, reason: comment.trim() || undefined, request });
    return { status };
  });
}

export async function sendOffer(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needRecruit(v);
  const token = randomBytes(24).toString("base64url");
  const { a, j } = await dbClient.db.transaction(async (tx) => {
    const [o] = await tx.select().from(Offers).where(eq(Offers.id, id)).for("update");
    if (!o || o.status !== "APPROVED") throw new ApiError("Only an approved offer can be sent", 409);
    await tx.update(Offers).set({ status: "SENT", tokenEnc: await getFieldEncryptor().encrypt(token, CTX.token), tokenBidx: tokenIndex(token) }).where(eq(Offers.id, id));
    const [a] = await tx.select().from(JobApplications).where(eq(JobApplications.id, o.applicationId));
    const [j] = await tx.select().from(Jobs).where(eq(Jobs.id, a.jobId));
    await recordAuditEvent(tx, { actor, module: "hr", action: "offer.sent", resource: { type: "hr_offer", id }, request });
    return { a, j };
  });
  mail(a.candidate.email, `Your offer from YPF Africa: ${j.title}`, [
    `Dear ${a.candidate.name.split(" ")[0]},`,
    `We're delighted to offer you the role of ${j.title}. You can read your offer letter and sign it here: ${getPeopleUrl()}/offer/${token}`,
    "This link is private to you. Please don't share it.",
    "The YPF Africa People team",
  ]);
  return token;
}

// ─── Hiring extras ──────────────────────────────────────────────────────────

export async function setJobQuestions(v: Viewer, jobId: string, questions: JobQuestion[]) {
  needRecruit(v);
  await loadJob(jobId);
  if (questions.some((q) => q.text.trim().length < 5)) throw new ApiError("Write each question in full", 422);
  const clean = questions.map((q, i) => ({ id: q.id || `q${i + 1}`, text: q.text.trim(), kind: q.kind, ...(q.knockout ? { knockout: q.knockout } : {}) }));
  await dbClient.db.update(Jobs).set({ questions: clean }).where(eq(Jobs.id, jobId));
}

export async function generateKit(v: Viewer, jobId: string) {
  needRecruit(v);
  const j = await loadJob(jobId);
  const kit = interviewKit(j.criteria);
  await dbClient.db.update(Jobs).set({ kit }).where(eq(Jobs.id, jobId));
  return kit;
}

export async function sendAssessment(v: Viewer, applicationId: string, task: string, due: string) {
  needRecruit(v);
  if (task.trim().length < 20) throw new ApiError("Describe the task clearly", 422);
  if (!DATE.test(due) || due < todayIso()) throw new ApiError("Choose a due date in the future", 422);
  const by = await myName(v);
  const a = await updateApplication(applicationId, (a) => ({
    assessment: { task: task.trim(), due, sentAt: new Date().toISOString(), submittedAt: null, answer: null, score: null, scoredBy: null },
    events: [event(by, `Assessment sent, due ${due}`), ...a.events],
  }));
  mail(a.candidate.email, "A short task from YPF Africa", [`Dear ${a.candidate.name.split(" ")[0]},`, "As the next step, we'd like you to complete this task:", task.trim(), `Please reply to this email with your answer by ${due}.`, "The YPF Africa People team"]);
}

/** HR records the candidate's emailed answer (the candidate replies by email). */
export async function recordAssessmentAnswer(v: Viewer, applicationId: string, answer: string) {
  needRecruit(v);
  if (answer.trim().length < 5) throw new ApiError("Paste or summarise their answer", 422);
  await updateApplication(applicationId, (a) => {
    if (!a.assessment) throw new ApiError("No assessment sent", 409);
    return { assessment: { ...a.assessment, submittedAt: new Date().toISOString(), answer: answer.trim() }, events: [event(a.candidate.name, "Assessment submitted"), ...a.events] };
  });
}

export async function scoreAssessment(v: Viewer, applicationId: string, score: number) {
  needRecruit(v);
  if (!Number.isInteger(score) || score < 0 || score > 100) throw new ApiError("Score from 0 to 100", 422);
  await updateApplication(applicationId, (a) => {
    if (!a.assessment?.submittedAt) throw new ApiError("Nothing to score yet", 409);
    return { assessment: { ...a.assessment, score, scoredBy: v.constituentId } };
  });
}

export async function requestReference(v: Viewer, applicationId: string, input: { name: string; email: string; relation: string }) {
  needRecruit(v);
  if (input.name.trim().length < 3) throw new ApiError("Enter the referee's name", 422);
  if (!EMAIL.test(input.email.trim())) throw new ApiError("Check the referee's email", 422);
  const by = await myName(v);
  const a = await updateApplication(applicationId, (a) => ({
    references: [...(a.references ?? []), { name: input.name.trim(), email: input.email.trim(), relation: input.relation.trim(), status: "REQUESTED" as const, response: null, at: new Date().toISOString() }],
    checks: a.checks ?? DEFAULT_CHECKS(),
    events: [event(by, `Reference requested from ${input.name.trim()}`), ...a.events],
  }));
  mail(input.email.trim(), `Reference request: ${a.candidate.name}`, [
    `Dear ${input.name.trim().split(" ")[0]},`,
    `${a.candidate.name} has applied for a role at YPF Africa and named you as a referee (${input.relation.trim() || "a referee"}).`,
    "Could you reply to this email with how you know them, how long you worked together, their strengths, anything they should develop, and whether you have any concerns about them working with young people?",
    "Thank you for your help.\nThe YPF Africa People team",
  ]);
}

/** HR records a referee's reply. */
export async function recordReference(v: Viewer, applicationId: string, index: number, response: string) {
  needRecruit(v);
  if (response.trim().length < 10) throw new ApiError("Paste or summarise the referee's reply", 422);
  await updateApplication(applicationId, (a) => {
    const refs = (a.references ?? []).map((r) => ({ ...r }));
    if (!refs[index]) throw new ApiError("Not found", 404);
    Object.assign(refs[index], { status: "RECEIVED", response: response.trim(), at: new Date().toISOString() });
    return { references: refs };
  });
}

export async function toggleCheck(v: Viewer, applicationId: string, index: number) {
  needRecruit(v);
  await updateApplication(applicationId, (a) => {
    const checks = (a.checks ?? DEFAULT_CHECKS()).map((c) => ({ ...c }));
    if (!checks[index]) throw new ApiError("Not found", 404);
    checks[index].done = !checks[index].done;
    checks[index].by = checks[index].done ? v.constituentId : null;
    return { checks };
  });
}

/** Past candidates worth another look and job-alert sign-ups. */
export async function talentPool(v: Viewer) {
  if (!v.viewAll) needRecruit(v);
  const [apps, jobsRows, alerts] = await Promise.all([dbClient.db.select().from(JobApplications), dbClient.db.select({ id: Jobs.id, title: Jobs.title, status: Jobs.status }).from(Jobs), dbClient.db.select().from(JobAlerts)]);
  const jobOf = new Map(jobsRows.map((j) => [j.id, j]));
  const reached = ["INTERVIEW", "REFERENCE", "OFFER"];
  const silver = apps
    .filter((a) => (a.stage === "REJECTED" ? a.events.some((e) => /interview/i.test(e.text)) : a.stage !== "HIRED" && jobOf.get(a.jobId)?.status === "CLOSED"))
    .map((a) => ({ id: a.id, name: a.candidate.name, email: a.candidate.email, headline: a.candidate.headline, source: "Past candidate" as const, detail: `${jobOf.get(a.jobId)?.title ?? "A YPF role"} · reached ${reached.includes(a.stage) ? a.stage.toLowerCase() : "screening"}`, tags: a.tags, at: a.appliedAt.toISOString() }));
  const subs = alerts.map((a) => ({ id: `al-${a.email}`, name: a.email.split("@")[0], email: a.email, headline: "Signed up for job alerts", source: "Job alerts" as const, detail: a.interests.join(", ") || "Any role", tags: a.interests, at: a.createdAt.toISOString() }));
  return [...silver, ...subs];
}

export async function inviteToApply(v: Viewer, emails: string[], jobId: string, actor: Actor, request?: RequestContext) {
  needRecruit(v);
  const j = await loadJob(jobId);
  if (j.status !== "OPEN") throw new ApiError("Choose an open job", 422);
  const to = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => EMAIL.test(e)))];
  if (!to.length) throw new ApiError("Choose who to invite", 422);
  for (const e of to) mail(e, `You're invited to apply: ${j.title} at YPF Africa`, [`We think you'd be a great fit for a role that's open at YPF Africa: ${j.title}.`, j.summary, `Read more and apply: ${getPeopleUrl()}/careers/${j.id}`, "The YPF Africa People team"]);
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "talent.invited", resource: { type: "hr_job", id: jobId }, after: { invited: to.length }, request });
  return to.length;
}

/** Time to hire, sources and funnel conversion. */
export async function hiringAnalytics(v: Viewer) {
  if (!leadership(v)) throw new ApiError("For HR and leadership", 403, "FORBIDDEN");
  const [apps, jobsRows, signed] = await Promise.all([
    dbClient.db.select({ id: JobApplications.id, jobId: JobApplications.jobId, stage: JobApplications.stage, source: JobApplications.source, events: JobApplications.events }).from(JobApplications),
    dbClient.db.select({ id: Jobs.id, openAt: Jobs.openAt, status: Jobs.status }).from(Jobs),
    dbClient.db.select({ applicationId: Offers.applicationId, signedAt: Offers.signedAt }).from(Offers).where(eq(Offers.status, "SIGNED")),
  ]);
  const jobOf = new Map(jobsRows.map((j) => [j.id, j]));
  const appOf = new Map(apps.map((a) => [a.id, a]));
  const tth = signed
    .filter((o) => o.signedAt)
    .map((o) => {
      const j = jobOf.get(appOf.get(o.applicationId)?.jobId ?? "");
      return j ? Math.round((o.signedAt!.getTime() - Date.parse(`${j.openAt}T00:00:00Z`)) / 86_400_000) : null;
    })
    .filter((x): x is number => x !== null);
  const signedSet = new Set(signed.map((o) => o.applicationId));
  const sources = new Map<string, { applied: number; interviewed: number; hired: number }>();
  for (const a of apps) {
    const r = sources.get(a.source) ?? { applied: 0, interviewed: 0, hired: 0 };
    r.applied++;
    if (["INTERVIEW", "REFERENCE", "OFFER", "HIRED"].includes(a.stage) || a.events.some((e) => /interview/i.test(e.text))) r.interviewed++;
    if (a.stage === "HIRED" || signedSet.has(a.id)) r.hired++;
    sources.set(a.source, r);
  }
  return {
    timeToHire: tth.length ? Math.round(tth.reduce((x, y) => x + y, 0) / tth.length) : null,
    hires: signed.length,
    open: jobsRows.filter((j) => j.status === "OPEN").length,
    applications: apps.length,
    sources: [...sources.entries()].map(([source, s]) => ({ source, ...s })),
  };
}

export { tokenIndex };

/** Inbox tasks: requests to hire and offers waiting for your step, and scorecards you owe. */
export async function hiringTasks(v: Viewer) {
  needStaff(v);
  const uid = v.constituentId;
  const out: { id: string; kind: "REQUISITION" | "OFFER" | "SCORECARD"; title: string; detail: string; href: string; at: string; amount?: string }[] = [];
  const mineNext = (steps: ApprovalStep[], createdBy: string) => {
    const step = steps.find((s) => !s.decidedBy);
    return step && hasRole(v, step.role) && createdBy !== uid && !steps.some((s) => s.decidedBy === uid) ? step : null;
  };
  if (v.roles.length) {
    for (const r of await dbClient.db.select().from(Requisitions).where(eq(Requisitions.status, "PENDING"))) {
      const step = mineNext(r.steps, r.requestedBy);
      if (step) out.push({ id: r.id, kind: "REQUISITION", title: `Hire: ${r.title}`, detail: `${step.name} · GHS ${money(r.monthlyCost)} a month`, href: `/recruitment/requisitions/${r.id}`, at: r.createdAt.toISOString() });
    }
    const offers = await dbClient.db
      .select({ offer: Offers, candidate: JobApplications.candidate, title: Jobs.title })
      .from(Offers)
      .innerJoin(JobApplications, eq(JobApplications.id, Offers.applicationId))
      .innerJoin(Jobs, eq(Jobs.id, JobApplications.jobId))
      .where(eq(Offers.status, "PENDING_APPROVAL"));
    for (const { offer, candidate, title } of offers) {
      const step = mineNext(offer.steps, offer.createdBy);
      if (!step) continue;
      const c = await openOffer(offer);
      out.push({ id: offer.id, kind: "OFFER", title: `Offer: ${candidate.name}`, detail: `${title} · GHS ${c.basic} basic${offer.inBand ? "" : " (outside the band)"}`, href: `/recruitment/candidates/${offer.applicationId}`, at: offer.createdAt.toISOString() });
    }
  }
  const ivs = await dbClient.db
    .select({ iv: Interviews, candidate: JobApplications.candidate })
    .from(Interviews)
    .innerJoin(JobApplications, eq(JobApplications.id, Interviews.applicationId))
    .where(and(sql`${Interviews.panel} @> ${JSON.stringify([uid])}::jsonb`, sql`${Interviews.status} <> 'CANCELLED'`, sql`${Interviews.at} < now()`));
  if (ivs.length) {
    const done = new Set((await dbClient.db.select({ id: Scorecards.interviewId }).from(Scorecards).where(and(eq(Scorecards.interviewer, uid), inArray(Scorecards.interviewId, ivs.map((i) => i.iv.id))))).map((s) => s.id));
    for (const { iv, candidate } of ivs) if (!done.has(iv.id)) out.push({ id: iv.id, kind: "SCORECARD", title: `Scorecard: ${candidate.name}`, detail: "Submit your scores before you see the others'", href: `/recruitment/candidates/${iv.applicationId}`, at: iv.at.toISOString() });
  }
  return out;
}
