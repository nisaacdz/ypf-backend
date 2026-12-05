/**
 * Employee relations and safeguarding (People release 5).
 *
 *  · Speak up: anyone on staff can raise a grievance or safeguarding concern,
 *    anonymously if they want. They get a private follow-up code (kept only as
 *    a blind index) to check progress. Safeguarding is answered within 24 hours.
 *  · Who sees a case: the HR Manager every case; the Executive Director
 *    safeguarding; anyone else with case rights only when the HR Manager puts
 *    them on the case team, or with live break-glass access. The person a case
 *    is about, and whoever raised it, can never be on its team.
 *  · Break-glass: the HR Manager, then the Executive Director, each with their
 *    PIN; access ends on its own after 72 hours and the board is told.
 *  · Everything about who and what is encrypted. Changes to a case need the PIN.
 */
import { randomInt } from "crypto";
import { desc, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import { getPeopleUrl } from "@/shared/utils/appUrls";
import { activeRoleHolders, getFieldEncryptor, nextDocumentNumber, recordAuditEvent, systemActor, type Actor, type RequestContext, type SessionAuthState } from "@/modules/core/public";
import { Employees, ErCases, type CaseAccessRequest } from "../db/schema";
import { addDays, todayIso } from "../domain/ghanaLeave";
import { HrRoles } from "../policies";
import { mail } from "./hiring";
import { hasRole, namesOf, needPin, needStaff, type Viewer } from "./records";

export const CASE_ACCESS_HOURS = 72;
const CTX = { content: "hr.er_cases.content", code: "hr.er_cases.follow_up" } as const;
const KINDS = ["DISCIPLINARY", "GRIEVANCE", "SAFEGUARDING"] as const;
const STATUSES = ["OPEN", "INVESTIGATING", "HEARING", "OUTCOME", "APPEAL", "CLOSED"] as const;
const WORDS = ["MANGO", "BAOBAB", "KENTE", "VOLTA", "ADINKRA", "SHEA", "COCOA", "ASHANTI", "KOLA", "OBAA"];

type CaseRow = typeof ErCases.$inferSelect;
type Content = { subjectName: string | null; summary: string; timeline: { at: string; by: string; text: string; private: boolean }[]; outcome: string | null };

const seal = (c: Content) => getFieldEncryptor().encrypt(JSON.stringify(c), CTX.content);
const open = async (row: CaseRow) => JSON.parse(await getFieldEncryptor().decrypt(row.contentEnc, CTX.content)) as Content;
const codeIndex = (code: string) => getFieldEncryptor().blindIndex(code, CTX.code, (s) => s.trim().toUpperCase());

const live = (a: CaseAccessRequest, uid: string) => a.requestedBy === uid && a.status === "APPROVED" && !!a.expiresAt && a.expiresAt > new Date().toISOString();

function access(v: Viewer, c: CaseRow) {
  if (!v.cases) return false;
  return hasRole(v, HrRoles.MANAGER) || (hasRole(v, HrRoles.EXECUTIVE) && c.kind === "SAFEGUARDING") || c.team.includes(v.constituentId) || c.access.some((a) => live(a, v.constituentId));
}

async function subjectLogin(c: CaseRow) {
  if (!c.subjectEmployeeId) return null;
  const [e] = await dbClient.db.select({ id: Employees.constituentId }).from(Employees).where(eq(Employees.id, c.subjectEmployeeId));
  return e?.id ?? null;
}

/** Approved access ends on its own; nothing to remember to revoke. */
async function expire(rows: CaseRow[]) {
  const now = new Date().toISOString();
  for (const c of rows) {
    if (!c.access.some((a) => a.status === "APPROVED" && a.expiresAt && a.expiresAt <= now)) continue;
    c.access = c.access.map((a) => (a.status === "APPROVED" && a.expiresAt && a.expiresAt <= now ? { ...a, status: "WITHDRAWN" as const } : a));
    await dbClient.db.update(ErCases).set({ access: c.access }).where(eq(ErCases.id, c.id));
  }
}

async function emailsOf(ids: string[]) {
  if (!ids.length) return [];
  return (await dbClient.db.select({ email: Constituents.email }).from(Constituents).where(inArray(Constituents.id, ids))).map((r) => r.email).filter((e): e is string => !!e);
}
/** Tells people a case needs them, without any detail in the email. */
async function tell(roles: string[], subject: string, line: string, exclude?: string) {
  const ids = (await Promise.all(roles.map((r) => activeRoleHolders(r)))).flat().filter((id) => id !== exclude);
  for (const to of await emailsOf([...new Set(ids)])) mail(to, subject, [line, `Open YPF People to see it: ${getPeopleUrl()}/cases`, "No details are sent by email."]);
}

async function view(v: Viewer, c: CaseRow) {
  const see = access(v, c);
  const approver = v.breakGlass;
  const requests = c.access.filter((a) => approver || a.requestedBy === v.constituentId);
  const base = {
    id: c.id,
    number: c.number,
    kind: c.kind as (typeof KINDS)[number],
    anonymous: c.anonymous,
    severity: c.severity as "LOW" | "MEDIUM" | "HIGH",
    status: c.status as (typeof STATUSES)[number],
    respondBy: c.respondBy,
    owner: c.owner,
    openedAt: c.openedAt.toISOString(),
    access: requests,
    canWork: see,
    canManageTeam: hasRole(v, HrRoles.MANAGER),
  };
  if (!see) return { ...base, locked: true, subjectName: null, subjectEmployeeId: null, reportedBy: null, followUpCode: null, summary: "", timeline: [], outcome: null, team: [] as string[] };
  const content = await open(c);
  return { ...base, locked: false, subjectName: content.subjectName, subjectEmployeeId: c.subjectEmployeeId, reportedBy: c.anonymous ? null : c.reportedBy, followUpCode: null, summary: content.summary, timeline: content.timeline, outcome: content.outcome, team: c.team };
}

export async function cases(v: Viewer) {
  needStaff(v);
  if (!v.cases && !v.breakGlass) throw new ApiError("You don't have permission to do that.", 403, "FORBIDDEN");
  const rows = await dbClient.db.select().from(ErCases).orderBy(desc(ErCases.openedAt));
  await expire(rows);
  const views = await Promise.all(rows.map((c) => view(v, c)));
  const ids = rows.flatMap((c) => [c.owner, ...c.team, ...c.access.flatMap((a) => [a.requestedBy, ...a.decisions.map((d) => d.by)])]);
  for (const x of views) for (const t of x.timeline) ids.push(t.by);
  return { rows: views, names: Object.fromEntries(await namesOf(ids.filter((x) => x && x !== "Anonymous"))) };
}

async function nextNumber(tx: Parameters<Parameters<typeof dbClient.db.transaction>[0]>[0]) {
  return (await nextDocumentNumber(tx, { docType: "ER", scope: "GH", period: todayIso().slice(0, 4), width: 3 })).number;
}
async function hrOwner() {
  return (await activeRoleHolders(HrRoles.MANAGER))[0] ?? null;
}

export async function speakUp(v: Viewer, input: { kind: "GRIEVANCE" | "SAFEGUARDING"; summary: string; anonymous: boolean; about: string }, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!["GRIEVANCE", "SAFEGUARDING"].includes(input.kind)) throw new ApiError("Choose what kind of concern it is", 422);
  if (input.summary.trim().length < 20) throw new ApiError("Tell us a little more so we can act on it", 422);
  const urgent = input.kind === "SAFEGUARDING";
  const owner = await hrOwner();
  const code = `${WORDS[randomInt(WORDS.length)]}-${randomInt(100000, 1000000)}`;
  const now = new Date().toISOString();
  const by = input.anonymous ? "Anonymous" : v.constituentId;
  const row = await dbClient.db.transaction(async (tx) => {
    const [c] = await tx
      .insert(ErCases)
      .values({
        number: await nextNumber(tx),
        kind: input.kind,
        reportedBy: input.anonymous ? null : v.constituentId,
        anonymous: input.anonymous,
        followUpBidx: codeIndex(code),
        contentEnc: await seal({ subjectName: input.about.trim() || null, summary: input.summary.trim(), timeline: [{ at: now, by, text: "Reported through Speak up", private: false }], outcome: null }),
        severity: urgent ? "HIGH" : "MEDIUM",
        respondBy: addDays(todayIso(), urgent ? 1 : 5),
        owner,
      })
      .returning();
    // An anonymous report records no person in the audit log either.
    await recordAuditEvent(tx, { actor: input.anonymous ? systemActor("hr.speak-up") : actor, module: "hr", action: "case.reported", resource: { type: "hr_case", id: c.id }, after: { kind: c.kind, anonymous: input.anonymous }, request: input.anonymous ? undefined : request });
    return c;
  });
  void tell([HrRoles.MANAGER, ...(urgent ? [HrRoles.EXECUTIVE] : [])], urgent ? "Safeguarding concern: respond within 24 hours" : "A new concern has been raised", `Case ${row.number} was raised through Speak up.`);
  return { code, number: row.number };
}

