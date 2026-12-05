/**
 * Staff surveys (People release 5).
 *
 *  · HR writes a survey; everyone on staff can answer once while it is open.
 *  · Answers are anonymous: what someone said (survey_responses) and the fact
 *    that they answered (survey_respondents) are stored in separate tables with
 *    nothing linking them, written in one transaction.
 *  · Results are for HR and leadership, and only once at least five people have
 *    answered, so no one can be singled out. Comments are grouped into themes.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type RequestContext } from "@/modules/core/public";
import { Employees, SurveyRespondents, SurveyResponses, Surveys, type SurveyQuestion } from "../db/schema";
import { todayIso } from "../domain/ghanaLeave";
import { HrRoles } from "../policies";
import { hasRole, needStaff, type Viewer } from "./records";

export const MIN_RESPONSES = 5;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
type SurveyRow = typeof Surveys.$inferSelect;

const statusOf = (s: SurveyRow, today = todayIso()) => (today < s.opens ? "DRAFT" : today > s.closes ? "CLOSED" : "OPEN") as "DRAFT" | "OPEN" | "CLOSED";
const seesResults = (v: Viewer) => hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER, HrRoles.EXECUTIVE) || v.viewAll;

export async function surveys(v: Viewer) {
  needStaff(v);
  const [rows, counts, mine] = await Promise.all([
    dbClient.db.select().from(Surveys).orderBy(desc(Surveys.opens), desc(Surveys.createdAt)),
    dbClient.db.select({ id: SurveyResponses.surveyId, n: sql<number>`count(*)::int` }).from(SurveyResponses).groupBy(SurveyResponses.surveyId),
    dbClient.db.select({ id: SurveyRespondents.surveyId }).from(SurveyRespondents).where(eq(SurveyRespondents.constituentId, v.constituentId)),
  ]);
  const n = new Map(counts.map((c) => [c.id, c.n]));
  const done = new Set(mine.map((m) => m.id));
  const today = todayIso();
  return rows
    .filter((s) => seesResults(v) || statusOf(s, today) !== "DRAFT")
    .map((s) => ({ id: s.id, title: s.title, intro: s.intro, questions: s.questions, opens: s.opens, closes: s.closes, status: statusOf(s, today), audience: s.audience, responded: done.has(s.id), responses: n.get(s.id) ?? 0 }));
}

function cleanAnswers(questions: SurveyQuestion[], answers: Record<string, unknown>) {
  const out: Record<string, number | string> = {};
  for (const q of questions) {
    const a = answers[q.id];
    if (a === undefined || a === null || a === "") continue;
    if (q.kind === "TEXT") {
      out[q.id] = String(a).trim().slice(0, 2000);
      continue;
    }
    const x = Number(a);
    const [lo, hi] = q.kind === "ENPS" ? [0, 10] : [1, 5];
    if (!Number.isInteger(x) || x < lo || x > hi) throw new ApiError(`Answer "${q.text}" from ${lo} to ${hi}`, 422);
    out[q.id] = x;
  }
  const missing = questions.filter((q) => q.kind !== "TEXT" && out[q.id] === undefined);
  if (missing.length) throw new ApiError("Answer every rating question (comments are optional)", 422);
  return out;
}

export async function answerSurvey(v: Viewer, id: string, answers: Record<string, unknown>) {
  needStaff(v);
  await dbClient.db.transaction(async (tx) => {
    const [s] = await tx.select().from(Surveys).where(eq(Surveys.id, id));
    if (!s || statusOf(s) !== "OPEN") throw new ApiError("This survey is closed", 409);
    const clean = cleanAnswers(s.questions, answers);
    const [first] = await tx.insert(SurveyRespondents).values({ surveyId: id, constituentId: v.constituentId }).onConflictDoNothing().returning({ id: SurveyRespondents.surveyId });
    if (!first) throw new ApiError("You've already answered. Thank you!", 409);
    await tx.insert(SurveyResponses).values({ surveyId: id, answers: clean });
  });
  // Deliberately no audit event naming the person: that would undo the anonymity.
}

const THEMES: [string, RegExp][] = [
  ["Equipment and tools", /laptop|printer|internet|wifi|equipment|tools|computer|data bundle/i],
  ["Workload and rest", /weekend|late|overtime|time off|tired|workload|leave|rest|notice/i],
  ["Transport and welfare", /transport|fuel|lunch|welfare|allowance|pay|salary/i],
  ["Growth and careers", /career|growth|promotion|training|learn|course/i],
  ["Communication and leadership", /communicat|meeting|leadership|manager|feedback|listen/i],
  ["Programmes", /mentorship|programme|program|students|youth|community/i],
];

export async function surveyResults(v: Viewer, id: string) {
  needStaff(v);
  if (!seesResults(v)) throw new ApiError("Results are for HR and leadership", 403, "FORBIDDEN");
  const [s] = await dbClient.db.select().from(Surveys).where(eq(Surveys.id, id));
  if (!s) throw new ApiError("Survey not found", 404);
  const rows = (await dbClient.db.select({ a: SurveyResponses.answers }).from(SurveyResponses).where(eq(SurveyResponses.surveyId, id))).map((r) => r.a);
  if (rows.length < MIN_RESPONSES) return { enough: false as const, responses: rows.length, audience: s.audience };
  const scale = s.questions
    .filter((q) => q.kind === "SCALE")
    .map((q) => {
      const vals = rows.map((r) => Number(r[q.id])).filter((x) => x > 0);
      return { id: q.id, text: q.text, avg: vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100 : 0, favourable: vals.length ? Math.round((vals.filter((x) => x >= 4).length / vals.length) * 100) : 0 };
    });
  const enpsQ = s.questions.find((q) => q.kind === "ENPS");
  const enps = enpsQ ? enpsOf(rows.map((r) => Number(r[enpsQ.id])).filter((x) => Number.isFinite(x))) : null;
  const comments = s.questions.filter((q) => q.kind === "TEXT").flatMap((q) => rows.map((r) => String(r[q.id] ?? "").trim()).filter(Boolean));
  const themes = THEMES.map(([name, re]) => {
    const hits = comments.filter((c) => re.test(c));
    return { name, count: hits.length, examples: hits.slice(0, 2) };
  })
    .filter((t) => t.count)
    .sort((a, b) => b.count - a.count);
  return { enough: true as const, responses: rows.length, audience: s.audience, scale, enps, themes };
}

export function enpsOf(scores: number[]) {
  if (!scores.length) return null;
  return Math.round(((scores.filter((x) => x >= 9).length - scores.filter((x) => x <= 6).length) / scores.length) * 100);
}

/** The latest eNPS from a survey with enough answers (for reports). */
export async function latestEnps() {
  const rows = await dbClient.db.select().from(Surveys).orderBy(desc(Surveys.closes));
  for (const s of rows) {
    const q = s.questions.find((x) => x.kind === "ENPS");
    if (!q) continue;
    const answers = await dbClient.db.select({ a: SurveyResponses.answers }).from(SurveyResponses).where(eq(SurveyResponses.surveyId, s.id));
    if (answers.length >= MIN_RESPONSES) return enpsOf(answers.map((r) => Number(r.a[q.id])).filter((x) => Number.isFinite(x)));
  }
  return null;
}

