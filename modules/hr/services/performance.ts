/**
 * Performance (People release 5): goals, review cycles and reviews, kudos and
 * improvement plans.
 *
 *  · Goals: set by the person or their manager (or HR); updated by the person
 *    or their manager.
 *  · Reviews: HR opens a cycle, which creates a review for everyone working
 *    now. The person writes their self-review, then their manager; the HR
 *    Manager calibrates the final rating; the person reads and acknowledges.
 *    Written words are encrypted; only the person, their manager and HR (and
 *    the executive) read them.
 *  · Review drafting is advice from the person's own goals and kudos; the
 *    manager edits and owns it. It can be switched off in Settings → GTAI.
 *  · Improvement plans: started by HR or the manager, with milestones; the HR
 *    Manager records the outcome. The reason and outcome are encrypted.
 */
import { and, desc, eq, inArray, ne, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { getFieldEncryptor, recordAuditEvent, type Actor, type RequestContext } from "@/modules/core/public";
import { Employees, Goals, Kudos, Pips, ReviewCycles, Reviews, type PipMilestone } from "../db/schema";
import { addDays, todayIso } from "../domain/ghanaLeave";
import { HrRoles } from "../policies";
import { getSettings, hasRole, namesOf, needStaff, type Viewer } from "./records";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CTX = { review: "hr.reviews.content", pip: "hr.pips.text" } as const;
const seal = (v: unknown, ctx: string) => getFieldEncryptor().encrypt(JSON.stringify(v), ctx);
const unseal = async <T>(env: string | null, ctx: string): Promise<T | null> => (env ? (JSON.parse(await getFieldEncryptor().decrypt(env, ctx)) as T) : null);

const isHR = (v: Viewer) => hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER);
/** Sees everyone's goals and reviews (the UMS super admin views them read-only). */
const leadership = (v: Viewer) => isHR(v) || hasRole(v, HrRoles.EXECUTIVE) || v.viewAll;

async function employee(id: string) {
  const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, id));
  if (!e) throw new ApiError("Not found", 404);
  return e;
}
async function teamIds(v: Viewer) {
  if (!v.employeeId) return [];
  return (await dbClient.db.select({ id: Employees.id }).from(Employees).where(eq(Employees.managerId, v.employeeId))).map((e) => e.id);
}
async function nameMap(ids: string[]) {
  const want = [...new Set(ids)];
  if (!want.length) return new Map<string, string>();
  return new Map((await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees).where(inArray(Employees.id, want))).map((e) => [e.id, e.name]));
}

// ─── Goals ──────────────────────────────────────────────────────────────────

export async function goals(v: Viewer, scope: "mine" | "team" | "all") {
  needStaff(v);
  if (scope === "all" && !leadership(v)) throw new ApiError("Only HR and leadership see everyone's goals", 403, "FORBIDDEN");
  const ids = scope === "mine" ? (v.employeeId ? [v.employeeId] : []) : scope === "team" ? await teamIds(v) : null;
  if (ids && !ids.length) return { rows: [], names: {} };
  const rows = await dbClient.db.select().from(Goals).where(ids ? inArray(Goals.employeeId, ids) : undefined).orderBy(Goals.due);
  const names = await nameMap(rows.map((g) => g.employeeId));
  return {
    rows: rows.map((g) => ({
      id: g.id,
      employeeId: g.employeeId,
      employeeName: names.get(g.employeeId) ?? "",
      title: g.title,
      measure: g.measure,
      due: g.due,
      progress: g.progress,
      status: g.status as "ON_TRACK" | "AT_RISK" | "DONE",
      supports: g.supports,
      updates: g.updates,
    })),
    names: Object.fromEntries(await namesOf(rows.flatMap((g) => g.updates.map((u) => u.by)))),
  };
}