export async function followUp(v: Viewer, code: string) {
  needStaff(v);
  if (!/^[A-Za-z]{3,10}-\d{4,6}$/.test(code.trim())) throw new ApiError("No concern with that code", 404);
  const [c] = await dbClient.db.select().from(ErCases).where(eq(ErCases.followUpBidx, codeIndex(code)));
  if (!c) throw new ApiError("No concern with that code", 404);
  const content = await open(c);
  return { number: c.number, status: c.status, updates: content.timeline.filter((t) => !t.private).map((t) => ({ at: t.at, text: t.text })) };
}

export async function openCase(v: Viewer, input: { kind: (typeof KINDS)[number]; subjectEmployeeId: string | null; summary: string; severity: "LOW" | "MEDIUM" | "HIGH" }, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager opens cases", 403, "FORBIDDEN");
  if (!KINDS.includes(input.kind) || !["LOW", "MEDIUM", "HIGH"].includes(input.severity)) throw new ApiError("Choose the kind and how serious it is", 422);
  if (input.summary.trim().length < 10) throw new ApiError("Describe the case", 422);
  let subjectName: string | null = null;
  if (input.subjectEmployeeId) {
    const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, input.subjectEmployeeId));
    if (!e) throw new ApiError("Choose who it's about", 422);
    if (e.constituentId === v.constituentId) throw new ApiError("A case about you is opened by someone else", 403, "CONFLICT_OF_INTEREST");
    subjectName = e.name;
  }
  return dbClient.db.transaction(async (tx) => {
    const [c] = await tx
      .insert(ErCases)
      .values({
        number: await nextNumber(tx),
        kind: input.kind,
        subjectEmployeeId: input.subjectEmployeeId,
        reportedBy: v.constituentId,
        contentEnc: await seal({ subjectName, summary: input.summary.trim(), timeline: [{ at: new Date().toISOString(), by: v.constituentId, text: "Case opened", private: true }], outcome: null }),
        severity: input.severity,
        respondBy: addDays(todayIso(), input.kind === "SAFEGUARDING" ? 1 : 5),
        owner: v.constituentId,
      })
      .returning({ id: ErCases.id, number: ErCases.number });
    await recordAuditEvent(tx, { actor, module: "hr", action: "case.opened", resource: { type: "hr_case", id: c.id }, after: { kind: input.kind }, request });
    return c;
  });
}