export type SurveyInput = { title: string; intro: string; questions: { text: string; kind: SurveyQuestion["kind"] }[]; closes: string; opens?: string };

export async function createSurvey(v: Viewer, input: SurveyInput, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (!hasRole(v, HrRoles.MANAGER, HrRoles.OFFICER)) throw new ApiError("HR runs staff surveys", 403, "FORBIDDEN");
  const questions = input.questions.map((q) => ({ text: q.text.trim(), kind: q.kind })).filter((q) => q.text.length >= 3);
  if (input.title.trim().length < 3 || !questions.length) throw new ApiError("Add a title and at least one question", 422);
  if (questions.length > 30) throw new ApiError("Keep it to 30 questions or fewer", 422);
  if (questions.filter((q) => q.kind === "ENPS").length > 1) throw new ApiError("Only one 'would you recommend' question", 422);
  const opens = input.opens ?? todayIso();
  if (!DATE.test(opens) || !DATE.test(input.closes) || input.closes < opens || opens < todayIso()) throw new ApiError("Choose dates: it opens today or later and closes after it opens", 422);
  const [{ n }] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(Employees).where(and(eq(Employees.status, "ACTIVE"), sql`${Employees.constituentId} IS NOT NULL`));
  const [s] = await dbClient.db
    .insert(Surveys)
    .values({ title: input.title.trim(), intro: input.intro.trim(), questions: questions.map((q, i) => ({ id: `q${i + 1}`, ...q })), opens, closes: input.closes, audience: n, createdBy: v.constituentId })
    .returning({ id: Surveys.id });
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "survey.created", resource: { type: "hr_survey", id: s.id }, after: { title: input.title.trim(), questions: questions.length, opens, closes: input.closes }, request });
  return { id: s.id };
}

/** Open surveys you haven't answered (for notifications). */
export async function surveysToAnswer(v: Viewer) {
  const today = todayIso();
  const rows = await dbClient.db.select().from(Surveys).where(and(sql`${Surveys.opens} <= ${today}`, sql`${Surveys.closes} >= ${today}`));
  if (!rows.length) return [];
  const done = new Set((await dbClient.db.select({ id: SurveyRespondents.surveyId }).from(SurveyRespondents).where(eq(SurveyRespondents.constituentId, v.constituentId))).map((r) => r.id));
  return rows.filter((s) => !done.has(s.id));
}