export async function saveGoal(v: Viewer, input: { id?: string; employeeId?: string; title: string; measure: string; due: string; supports: string | null }, actor: Actor, request?: RequestContext) {
  needStaff(v);
  let target = input.employeeId ?? v.employeeId;
  if (input.id) {
    const [g] = await dbClient.db.select().from(Goals).where(eq(Goals.id, input.id));
    if (!g) throw new ApiError("Goal not found", 404);
    target = g.employeeId;
  }
  if (!target) throw new ApiError("You don't have an employee record", 404);
  const e = await employee(target);
  if (e.id !== v.employeeId && e.managerId !== v.employeeId && !isHR(v)) throw new ApiError("You and your manager set your goals", 403, "FORBIDDEN");
  if (input.title.trim().length < 5 || input.measure.trim().length < 3) throw new ApiError("Say what the goal is and how you'll know it's done", 422);
  if (!DATE.test(input.due)) throw new ApiError("Choose a due date", 422);
  const values = { title: input.title.trim(), measure: input.measure.trim(), due: input.due, supports: input.supports?.trim() || null };
  let id = input.id;
  if (id) await dbClient.db.update(Goals).set(values).where(eq(Goals.id, id));
  else id = (await dbClient.db.insert(Goals).values({ ...values, employeeId: e.id, createdBy: v.constituentId }).returning({ id: Goals.id }))[0].id;
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: input.id ? "goal.updated" : "goal.created", resource: { type: "hr_goal", id }, metadata: { employeeId: e.id }, request });
  return { id };
}

export async function updateGoal(v: Viewer, id: string, progress: number, note: string, status: "ON_TRACK" | "AT_RISK" | "DONE", actor: Actor, request?: RequestContext) {
  needStaff(v);
  const [g] = await dbClient.db.select().from(Goals).where(eq(Goals.id, id));
  if (!g) throw new ApiError("Goal not found", 404);
  const e = await employee(g.employeeId);
  if (e.id !== v.employeeId && e.managerId !== v.employeeId) throw new ApiError("Only they or their manager update it", 403, "FORBIDDEN");
  if (!Number.isFinite(progress)) throw new ApiError("Enter the progress", 422);
  const p = Math.max(0, Math.min(100, Math.round(progress)));
  const next = p >= 100 ? "DONE" : status === "DONE" ? "ON_TRACK" : status;
  await dbClient.db
    .update(Goals)
    .set({ progress: p, status: next, updates: [{ at: new Date().toISOString(), by: v.constituentId, progress: p, note: note.trim().slice(0, 1000) }, ...g.updates].slice(0, 100) })
    .where(eq(Goals.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "goal.progress", resource: { type: "hr_goal", id }, after: { progress: p, status: next }, request });
}

// ─── Review cycles and reviews ──────────────────────────────────────────────

type ReviewContent = {
  self: { highlights: string; challenges: string; rating: number; submittedAt: string } | null;
  manager: { strengths: string; growth: string; rating: number; submittedAt: string } | null;
  peers: { by: string; note: string; at: string }[];
};

const cycleView = (c: typeof ReviewCycles.$inferSelect) => ({ id: c.id, name: c.name, kind: c.kind as "ANNUAL" | "MID_YEAR" | "PROBATION", opens: c.opens, selfDue: c.selfDue, managerDue: c.managerDue, status: c.status as "OPEN" | "CALIBRATION" | "CLOSED" });

async function reviewView(r: typeof Reviews.$inferSelect, v: Viewer, names: Map<string, string>) {
  const own = r.employeeId === v.employeeId;
  const isManager = !!v.employeeId && r.managerId === v.employeeId;
  const readAll = isManager || leadership(v);
  const c = (await unseal<ReviewContent>(r.contentEnc, CTX.review)) ?? { self: null, manager: null, peers: [] };
  // The person reads their manager's words once the review is calibrated.
  const showManager = readAll || (own && r.status === "DONE");
  return {
    id: r.id,
    cycleId: r.cycleId,
    employeeId: r.employeeId,
    employeeName: names.get(r.employeeId) ?? "",
    managerId: r.managerId,
    self: own || readAll ? c.self : null,
    manager: showManager ? c.manager : null,
    peers: readAll ? c.peers : [],
    calibrated: own && r.status !== "DONE" ? null : r.calibrated,
    status: r.status as "SELF" | "MANAGER" | "CALIBRATION" | "DONE",
    acknowledgedAt: r.acknowledgedAt?.toISOString() ?? null,
  };
}