async function loadCase(id: string) {
  const [c] = await dbClient.db.select().from(ErCases).where(eq(ErCases.id, id));
  if (!c) throw new ApiError("Not found", 404);
  await expire([c]);
  return c;
}

export async function updateCase(v: Viewer, id: string, input: { status: (typeof STATUSES)[number]; note: string; private: boolean; outcome?: string }, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needStaff(v);
  const c = await loadCase(id);
  if (!access(v, c)) throw new ApiError("You're not on this case's team. Ask for access first.", 403, "CASE_RESTRICTED");
  if (!STATUSES.includes(input.status)) throw new ApiError("Choose a stage", 422);
  if (c.status === "CLOSED" && input.status === "CLOSED") throw new ApiError("This case is closed", 409);
  if (input.note.trim().length < 5) throw new ApiError("Add a note", 422);
  const content = await open(c);
  const outcome = input.outcome?.trim() || content.outcome;
  if (input.status === "CLOSED" && !outcome) throw new ApiError("Record the outcome before closing", 422);
  needPin(auth, "Enter your approval PIN to update this case.");
  content.outcome = outcome ?? null;
  content.timeline = [{ at: new Date().toISOString(), by: v.constituentId, text: input.note.trim(), private: input.private }, ...content.timeline];
  await dbClient.db.update(ErCases).set({ status: input.status, contentEnc: await seal(content), closedAt: input.status === "CLOSED" ? new Date() : null }).where(eq(ErCases.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "case.updated", resource: { type: "hr_case", id }, after: { status: input.status }, request });
}

