/**
 * YPF People release 5 against a real database: goals, a review cycle from
 * self-review to calibration, kudos and improvement plans; courses, training
 * with expiry and training requests; speak-up with a private code, encrypted
 * cases and two-step break-glass access with the PIN; anonymous surveys with
 * a five-answer floor; benefits with encrypted dependants and welfare at
 * fixed amounts; reports, the board summary, automations, GTAI and the routes.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { type Actor, type SessionAuthState } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { HrRoles } from "@/modules/hr/policies";
import {
  AutomationRules,
  AutomationRuns,
  BenefitEnrolments,
  Benefits,
  Courses,
  Departments,
  Employees,
  ErCases,
  LeaveCarryOver,
  ReviewCycles,
  SurveyRespondents,
  SurveyResponses,
  Surveys,
  WelfareRequests,
} from "@/modules/hr/db/schema";
import * as R from "@/modules/hr/services/records";
import * as Perf from "@/modules/hr/services/performance";
import * as Learn from "@/modules/hr/services/learning";
import * as Cases from "@/modules/hr/services/cases";
import * as Sv from "@/modules/hr/services/surveys";
import * as Ben from "@/modules/hr/services/benefits";
import * as Rep from "@/modules/hr/services/reports";
import * as Auto from "@/modules/hr/services/automations";
import * as Gtai from "@/modules/hr/services/gtai";
import { growTasks } from "@/modules/hr/services/growNotes";
import { listPeopleNotifications } from "@/modules/hr/services/notifications";

const tag = randomUUID().slice(0, 8);
const pin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: new Date() });
const noPin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: null });
const today = new Date().toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const made: string[] = [];

async function person(label: string, role?: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: label, lastName: `Grow${tag}`, email: `hrg-${label.toLowerCase()}-${tag}@ypf.test` })
    .returning();
  made.push(c.id);
  if (role) await dbClient.db.insert(RoleAssignments).values({ constituentId: c.id, role, scopeType: "global" });
  return { id: c.id, email: c.email!, name: `${label} Grow${tag}`, actor: { type: "USER", constituentId: c.id } as Actor };
}

async function cookieFor(x: { id: string; email: string }) {
  const userId = randomUUID();
  const s = await createSession({ constituentId: x.id, userId });
  await dbClient.db.transaction((tx) => markMfaVerified(tx, s.id, "TOTP"));
  return `access_token=${encodeData({ id: userId, constituentId: x.id, email: x.email, fullName: "HR Test", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
}

describe("People grow and engage", () => {
  let hrm: Awaited<ReturnType<typeof person>>;
  let officer: Awaited<ReturnType<typeof person>>;
  let ed: Awaited<ReturnType<typeof person>>;
  let payroll: Awaited<ReturnType<typeof person>>;
  let boss: Awaited<ReturnType<typeof person>>;
  let staff: Awaited<ReturnType<typeof person>>;
  let staff2: Awaited<ReturnType<typeof person>>;
  let dept: string;
  let bossEmp: string;
  let staffEmp: string;
  let staff2Emp: string;
  let cycleId: string | null = null;
  let courseId: string | null = null;
  const surveys: string[] = [];
  const cases: string[] = [];
  const emps: string[] = [];
  const v = (x: { id: string }) => R.viewerFor(x.id);

  beforeAll(async () => {
    [hrm, officer, ed, payroll, boss, staff, staff2] = await Promise.all([
      person("Akosua", HrRoles.MANAGER),
      person("Officer", HrRoles.OFFICER),
      person("Director", HrRoles.EXECUTIVE),
      person("Payroll", HrRoles.PAYROLL_OFFICER),
      person("Boss"),
      person("Staff"),
      person("Second"),
    ]);
    dept = (await R.saveDepartment(await v(hrm), { name: `Grow ${tag}` }, hrm.actor)).id;
    const add = async (x: typeof staff, managerId: string | null = null) => {
      const id = (await R.createEmployee(await v(hrm), { name: x.name, email: x.email, title: "Officer", departmentId: dept, managerId, contractType: "PERMANENT", hireDate: "2025-01-06", probationEnd: null }, hrm.actor, pin())).id;
      emps.push(id);
      return id;
    };
    await add(hrm);
    bossEmp = await add(boss);
    staffEmp = await add(staff, bossEmp);
    staff2Emp = await add(staff2, bossEmp);
  });

  afterAll(async () => {
    if (cycleId) await dbClient.db.delete(ReviewCycles).where(eq(ReviewCycles.id, cycleId));
    if (surveys.length) await dbClient.db.delete(Surveys).where(inArray(Surveys.id, surveys));
    if (cases.length) await dbClient.db.delete(ErCases).where(inArray(ErCases.id, cases));
    if (emps.length) {
      await dbClient.db.delete(WelfareRequests).where(inArray(WelfareRequests.employeeId, emps));
      await dbClient.db.delete(LeaveCarryOver).where(inArray(LeaveCarryOver.employeeId, emps));
      await dbClient.db.delete(Employees).where(inArray(Employees.id, emps));
    }
    if (courseId) await dbClient.db.delete(Courses).where(eq(Courses.id, courseId));
    if (dept) await dbClient.db.delete(Departments).where(eq(Departments.id, dept));
    await dbClient.db.delete(AutomationRuns).where(inArray(AutomationRuns.by, made));
    await dbClient.db.update(AutomationRules).set({ enabled: true }).where(eq(AutomationRules.id, "offer-to-employee"));
    await dbClient.db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
    await dbClient.db.delete(schema.Constituents).where(inArray(schema.Constituents.id, made));
  });

  it("goals, kudos and an improvement plan (never for yourself, outcome by the HR Manager)", async () => {
    const g = await Perf.saveGoal(await v(staff), { title: "Run 4 mentorship sessions", measure: "Attendance sheets", due: inDays(60), supports: null }, staff.actor);
    await Perf.updateGoal(await v(boss), g.id, 50, "Two done", "ON_TRACK", boss.actor);
    await expect(Perf.saveGoal(await v(staff2), { id: g.id, title: "Hijack this goal", measure: "x", due: inDays(10), supports: null }, staff2.actor)).rejects.toMatchObject({ statusCode: 403 });
    const team = await Perf.goals(await v(boss), "team");
    expect(team.rows.find((x) => x.id === g.id)?.progress).toBe(50);

    await expect(Perf.giveKudos(await v(staff), staffEmp, "Teamwork", "Thanks to me, myself", staff.actor)).rejects.toMatchObject({ statusCode: 422 });
    await Perf.giveKudos(await v(staff2), staffEmp, "Teamwork", "Covered the Saturday session at short notice", staff2.actor);
    expect((await listPeopleNotifications(await v(staff))).some((n) => n.title.startsWith("Kudos from Second"))).toBe(true);

    await expect(Perf.startPip(await v(staff), { employeeId: staffEmp, reason: "x".repeat(30), end: inDays(60), milestones: [{ text: "a", due: inDays(30) }] }, staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    const pip = await Perf.startPip(await v(boss), { employeeId: staff2Emp, reason: "Reports have been late three months running; agree a routine.", end: inDays(60), milestones: [{ text: "Weekly report on Fridays", due: inDays(30) }] }, boss.actor);
    await expect(Perf.startPip(await v(hrm), { employeeId: staff2Emp, reason: "A second plan for the same person.", end: inDays(60), milestones: [{ text: "x", due: inDays(30) }] }, hrm.actor)).rejects.toMatchObject({ statusCode: 409 });
    await Perf.togglePipMilestone(await v(boss), pip.id, 0, boss.actor);
    await expect(Perf.closePip(await v(boss), pip.id, true, "Reports on time since.", boss.actor)).rejects.toMatchObject({ statusCode: 403 });
    await Perf.closePip(await v(hrm), pip.id, true, "Reports on time for six weeks.", hrm.actor);
    const mine = await Perf.pips(await v(staff2));
    expect(mine.rows.find((p) => p.id === pip.id)?.status).toBe("PASSED");
  });

  it("a review cycle: self-review, manager review, calibration by someone else, acknowledgement", async () => {
    const [busy] = await dbClient.db.select({ id: ReviewCycles.id }).from(ReviewCycles).where(and(eq(ReviewCycles.kind, "MID_YEAR"), eq(ReviewCycles.status, "OPEN")));
    if (busy) return; // someone is using the dev database for a real cycle
    await expect(Perf.openCycle(await v(staff), { name: "Mid-year", kind: "MID_YEAR", selfDue: inDays(7), managerDue: inDays(14) }, staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    const c = await Perf.openCycle(await v(officer), { name: `Mid-year ${tag}`, kind: "MID_YEAR", selfDue: inDays(7), managerDue: inDays(14) }, officer.actor);
    cycleId = c.id;
    const mine = await Perf.reviews(await v(staff), "mine");
    const r = mine.reviews.find((x) => x.cycleId === c.id)!;
    expect(r.status).toBe("SELF");
    expect((await listPeopleNotifications(await v(staff))).some((n) => n.id === `review:${r.id}:self`)).toBe(true);
    await expect(Perf.submitManagerReview(await v(boss), r.id, { strengths: "x".repeat(30), growth: "y".repeat(20), rating: 4 }, boss.actor)).rejects.toMatchObject({ statusCode: 409 });
    await Perf.submitSelfReview(await v(staff), r.id, { highlights: "Ran the Kumasi mentorship cohort end to end.", challenges: "Transport money", rating: 4 }, staff.actor);
    await expect(Perf.submitManagerReview(await v(staff2), r.id, { strengths: "x".repeat(30), growth: "y".repeat(20), rating: 4 }, staff2.actor)).rejects.toMatchObject({ statusCode: 403 });
    await Perf.submitManagerReview(await v(boss), r.id, { strengths: "Reliable, organised and liked by the students.", growth: "Delegate more.", rating: 3 }, boss.actor);
    // A peer sees nothing of it.
    expect((await Perf.reviews(await v(staff2), "mine")).reviews.some((x) => x.id === r.id)).toBe(false);
    await expect(Perf.calibrate(await v(officer), r.id, 4, officer.actor)).rejects.toMatchObject({ statusCode: 403 });
    await Perf.calibrate(await v(hrm), r.id, 4, hrm.actor);
    await Perf.acknowledgeReview(await v(staff), r.id, staff.actor);
    const done = (await Perf.reviews(await v(staff), "mine")).reviews.find((x) => x.id === r.id)!;
    expect(done.status).toBe("DONE");
    await Perf.closeCycle(await v(hrm), c.id, hrm.actor);
    await expect(Perf.submitSelfReview(await v(staff), r.id, { highlights: "x".repeat(30), challenges: "", rating: 3 }, staff.actor)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("learning: HR's catalogue, training that expires, requests decided by the HR Manager", async () => {
    await expect(Learn.saveCourse(await v(staff), { title: "Fire safety", provider: "GNFS", kind: "IN_PERSON", hours: 2, mandatory: true, validMonths: 12, description: "" }, staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    courseId = (await Learn.saveCourse(await v(officer), { title: `Fire safety ${tag}`, provider: "GNFS", kind: "IN_PERSON", hours: 2, mandatory: true, validMonths: 12, description: "Extinguishers and evacuation" }, officer.actor)).id;
    await Learn.assignTraining(await v(officer), courseId, [staffEmp, staff2Emp], inDays(30), officer.actor);
    const l = await Learn.learning(await v(staff));
    const rec = l.records.find((x) => x.courseId === courseId)!;
    expect(l.records.every((x) => x.employeeId === staffEmp)).toBe(true);
    await expect(Learn.completeTraining(await v(staff2), rec.id, "", staff2.actor)).rejects.toMatchObject({ statusCode: 403 });
    await Learn.completeTraining(await v(staff), rec.id, "GNFS-1234", staff.actor);
    const after = (await Learn.learning(await v(staff))).records.find((x) => x.id === rec.id)!;
    expect(after.status).toBe("COMPLETED");
    expect(after.expiresAt! > inDays(350)).toBe(true);

    const req = await Learn.requestTraining(await v(hrm), { title: "CIPD Level 5", provider: "CIPD", cost: "4500.00", reason: "Professional HR qualification for the role" }, hrm.actor);
    await expect(Learn.decideTraining(await v(hrm), req.id, true, "", hrm.actor)).rejects.toMatchObject({ code: "SOD_SELF" });
    const req2 = await Learn.requestTraining(await v(staff), { title: "Excel for reporting", provider: "Online", cost: "0", reason: "Faster monthly programme reports" }, staff.actor);
    await expect(Learn.decideTraining(await v(hrm), req2.id, false, "", hrm.actor)).rejects.toMatchObject({ statusCode: 422 });
    await Learn.decideTraining(await v(hrm), req2.id, true, "", hrm.actor);
    expect((await listPeopleNotifications(await v(staff))).some((n) => n.title === "Training approved: Excel for reporting")).toBe(true);
  });

  it("learning: a course can carry a link and reading material staff open in People", async () => {
    await expect(Learn.saveCourse(await v(officer), { title: `Bad link ${tag}`, provider: "YPF", kind: "ONLINE", hours: 1, mandatory: false, validMonths: null, description: "", link: "javascript:alert(1)" }, officer.actor)).rejects.toMatchObject({ statusCode: 422 });
    const id = (await Learn.saveCourse(await v(officer), { title: `Reading ${tag}`, provider: "YPF", kind: "ONLINE", hours: 1, mandatory: false, validMonths: null, description: "Short read", link: "https://example.org/course", content: "Why it matters\n- Point one" }, officer.actor)).id;
    const c = (await Learn.learning(await v(staff))).courses.find((x) => x.id === id)!;
    expect(c).toMatchObject({ link: "https://example.org/course", content: "Why it matters\n- Point one" });
    await Learn.saveCourse(await v(officer), { id, title: `Reading ${tag}`, provider: "YPF", kind: "ONLINE", hours: 1, mandatory: false, validMonths: null, description: "", active: false }, officer.actor);
  });

  it("lets the UMS super admin view HR-wide pages but change nothing", async () => {
    const sa = await person("Super", "core.oversight_admin");
    const sv = await v(sa);
    expect(sv.viewAll).toBe(true);
    expect((await v(staff)).viewAll).toBe(false);
    // Views: everyone's goals and reviews, all training, survey results and enrolments.
    await expect(Perf.goals(sv, "all")).resolves.toBeDefined();
    await expect(Perf.reviews(sv, "all")).resolves.toBeDefined();
    expect((await Learn.learning(sv)).canSeeAll).toBe(true);
    // Changes nothing.
    await expect(Learn.saveCourse(sv, { title: `Nope ${tag}`, provider: "YPF", kind: "ONLINE", hours: 1, mandatory: false, validMonths: null, description: "" }, sa.actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(Learn.assignTraining(sv, courseId!, [staffEmp], inDays(30), sa.actor)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("speak up: a private code, encrypted content, break-glass access in two PIN steps", async () => {
    const s = await Cases.speakUp(await v(staff), { kind: "SAFEGUARDING", summary: `A volunteer messaged a student privately at night ${tag}`, anonymous: true, about: "" }, staff.actor);
    expect(s.code).toMatch(/^[A-Z]+-\d{6}$/);
    const [row] = await dbClient.db.select().from(ErCases).where(eq(ErCases.number, s.number));
    cases.push(row.id);
    expect(row.contentEnc).not.toContain(tag);
    expect(row.reportedBy).toBeNull();
    expect((await Cases.followUp(await v(staff2), s.code)).number).toBe(s.number);
    await expect(Cases.cases(await v(staff2))).rejects.toMatchObject({ statusCode: 403 });

    // The officer has case rights but isn't on the team: locked until break-glass.
    const locked = (await Cases.cases(await v(officer))).rows.find((c) => c.id === row.id)!;
    expect(locked.locked).toBe(true);
    await Cases.requestCaseAccess(await v(officer), row.id, "Covering while the HR Manager is away", officer.actor);
    const [{ access }] = await dbClient.db.select({ access: ErCases.access }).from(ErCases).where(eq(ErCases.id, row.id));
    const reqId = access[0].id;
    expect((await growTasks(await v(hrm))).some((t) => t.id === reqId)).toBe(true);
    await expect(Cases.decideCaseAccess(await v(hrm), row.id, reqId, true, "", hrm.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await expect(Cases.decideCaseAccess(await v(ed), row.id, reqId, true, "", ed.actor, pin())).rejects.toMatchObject({ code: "WRONG_STEP" });
    await Cases.decideCaseAccess(await v(hrm), row.id, reqId, true, "", hrm.actor, pin());
    expect((await growTasks(await v(ed))).some((t) => t.id === reqId)).toBe(true);
    await Cases.decideCaseAccess(await v(ed), row.id, reqId, true, "", ed.actor, pin());
    const open = (await Cases.cases(await v(officer))).rows.find((c) => c.id === row.id)!;
    expect(open.locked).toBe(false);
    expect((await Cases.caseCounts()).breakGlass90d).toBeGreaterThanOrEqual(1);
    await Cases.withdrawCaseAccess(await v(officer), row.id, reqId, officer.actor);
    expect((await Cases.cases(await v(officer))).rows.find((c) => c.id === row.id)!.locked).toBe(true);
  });

  it("surveys: anonymous answers, once each, results only from five answers", async () => {
    await expect(Sv.createSurvey(await v(staff), { title: "Pulse", intro: "", questions: [{ text: "How are you?", kind: "SCALE" }], closes: inDays(7) }, staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    const { id } = await Sv.createSurvey(await v(officer), { title: `Pulse ${tag}`, intro: "Two minutes", questions: [{ text: "I have what I need to do my job", kind: "SCALE" }, { text: "Would you recommend YPF as a place to work?", kind: "ENPS" }, { text: "One thing to change", kind: "TEXT" }], closes: inDays(7) }, officer.actor);
    surveys.push(id);
    expect((await Sv.surveys(await v(staff))).find((s) => s.id === id)?.status).toBe("OPEN");
    expect((await listPeopleNotifications(await v(staff))).some((n) => n.id === `survey:${id}`)).toBe(true);
    await expect(Sv.answerSurvey(await v(staff), id, { q1: 9, q2: 9 })).rejects.toMatchObject({ statusCode: 422 });
    const people = [staff, staff2, boss, hrm];
    for (const [i, p] of people.entries()) await Sv.answerSurvey(await v(p), id, { q1: 4 + (i % 2), q2: 9 + (i % 2), q3: i === 0 ? "A new laptop for the office" : "" });
    await expect(Sv.answerSurvey(await v(staff), id, { q1: 5, q2: 10 })).rejects.toMatchObject({ statusCode: 409 });
    expect((await Sv.surveyResults(await v(hrm), id)).enough).toBe(false);
    await expect(Sv.surveyResults(await v(staff), id)).rejects.toMatchObject({ statusCode: 403 });
    await Sv.answerSurvey(await v(officer), id, { q1: 2, q2: 3 });
    const r = await Sv.surveyResults(await v(ed), id);
    expect(r.enough).toBe(true);
    if (r.enough) {
      expect(r.responses).toBe(5);
      expect(r.enps).toBe(60); // 4 promoters, 1 detractor of 5
      expect(r.scale[0].favourable).toBe(80);
      expect(r.themes[0].name).toBe("Equipment and tools");
    }
    // What was said holds nothing about who said it.
    const [answer] = await dbClient.db.select().from(SurveyResponses).where(eq(SurveyResponses.surveyId, id)).limit(1);
    expect(Object.keys(answer)).toEqual(["id", "surveyId", "answers"]);
    expect((await dbClient.db.select().from(SurveyRespondents).where(eq(SurveyRespondents.surveyId, id))).length).toBe(5);
    expect((await listPeopleNotifications(await v(staff))).some((n) => n.id === `survey:${id}`)).toBe(false);
  });

  it("benefits with encrypted dependants; welfare at the policy amount, PIN approval, Finance's reference", async () => {
    const [health] = await dbClient.db.select().from(Benefits).where(and(eq(Benefits.dependants, true), eq(Benefits.active, true))).limit(1);
    const [solo] = await dbClient.db.select().from(Benefits).where(and(eq(Benefits.dependants, false), eq(Benefits.active, true))).limit(1);
    await Ben.enrol(await v(staff), health.id, [{ name: `Ama Child${tag}`, relation: "Child", dob: "2019-04-02" }], staff.actor);
    await expect(Ben.enrol(await v(staff), solo.id, [{ name: "Kofi", relation: "Spouse", dob: "1990-01-01" }], staff.actor)).rejects.toMatchObject({ statusCode: 422 });
    await expect(Ben.enrol(await v(staff), health.id, [{ name: "Future Baby", relation: "Child", dob: inDays(30) }], staff.actor)).rejects.toMatchObject({ statusCode: 422 });
    const [en] = await dbClient.db.select().from(BenefitEnrolments).where(and(eq(BenefitEnrolments.employeeId, staffEmp), eq(BenefitEnrolments.benefitId, health.id)));
    expect(en.dependantsEnc).not.toContain(tag);
    const b = await Ben.benefits(await v(staff));
    expect(b.mine.find((m) => m.benefitId === health.id)?.dependants[0].name).toBe(`Ama Child${tag}`);
    expect(b.all).toEqual([]);
    expect((await Ben.benefits(await v(officer))).all.some((e) => e.employeeId === staffEmp)).toBe(true);

    const w = await Ben.requestWelfare(await v(staff), "BEREAVEMENT", "My grandmother, funeral on Saturday", staff.actor);
    expect(w.amount).toBe("1000.00");
    await expect(Ben.requestWelfare(await v(staff), "BEREAVEMENT", "Asking twice for the same", staff.actor)).rejects.toMatchObject({ statusCode: 409 });
    expect((await listPeopleNotifications(await v(hrm))).some((n) => n.id === `welfare:${w.id}`)).toBe(true);
    await expect(Ben.decideWelfare(await v(hrm), w.id, true, "", hrm.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await expect(Ben.decideWelfare(await v(officer), w.id, true, "", officer.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await expect(Ben.recordWelfarePaid(await v(payroll), w.id, "PV-2026-0001", payroll.actor)).rejects.toMatchObject({ statusCode: 409 });
    await Ben.decideWelfare(await v(hrm), w.id, true, "", hrm.actor, pin());
    const own = await Ben.requestWelfare(await v(hrm), "WEDDING", "Our wedding in Ho next month", hrm.actor);
    await expect(Ben.decideWelfare(await v(hrm), own.id, true, "", hrm.actor, pin())).rejects.toMatchObject({ code: "SOD_SELF" });
    await expect(Ben.recordWelfarePaid(await v(staff2), w.id, "PV-2026-0001", staff2.actor)).rejects.toMatchObject({ statusCode: 403 });
    await Ben.recordWelfarePaid(await v(payroll), w.id, "PV-2026-0001", payroll.actor);
    const mine = (await Ben.benefits(await v(staff))).welfare.find((x) => x.id === w.id)!;
    expect(mine).toMatchObject({ status: "PAID", financeRef: "PV-2026-0001", amount: "1000.00" });
    expect((await listPeopleNotifications(await v(staff))).some((n) => n.id === `welfare:${w.id}:paid`)).toBe(true);
    expect((await Ben.benefits(await v(staff2))).welfare.some((x) => x.id === w.id)).toBe(false);
  });

  it("reports for HR, totals only for the board, nothing for ordinary staff", async () => {
    const r = await Rep.reports(await v(hrm));
    expect(r.headcountByDept.find((d) => d.label === `Grow ${tag}`)?.count).toBe(4);
    expect(r.headcountTrend).toHaveLength(12);
    expect(r.costByProgramme).toEqual([]); // the HR Manager role alone doesn't see pay
    expect(r.training.find((t) => t.label === `Fire safety ${tag}`)?.pct).toBe(50);
    await expect(Rep.reports(await v(staff))).rejects.toMatchObject({ statusCode: 403 });
    const b = await Rep.boardSummary(await v(ed));
    expect(b.byDepartment.find((d) => d.name === `Grow ${tag}`)?.count).toBe(4);
    expect(JSON.stringify(b)).not.toContain(staff.name);
    await expect(Rep.boardSummary(await v(staff))).rejects.toMatchObject({ statusCode: 403 });
  });

  it("automations: switched with a reason by the HR Manager, run on demand and logged", async () => {
    const a = await Auto.automations(await v(officer));
    expect(a.rules).toHaveLength(15);
    expect(a.canChange).toBe(false);
    await expect(Auto.setAutomation(await v(officer), "offer-to-employee", false, "Testing", officer.actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(Auto.setAutomation(await v(hrm), "offer-to-employee", false, "", hrm.actor)).rejects.toMatchObject({ statusCode: 422 });
    await Auto.setAutomation(await v(hrm), "offer-to-employee", false, "HR adds starters by hand this month", hrm.actor);
    expect(await Auto.automationEnabled("offer-to-employee")).toBe(false);
    await Auto.setAutomation(await v(hrm), "offer-to-employee", true, "Back to automatic", hrm.actor);

    const before = await dbClient.db.select().from(LeaveCarryOver).where(inArray(LeaveCarryOver.employeeId, emps));
    const r = await Auto.runAutomation(await v(officer), "leave-year-end", officer.actor);
    if (!today.endsWith("-12-31")) {
      expect(r.result).toMatch(/^Preview/);
      expect(await dbClient.db.select().from(LeaveCarryOver).where(inArray(LeaveCarryOver.employeeId, emps))).toHaveLength(before.length);
    }
    await expect(Auto.runAutomation(await v(staff), "anniversaries", staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(Auto.runAutomation(await v(officer), "no-such-rule", officer.actor)).rejects.toMatchObject({ statusCode: 404 });
    const after = await Auto.automations(await v(hrm));
    expect(after.runs.find((x) => x.ruleId === "leave-year-end" && x.by === officer.id)?.manual).toBe(true);
    expect(after.rules.find((x) => x.id === "leave-year-end")?.lastResult).toBe(r.result);
    expect(Auto.RULES.filter((x) => x.due("2026-12-31")).map((x) => x.id)).toContain("leave-year-end");
    expect(Auto.RULES.filter((x) => x.due("2026-12-30")).map((x) => x.id)).not.toContain("revoke-access");
  });

  it("GTAI answers from what you may see; integrations are honest; the HTTP routes", async () => {
    const g = (await R.getSettings()).gtai as { enabled: boolean; hrInsights: boolean };
    const leave = await Gtai.askGtai(await v(staff), "How much leave do I have?");
    const cost = await Gtai.askGtai(await v(staff), "What did last month's payroll cost?");
    if (g.enabled) {
      expect(leave.rows?.some(([name]) => /annual/i.test(name))).toBe(true);
      expect(cost.text).toMatch(/payroll team/);
      expect((await Gtai.askGtai(await v(staff), "whose contracts end soon?")).text).toMatch(/for HR/);
    } else expect(leave.text).toMatch(/switched off/);
    const ints = await Gtai.integrations(await v(staff));
    expect(ints.find((i) => i.id === "google")?.status).toBe("NOT_CONNECTED");

    const staffCookie = await cookieFor(staff);
    expect((await request(server).get("/api/v1/hr/reports").set("Cookie", staffCookie)).status).toBe(403);
    expect((await request(server).get("/api/v1/hr/benefits").set("Cookie", staffCookie)).body.data.mine.length).toBeGreaterThan(0);
    expect((await request(server).get("/api/v1/hr/surveys").set("Cookie", staffCookie)).body.data.some((s: { id: string; responded: boolean }) => s.id === surveys[0] && s.responded)).toBe(true);
    const res = await request(server).post("/api/v1/hr/gtai").set("Cookie", staffCookie).send({ question: "How do I get a letter for a visa?" });
    expect(res.status).toBe(200);
    expect((await request(server).post("/api/v1/hr/welfare").set("Cookie", staffCookie).send({ kind: "LOTTERY", note: "x" })).status).toBe(400);
    expect((await request(server).get("/api/v1/hr/automations").set("Cookie", await cookieFor(hrm))).body.data.rules).toHaveLength(15);
  });
});