export async function reviews(v: Viewer, scope: "mine" | "team" | "all") {
  needStaff(v);
  if (scope === "all" && !leadership(v)) throw new ApiError("Only HR and leadership see all reviews", 403, "FORBIDDEN");
  const cycles = await dbClient.db.select().from(ReviewCycles).orderBy(desc(ReviewCycles.opens));
  const where =
    scope === "mine" ? (v.employeeId ? eq(Reviews.employeeId, v.employeeId) : null) : scope === "team" ? (v.employeeId ? eq(Reviews.managerId, v.employeeId) : null) : undefined;
  const rows = where === null ? [] : await dbClient.db.select().from(Reviews).where(where);
  const names = await nameMap(rows.flatMap((r) => [r.employeeId, r.managerId ?? r.employeeId]));
  return { cycles: cycles.map(cycleView), reviews: await Promise.all(rows.map((r) => reviewView(r, v, names))) };
}

/** HR opens a cycle: a review for everyone working now (not starters yet to begin), with their current manager. */
export async function openCycle(v: Viewer, input: { name: string; kind: "ANNUAL" | "MID_YEAR" | "PROBATION"; selfDue: string; managerDue: string }, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER)) throw new ApiError("HR opens review cycles", 403, "FORBIDDEN");
  if (input.name.trim().length < 3) throw new ApiError("Name the cycle, e.g. 2026 annual review", 422);
  if (!DATE.test(input.selfDue) || !DATE.test(input.managerDue) || input.selfDue < todayIso() || input.managerDue < input.selfDue) throw new ApiError("Self-reviews are due first, then managers', both in the future", 422);
  return dbClient.db.transaction(async (tx) => {
    const [open] = await tx.select({ id: ReviewCycles.id }).from(ReviewCycles).where(and(eq(ReviewCycles.kind, input.kind), ne(ReviewCycles.status, "CLOSED")));
    if (open) throw new ApiError("A cycle of this kind is still open. Close it first.", 409);
    const [c] = await tx.insert(ReviewCycles).values({ name: input.name.trim(), kind: input.kind, opens: todayIso(), selfDue: input.selfDue, managerDue: input.managerDue, createdBy: v.constituentId }).returning();
    const people = await tx.select({ id: Employees.id, managerId: Employees.managerId, probationEnd: Employees.probationEnd }).from(Employees).where(inArray(Employees.status, ["ACTIVE", "NOTICE", "ON_LEAVE"]));
    const who = input.kind === "PROBATION" ? people.filter((e) => e.probationEnd) : people;
    if (who.length) await tx.insert(Reviews).values(who.map((e) => ({ cycleId: c.id, employeeId: e.id, managerId: e.managerId })));
    await recordAuditEvent(tx, { actor, module: "hr", action: "review_cycle.opened", resource: { type: "hr_review_cycle", id: c.id }, after: { name: c.name, kind: c.kind, people: who.length }, request });
    return { id: c.id, people: who.length };
  });
}

export async function closeCycle(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager closes review cycles", 403, "FORBIDDEN");
  const [c] = await dbClient.db.select().from(ReviewCycles).where(eq(ReviewCycles.id, id));
  if (!c || c.status === "CLOSED") throw new ApiError("This cycle isn't open", 409);
  await dbClient.db.update(ReviewCycles).set({ status: "CLOSED" }).where(eq(ReviewCycles.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "review_cycle.closed", resource: { type: "hr_review_cycle", id }, request });
}

async function loadReview(id: string) {
  const [r] = await dbClient.db.select().from(Reviews).where(eq(Reviews.id, id));
  if (!r) throw new ApiError("Review not found", 404);
  const [c] = await dbClient.db.select({ status: ReviewCycles.status }).from(ReviewCycles).where(eq(ReviewCycles.id, r.cycleId));
  if (c?.status === "CLOSED") throw new ApiError("This review cycle is closed", 409);
  return { r, content: (await unseal<ReviewContent>(r.contentEnc, CTX.review)) ?? { self: null, manager: null, peers: [] } };
}