/** People the HR Manager can put on a case team: anyone holding case rights except the HR Manager. */
export async function caseWorkers(v: Viewer) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager names case teams", 403, "FORBIDDEN");
  const managers = new Set(await activeRoleHolders(HrRoles.MANAGER));
  const ids = [...new Set([...(await activeRoleHolders(HrRoles.OFFICER)), ...(await activeRoleHolders(HrRoles.EXECUTIVE))])].filter((id) => !managers.has(id));
  if (!ids.length) return [];
  const [names, emps] = await Promise.all([namesOf(ids), dbClient.db.select({ id: Employees.constituentId, title: Employees.title }).from(Employees).where(inArray(Employees.constituentId, ids))]);
  const title = new Map(emps.map((e) => [e.id, e.title]));
  return ids.map((id) => ({ constituentId: id, name: names.get(id) ?? "", title: title.get(id) ?? "" })).sort((a, b) => a.name.localeCompare(b.name));
}

export async function setCaseTeam(v: Viewer, id: string, team: string[], reason: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager names case teams", 403, "FORBIDDEN");
  if (reason.trim().length < 5) throw new ApiError("Say why", 422);
  const c = await loadCase(id);
  const managers = new Set(await activeRoleHolders(HrRoles.MANAGER));
  const allowed = new Set((await caseWorkers(v)).map((w) => w.constituentId));
  const next = [...new Set(team)].filter((m) => !managers.has(m));
  const subject = await subjectLogin(c);
  const names = await namesOf(next);
  for (const m of next) {
    if (!allowed.has(m)) throw new ApiError(`${names.get(m) ?? "Someone"} can't work on cases`, 422, "NOT_CASE_WORKER");
    if (subject === m) throw new ApiError(`${names.get(m)} is the person this case is about`, 422, "CONFLICT_OF_INTEREST");
    if (!c.anonymous && c.reportedBy === m) throw new ApiError(`${names.get(m)} raised this case`, 422, "CONFLICT_OF_INTEREST");
  }
  const added = next.filter((m) => !c.team.includes(m));
  const removed = c.team.filter((m) => !next.includes(m));
  if (!added.length && !removed.length) throw new ApiError("Nothing changed", 422);
  needPin(auth, "Enter your approval PIN to change the case team.");
  await dbClient.db.update(ErCases).set({ team: next }).where(eq(ErCases.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "case.team_changed", resource: { type: "hr_case", id }, after: { added, removed }, reason: reason.trim(), request });
  for (const to of await emailsOf(added)) mail(to, `You've been added to case ${c.number}`, ["The HR Manager has added you to a case team.", `Open YPF People to see it: ${getPeopleUrl()}/cases`]);
}

export async function requestCaseAccess(v: Viewer, id: string, reason: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!v.cases) throw new ApiError("You don't have permission to do that.", 403, "FORBIDDEN");
  const c = await loadCase(id);
  if (access(v, c)) throw new ApiError("You can already see this case", 409);
  // There's only one Executive Director, who can't approve their own access.
  if (hasRole(v, HrRoles.EXECUTIVE)) throw new ApiError("Disciplinary and grievance cases stay with HR. Ask the HR Manager to add you to the case team.", 422, "ASK_FOR_TEAM");
  if (!c.anonymous && c.reportedBy === v.constituentId) throw new ApiError("You raised this case, so you can't work on it", 422, "CONFLICT_OF_INTEREST");
  if ((await subjectLogin(c)) === v.constituentId) throw new ApiError("This case is about you", 422, "CONFLICT_OF_INTEREST");
  if (c.access.some((a) => a.requestedBy === v.constituentId && (a.status === "WAITING_HR" || a.status === "WAITING_ED"))) throw new ApiError("You've already asked; it's waiting for approval", 409);
  if (reason.trim().length < 10) throw new ApiError("Say why you need to see this case (at least 10 characters)", 422);
  const req: CaseAccessRequest = { id: crypto.randomUUID(), requestedBy: v.constituentId, reason: reason.trim(), at: new Date().toISOString(), status: "WAITING_HR", decisions: [], expiresAt: null };
  await dbClient.db.update(ErCases).set({ access: [req, ...c.access] }).where(eq(ErCases.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "case.access_requested", resource: { type: "hr_case", id }, reason: reason.trim(), request });
  void tell([HrRoles.MANAGER], `Access to case ${c.number} requested`, "Someone has asked for break-glass access to a case. You decide first, then the Executive Director.", v.constituentId);
}

export async function decideCaseAccess(v: Viewer, caseId: string, requestId: string, approve: boolean, comment: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  needStaff(v);
  if (!v.breakGlass) throw new ApiError("You don't have permission to do that.", 403, "FORBIDDEN");
  const c = await loadCase(caseId);
  const r = c.access.find((a) => a.id === requestId);
  if (!r) throw new ApiError("Not found", 404);
  const step = r.status === "WAITING_HR" ? "HR" : r.status === "WAITING_ED" ? "ED" : null;
  if (!step) throw new ApiError("This request has already been decided", 409);
  if (r.requestedBy === v.constituentId) throw new ApiError("You can't approve your own access", 403, "SOD_SELF_APPROVAL");
  if (step === "HR" && !hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager decides this first", 403, "WRONG_STEP");
  if (step === "ED" && !hasRole(v, HrRoles.EXECUTIVE)) throw new ApiError("Waiting for the Executive Director", 403, "WRONG_STEP");
  if (r.decisions.some((x) => x.by === v.constituentId)) throw new ApiError("You've already decided this request", 403, "SOD_PRIOR_ACTOR");
  if (!approve && comment.trim().length < 5) throw new ApiError("Say why you're declining", 422);
  needPin(auth, "Enter your approval PIN to decide on case access.");
  const decided: CaseAccessRequest = {
    ...r,
    decisions: [...r.decisions, { by: v.constituentId, at: new Date().toISOString(), step, approved: approve, comment: comment.trim() || null }],
    status: !approve ? "DECLINED" : step === "HR" ? "WAITING_ED" : "APPROVED",
    expiresAt: approve && step === "ED" ? new Date(Date.now() + CASE_ACCESS_HOURS * 3_600_000).toISOString() : null,
  };
  await dbClient.db.update(ErCases).set({ access: c.access.map((a) => (a.id === requestId ? decided : a)) }).where(eq(ErCases.id, caseId));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: approve ? "case.access_approved" : "case.access_declined", resource: { type: "hr_case", id: caseId }, after: { requestId, step, status: decided.status }, reason: comment.trim() || undefined, request });
  if (decided.status === "WAITING_ED") void tell([HrRoles.EXECUTIVE], `Approve access to case ${c.number}?`, "The HR Manager has approved a break-glass request. It needs your decision.");
  if (decided.status === "APPROVED") void tell(["core.board_member"], `Break-glass access granted to case ${c.number}`, `Access was granted for ${CASE_ACCESS_HOURS} hours, approved by the HR Manager and the Executive Director. This is reported to the board every time.`);
}

export async function withdrawCaseAccess(v: Viewer, caseId: string, requestId: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const c = await loadCase(caseId);
  const r = c.access.find((a) => a.id === requestId);
  if (!r || r.requestedBy !== v.constituentId) throw new ApiError("Not found", 404);
  if (r.status !== "WAITING_HR" && r.status !== "WAITING_ED" && r.status !== "APPROVED") throw new ApiError("Nothing to withdraw", 409);
  const now = new Date().toISOString();
  await dbClient.db.update(ErCases).set({ access: c.access.map((a) => (a.id === requestId ? { ...a, status: "WITHDRAWN" as const, expiresAt: a.expiresAt && a.expiresAt > now ? now : a.expiresAt } : a)) }).where(eq(ErCases.id, caseId));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "case.access_withdrawn", resource: { type: "hr_case", id: caseId }, after: { requestId }, request });
}

/** For the board summary: open cases by kind, overdue, closed this year, break-glass grants in 90 days. No names or details. */
export async function caseCounts() {
  const rows = await dbClient.db.select({ kind: ErCases.kind, status: ErCases.status, respondBy: ErCases.respondBy, openedAt: ErCases.openedAt, closedAt: ErCases.closedAt, access: ErCases.access }).from(ErCases);
  const t = todayIso();
  const yearAgo = addDays(t, -365);
  const since90 = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const openRows = rows.filter((r) => r.status !== "CLOSED");
  return {
    open: KINDS.map((kind) => ({ kind, count: openRows.filter((r) => r.kind === kind).length })),
    overdue: openRows.filter((r) => r.respondBy < t).length,
    closed12m: rows.filter((r) => r.status === "CLOSED" && (r.closedAt?.toISOString().slice(0, 10) ?? "") >= yearAgo).length,
    breakGlass90d: rows.reduce((n, r) => n + r.access.filter((a) => a.decisions.some((d) => d.step === "ED" && d.approved && d.at >= since90)).length, 0),
  };
}