export async function submitSelfReview(v: Viewer, id: string, input: { highlights: string; challenges: string; rating: number }, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const { r, content } = await loadReview(id);
  if (r.employeeId !== v.employeeId) throw new ApiError("Not your review", 403, "FORBIDDEN");
  if (r.status !== "SELF") throw new ApiError("You've already sent your self-review", 409);
  if (input.highlights.trim().length < 20) throw new ApiError("Write a little more about your year", 422);
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) throw new ApiError("Choose a rating", 422);
  const self = { highlights: input.highlights.trim(), challenges: input.challenges.trim(), rating: input.rating, submittedAt: new Date().toISOString() };
  // No manager on record: it goes straight to HR for calibration.
  await dbClient.db.update(Reviews).set({ contentEnc: await seal({ ...content, self }, CTX.review), selfRating: input.rating, status: r.managerId ? "MANAGER" : "CALIBRATION", updatedAt: new Date() }).where(eq(Reviews.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "review.self_submitted", resource: { type: "hr_review", id }, request });
}

export async function submitManagerReview(v: Viewer, id: string, input: { strengths: string; growth: string; rating: number }, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const { r, content } = await loadReview(id);
  if (!v.employeeId || r.managerId !== v.employeeId) throw new ApiError("Their manager writes this", 403, "FORBIDDEN");
  if (r.status !== "MANAGER") throw new ApiError(r.status === "SELF" ? "Wait for their self-review first" : "You've already sent your part", 409);
  if (input.strengths.trim().length < 20 || input.growth.trim().length < 10) throw new ApiError("Give specific examples (a few sentences)", 422);
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) throw new ApiError("Choose a rating", 422);
  const manager = { strengths: input.strengths.trim(), growth: input.growth.trim(), rating: input.rating, submittedAt: new Date().toISOString() };
  await dbClient.db.update(Reviews).set({ contentEnc: await seal({ ...content, manager }, CTX.review), managerRating: input.rating, status: "CALIBRATION", updatedAt: new Date() }).where(eq(Reviews.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "review.manager_submitted", resource: { type: "hr_review", id }, request });
}

/** Advice for the manager from the person's goals and kudos; never saved, never sent to anyone. */
export async function draftReview(v: Viewer, id: string) {
  needStaff(v);
  const { r } = await loadReview(id);
  if (!v.employeeId || r.managerId !== v.employeeId) throw new ApiError("Their manager drafts this", 403, "FORBIDDEN");
  const g = (await getSettings()).gtai as { enabled: boolean; draftReviews: boolean };
  if (!g.enabled || !g.draftReviews) throw new ApiError("Review drafting is switched off in Settings → GTAI", 403, "GTAI_OFF");
  const [e] = await dbClient.db.select({ name: Employees.name }).from(Employees).where(eq(Employees.id, r.employeeId));
  const since = addDays(todayIso(), -365);
  const [gs, ks] = await Promise.all([
    dbClient.db.select().from(Goals).where(eq(Goals.employeeId, r.employeeId)),
    dbClient.db.select().from(Kudos).where(eq(Kudos.toId, r.employeeId)).orderBy(desc(Kudos.at)).limit(10),
  ]);
  const recent = gs.filter((x) => x.due >= since);
  const from = await namesOf(ks.map((k) => k.fromId));
  const first = (e?.name ?? "They").split(" ")[0];
  const strengths = [
    recent.filter((x) => x.status === "DONE" || x.progress >= 70).map((x) => `${x.title.toLowerCase()} (${x.progress}%)`).join("; "),
    ks.map((k) => `recognised for ${k.value.toLowerCase()}: "${k.message}"`).join(" "),
  ].filter(Boolean);
  const growth = recent.filter((x) => x.status === "AT_RISK").map((x) => x.title.toLowerCase());
  return {
    strengths: strengths.length ? `${first} made strong progress on ${strengths.join(". ")}.` : `${first}'s goals don't have updates yet. Add specific examples of what they delivered.`,
    growth: growth.length ? `Focus for next year: ${growth.join("; ")}. Agree what support would help.` : "Agree one or two areas to grow next year, with the support they need.",
    suggestedRating: recent.length ? Math.max(2, Math.min(5, Math.round(recent.reduce((a, x) => a + x.progress, 0) / recent.length / 20))) : 3,
    sources: [...recent.map((x) => `Goal: ${x.title} (${x.progress}%)`), ...ks.map((k) => `Kudos from ${from.get(k.fromId) ?? "a colleague"}`)],
    checks: ["Avoid words about personality (e.g. 'aggressive', 'emotional'); describe actions and results.", "Compare against the goals, not against colleagues."],
  };
}

export async function calibrate(v: Viewer, id: string, rating: number, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager calibrates ratings", 403, "FORBIDDEN");
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new ApiError("Choose a rating", 422);
  const { r } = await loadReview(id);
  if (r.status !== "CALIBRATION") throw new ApiError("Not ready for calibration", 409);
  if (r.employeeId === v.employeeId) throw new ApiError("Someone else calibrates your own review", 403, "SOD_SELF");
  await dbClient.db.update(Reviews).set({ calibrated: rating, status: "DONE", updatedAt: new Date() }).where(eq(Reviews.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "review.calibrated", resource: { type: "hr_review", id }, after: { rating, managerRating: r.managerRating }, request });
}

export async function acknowledgeReview(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const [r] = await dbClient.db.select().from(Reviews).where(eq(Reviews.id, id));
  if (!r || r.employeeId !== v.employeeId) throw new ApiError("Not your review", 403, "FORBIDDEN");
  if (r.status !== "DONE") throw new ApiError("Your review isn't finished yet", 409);
  if (r.acknowledgedAt) return;
  await dbClient.db.update(Reviews).set({ acknowledgedAt: new Date() }).where(eq(Reviews.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "review.acknowledged", resource: { type: "hr_review", id }, request });
}

// ─── Kudos ──────────────────────────────────────────────────────────────────

export async function kudos(v: Viewer) {
  needStaff(v);
  const rows = await dbClient.db.select().from(Kudos).orderBy(desc(Kudos.at)).limit(200);
  const to = await nameMap(rows.map((k) => k.toId));
  return {
    rows: rows.map((k) => ({ id: k.id, from: k.fromId, toId: k.toId, toName: to.get(k.toId) ?? "", value: k.value, message: k.message, at: k.at.toISOString() })),
    names: Object.fromEntries(await namesOf(rows.map((k) => k.fromId))),
  };
}

export async function giveKudos(v: Viewer, toId: string, value: string, message: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, toId));
  if (!e || e.status === "TERMINATED") throw new ApiError("Choose someone", 422);
  if (e.id === v.employeeId || e.constituentId === v.constituentId) throw new ApiError("Kudos are for colleagues", 422);
  if (message.trim().length < 10) throw new ApiError("Say what they did", 422);
  if (!value.trim()) throw new ApiError("Choose a value", 422);
  const [k] = await dbClient.db.insert(Kudos).values({ fromId: v.constituentId, toId, value: value.trim().slice(0, 60), message: message.trim().slice(0, 500) }).returning({ id: Kudos.id });
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "kudos.given", resource: { type: "hr_kudos", id: k.id }, metadata: { toId }, request });
}

// ─── Improvement plans ──────────────────────────────────────────────────────

async function pipViews(rows: (typeof Pips.$inferSelect)[], v: Viewer) {
  const names = await nameMap(rows.map((p) => p.employeeId));
  return Promise.all(
    rows.map(async (p) => ({
      id: p.id,
      employeeId: p.employeeId,
      employeeName: names.get(p.employeeId) ?? "",
      managerId: p.managerId,
      reason: (await unseal<string>(p.reasonEnc, CTX.pip)) ?? "",
      outcome: isHR(v) || p.managerId === v.employeeId ? await unseal<string>(p.outcomeEnc, CTX.pip) : null,
      start: p.start,
      end: p.end,
      milestones: p.milestones,
      status: p.status as "ACTIVE" | "PASSED" | "NOT_MET",
      createdBy: p.createdBy,
    })),
  );
}

export async function pips(v: Viewer) {
  needStaff(v);
  const rows = isHR(v) || v.viewAll
    ? await dbClient.db.select().from(Pips).orderBy(desc(Pips.createdAt))
    : v.employeeId
      ? await dbClient.db.select().from(Pips).where(or(eq(Pips.employeeId, v.employeeId), eq(Pips.managerId, v.employeeId))).orderBy(desc(Pips.createdAt))
      : [];
  return { rows: await pipViews(rows, v), names: Object.fromEntries(await namesOf(rows.map((p) => p.createdBy))) };
}

export async function startPip(v: Viewer, input: { employeeId: string; reason: string; end: string; milestones: { text: string; due: string }[] }, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const e = await employee(input.employeeId);
  if (e.id === v.employeeId) throw new ApiError("You can't start a plan for yourself", 403, "SOD_SELF");
  if (!isHR(v) && e.managerId !== v.employeeId) throw new ApiError("Their manager or HR starts an improvement plan", 403, "FORBIDDEN");
  if (input.reason.trim().length < 20) throw new ApiError("Explain what needs to improve, with examples", 422);
  const ms = input.milestones.filter((m) => m.text.trim());
  if (!ms.length) throw new ApiError("Add at least one milestone", 422);
  if (!DATE.test(input.end) || input.end <= todayIso()) throw new ApiError("Choose an end date in the future", 422);
  if (ms.some((m) => !DATE.test(m.due) || m.due > input.end)) throw new ApiError("Each milestone needs a date before the plan ends", 422);
  const milestones: PipMilestone[] = ms.map((m) => ({ text: m.text.trim(), due: m.due, done: false }));
  try {
    const [p] = await dbClient.db.insert(Pips).values({ employeeId: e.id, managerId: e.managerId, reasonEnc: await seal(input.reason.trim(), CTX.pip), start: todayIso(), end: input.end, milestones, createdBy: v.constituentId }).returning({ id: Pips.id });
    await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "pip.started", resource: { type: "hr_pip", id: p.id }, metadata: { employeeId: e.id }, request });
    return { id: p.id };
  } catch (err) {
    if ((err as { code?: string }).code === "23505" || (err as { cause?: { code?: string } }).cause?.code === "23505") throw new ApiError("They already have an active plan", 409);
    throw err;
  }
}

export async function togglePipMilestone(v: Viewer, id: string, index: number, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const [p] = await dbClient.db.select().from(Pips).where(eq(Pips.id, id));
  if (!p || (p.managerId !== v.employeeId && !isHR(v))) throw new ApiError("Their manager or HR updates this", 403, "FORBIDDEN");
  if (p.status !== "ACTIVE") throw new ApiError("This plan has ended", 409);
  if (!p.milestones[index]) throw new ApiError("Not found", 404);
  const milestones = p.milestones.map((m, i) => (i === index ? { ...m, done: !m.done } : m));
  await dbClient.db.update(Pips).set({ milestones }).where(eq(Pips.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "pip.milestone", resource: { type: "hr_pip", id }, after: { index, done: milestones[index].done }, request });
}

export async function closePip(v: Viewer, id: string, passed: boolean, note: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER)) throw new ApiError("The HR Manager records the outcome", 403, "FORBIDDEN");
  if (note.trim().length < 10) throw new ApiError("Record the outcome", 422);
  const [p] = await dbClient.db.select().from(Pips).where(eq(Pips.id, id));
  if (!p || p.status !== "ACTIVE") throw new ApiError("Not active", 409);
  if (p.employeeId === v.employeeId) throw new ApiError("Someone else decides your own plan", 403, "SOD_SELF");
  const status = passed ? "PASSED" : "NOT_MET";
  await dbClient.db.update(Pips).set({ status, outcomeEnc: await seal(note.trim(), CTX.pip) }).where(eq(Pips.id, id));
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "pip.closed", resource: { type: "hr_pip", id }, after: { status }, request });
}
