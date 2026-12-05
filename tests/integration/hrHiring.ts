/**
 * YPF People recruitment, joiners and leavers, and policies against a real
 * database: requests to hire through three different approvers (never your
 * own, never twice, with the PIN); jobs on the public careers page; applying
 * and checking status without signing in; panel-only visibility and
 * independent scoring; offers approved, sent and signed through a private
 * link, which creates the staff record and onboarding; exits that tell
 * Pulse, check Finance, work out final pay and remove access; policies.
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
import { OutboxEvents, RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { HrRoles } from "@/modules/hr/policies";
import {
  Departments,
  Employees,
  Grades,
  Interviews,
  JobApplications,
  Jobs,
  Offboardings,
  Offers,
  Onboardings,
  Policies,
  PolicyAcks,
  Requisitions,
  Scorecards,
} from "@/modules/hr/db/schema";
import { addDays, todayIso } from "@/modules/hr/domain/ghanaLeave";
import * as R from "@/modules/hr/services/records";
import * as H from "@/modules/hr/services/hiring";
import * as C from "@/modules/hr/services/careers";
import * as J from "@/modules/hr/services/joiners";
import { listPeopleNotifications } from "@/modules/hr/services/notifications";

const tag = randomUUID().slice(0, 8);
const pin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: new Date() });
const noPin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: null });
const made: string[] = [];

async function person(label: string, role?: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: label, lastName: `Hire${tag}`, email: `hrh-${label.toLowerCase()}-${tag}@ypf.test` })
    .returning();
  made.push(c.id);
  if (role) await dbClient.db.insert(RoleAssignments).values({ constituentId: c.id, role, scopeType: "global" });
  return { id: c.id, email: c.email!, name: `${label} Hire${tag}`, actor: { type: "USER", constituentId: c.id } as Actor };
}

async function cookieFor(p: { id: string; email: string }) {
  const userId = randomUUID();
  const s = await createSession({ constituentId: p.id, userId });
  await dbClient.db.transaction((tx) => markMfaVerified(tx, s.id, "TOTP"));
  return `access_token=${encodeData({ id: userId, constituentId: p.id, email: p.email, fullName: "HR Test", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
}

const CV = "Bachelor's qualification in development studies. Five years of work experience running youth programmes. Comfortable with Excel and online tools every day.";

describe("People recruitment, joiners and leavers", () => {
  let hrm: Awaited<ReturnType<typeof person>>;
  let fd: Awaited<ReturnType<typeof person>>;
  let ed: Awaited<ReturnType<typeof person>>;
  let rec: Awaited<ReturnType<typeof person>>;
  let lead: Awaited<ReturnType<typeof person>>;
  let pan: Awaited<ReturnType<typeof person>>;
  let staff: Awaited<ReturnType<typeof person>>;
  let dept: string;
  let grade: string;
  const emps: string[] = [];
  const reqs: string[] = [];
  const policyIds: string[] = [];
  const candidateEmail = `cand-${tag}@example.test`;
  const v = (p: { id: string }) => R.viewerFor(p.id);
  let reqId: string;
  let jobId: string;
  let appId: string;
  let offerId: string;
  let token: string;
  let newEmp: string;

  beforeAll(async () => {
    [hrm, fd, ed, rec, lead, pan, staff] = await Promise.all([
      person("Akosua", HrRoles.MANAGER),
      person("Fin", HrRoles.PAYROLL_APPROVER),
      person("Exec", HrRoles.EXECUTIVE),
      person("Rec", HrRoles.RECRUITER),
      person("Lead"),
      person("Pan"),
      person("Staff"),
    ]);
    dept = (await R.saveDepartment(await v(hrm), { name: `Hiring ${tag}` }, hrm.actor)).id;
    grade = (await R.saveGrade(await v(hrm), { code: `H${tag.slice(0, 4)}`, name: "Officer", min: "3000.00", mid: "4000.00", max: "5000.00" }, hrm.actor, pin())).id;
    const add = async (p: typeof lead, managerId?: string) => {
      const id = (await R.createEmployee(await v(hrm), { name: p.name, email: p.email, title: "Officer", departmentId: dept, managerId, contractType: "PERMANENT", hireDate: "2025-01-06", pay: { basic: "4400.00", allowances: [] } }, hrm.actor, pin())).id;
      emps.push(id);
      return id;
    };
    const leadEmp = await add(lead);
    await add(pan, leadEmp);
    await add(staff, leadEmp);
    await add(hrm);
  });

  afterAll(async () => {
    const allEmps = [...emps, newEmp].filter(Boolean);
    if (reqs.length) {
      const jobs = await dbClient.db.select({ id: Jobs.id }).from(Jobs).where(inArray(Jobs.requisitionId, reqs));
      if (jobs.length) {
        const apps = await dbClient.db.select({ id: JobApplications.id }).from(JobApplications).where(inArray(JobApplications.jobId, jobs.map((j) => j.id)));
        if (apps.length) {
          await dbClient.db.delete(Offers).where(inArray(Offers.applicationId, apps.map((a) => a.id)));
          const ivs = await dbClient.db.select({ id: Interviews.id }).from(Interviews).where(inArray(Interviews.applicationId, apps.map((a) => a.id)));
          if (ivs.length) await dbClient.db.delete(Scorecards).where(inArray(Scorecards.interviewId, ivs.map((i) => i.id)));
          await dbClient.db.delete(JobApplications).where(inArray(JobApplications.id, apps.map((a) => a.id)));
        }
        await dbClient.db.delete(Jobs).where(inArray(Jobs.id, jobs.map((j) => j.id)));
      }
      await dbClient.db.delete(Requisitions).where(inArray(Requisitions.id, reqs));
    }
    if (allEmps.length) {
      await dbClient.db.delete(PolicyAcks).where(inArray(PolicyAcks.employeeId, allEmps));
      await dbClient.db.delete(Onboardings).where(inArray(Onboardings.employeeId, allEmps));
      await dbClient.db.delete(Offboardings).where(inArray(Offboardings.employeeId, allEmps));
      await dbClient.db.update(Employees).set({ managerId: null }).where(inArray(Employees.id, allEmps));
      await dbClient.db.delete(Employees).where(inArray(Employees.id, allEmps));
    }
    if (policyIds.length) await dbClient.db.delete(Policies).where(inArray(Policies.id, policyIds));
    if (grade) await dbClient.db.delete(Grades).where(eq(Grades.id, grade));
    if (dept) await dbClient.db.delete(Departments).where(eq(Departments.id, dept));
    await dbClient.db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
    await dbClient.db.delete(schema.Constituents).where(inArray(schema.Constituents.id, made));
  });

  it("a request to hire: line managers ask; HR Manager, Finance, then the Executive Director approve", async () => {
    const input = { title: `Programme Officer ${tag}`, departmentId: dept, gradeId: grade, reason: "NEW" as const, justification: "We need someone to run the new campus mentorship programme.", startDate: addDays(todayIso(), 45), contractType: "FIXED", monthlyCost: "4500.00", funding: "" };
    await expect(H.createRequisition(await v(staff), input, staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(H.createRequisition(await v(lead), { ...input, justification: "Short" }, lead.actor)).rejects.toMatchObject({ statusCode: 422 });
    const r = await H.createRequisition(await v(lead), input, lead.actor);
    reqId = r.id;
    reqs.push(r.id);
    expect(r).toMatchObject({ status: "PENDING", departmentName: `Hiring ${tag}`, monthlyCost: "4500.00" });
    expect(r.number).toMatch(/^REQ-GH-\d{4}-\d{3}$/);
    expect(r.budgetCheck.message).toMatch(/YPF Finance/);
    expect(r.steps.map((s) => s.role)).toEqual(["hr.manager", "hr.payroll_approver", "hr.executive"]);

    expect((await listPeopleNotifications(await v(hrm))).some((n) => n.id === `req:${r.id}:hr.manager`)).toBe(true);
    expect((await listPeopleNotifications(await v(fd))).some((n) => n.id.startsWith(`req:${r.id}`))).toBe(false);
    expect((await H.requisitions(await v(staff))).rows.find((x) => x.id === r.id)).toBeUndefined();
    expect((await H.requisitions(await v(lead))).rows.find((x) => x.id === r.id)).toBeDefined();

    await expect(H.decideRequisition(await v(fd), r.id, "APPROVE", "", fd.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await expect(H.decideRequisition(await v(hrm), r.id, "APPROVE", "", hrm.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await expect(H.decideRequisition(await v(hrm), r.id, "REJECT", "", hrm.actor, pin())).rejects.toMatchObject({ statusCode: 422 });
    await H.decideRequisition(await v(hrm), r.id, "APPROVE", "", hrm.actor, pin());
    await H.decideRequisition(await v(fd), r.id, "APPROVE", "Budget moved", fd.actor, pin());
    expect(await H.decideRequisition(await v(ed), r.id, "APPROVE", "", ed.actor, pin())).toEqual({ status: "APPROVED" });
    await expect(H.decideRequisition(await v(ed), r.id, "APPROVE", "", ed.actor, pin())).rejects.toMatchObject({ statusCode: 409 });
  });

  it("jobs go on the public careers page; candidates apply and check status without signing in", async () => {
    const draft = await H.draftJob(await v(rec), reqId);
    expect(draft.criteria.filter((c) => c.type === "MUST").length).toBeGreaterThan(0);
    await expect(H.openJob(await v(lead), reqId, { ...draft, closeAt: addDays(todayIso(), 30), location: "Accra", internal: false }, lead.actor)).rejects.toMatchObject({ statusCode: 403 });
    const j = await H.openJob(await v(rec), reqId, { ...draft, closeAt: addDays(todayIso(), 30), location: "Accra", internal: false }, rec.actor);
    jobId = j.id;
    expect((await H.requisition(await v(rec), reqId)).status).toBe("OPEN");
    await H.setJobQuestions(await v(rec), jobId, [{ id: "q1", text: "Are you able to travel to the regions?", kind: "YESNO", knockout: "YES" }]);
    const kit = await H.generateKit(await v(rec), jobId);
    expect(kit.length).toBeGreaterThan(2);

    const pub = await C.career(jobId);
    expect(pub).toMatchObject({ title: `Programme Officer ${tag}` });
    expect(pub!.kit).toBeUndefined();
    expect(pub!.questions[0]).not.toHaveProperty("knockout");
    expect((await C.careers()).some((x) => x.id === jobId)).toBe(true);

    const form = { name: `Abena Mensah ${tag}`, email: candidateEmail, phone: "0244000000", location: "Accra", headline: "Youth programme officer", experienceYears: 5, education: "BA Development Studies", cvText: CV, why: "I care about young people.", consent: true, extra: { q1: "NO" } };
    await expect(C.apply(jobId, { ...form, consent: false })).rejects.toMatchObject({ statusCode: 422 });
    await C.apply(jobId, form);
    await expect(C.apply(jobId, { ...form, email: candidateEmail.toUpperCase() })).rejects.toMatchObject({ statusCode: 409 });
    await C.apply(jobId, { ...form, name: `Kwame Boateng ${tag}`, email: `other-${tag}@example.test`, extra: { q1: "YES" } });

    const st = await C.applicationStatus(candidateEmail);
    expect(st).toEqual([expect.objectContaining({ jobTitle: `Programme Officer ${tag}`, step: 1, closed: false })]);
    expect(JSON.stringify(st)).not.toMatch(/score/i);

    const detail = await H.job(await v(rec), jobId);
    const mine = detail.applications.find((a) => a.candidate.email === candidateEmail)!;
    appId = mine.id;
    expect(mine.alias).toBe("Candidate A");
    expect(mine.ai?.score).toBeGreaterThan(0);
    expect(mine.flags[0]).toMatch(/travel/);
    expect((await H.jobs(await v(staff))).find((x) => x.id === jobId)?.counts.APPLIED).toBe(2);
  });

  it("panels see only their candidates and score independently", async () => {
    await expect(H.scheduleInterview(await v(rec), appId, { stage: "INTERVIEW", at: new Date(Date.now() + 86_400_000).toISOString(), minutes: 45, mode: "VIDEO", location: "", panel: [pan.id] })).rejects.toMatchObject({ statusCode: 422 });
    await expect(H.scheduleInterview(await v(rec), appId, { stage: "SCREEN", at: new Date(Date.now() - 60_000).toISOString(), minutes: 30, mode: "VIDEO", location: "", panel: [pan.id] })).rejects.toMatchObject({ statusCode: 422 });
    const iv = await H.scheduleInterview(await v(rec), appId, { stage: "INTERVIEW", at: new Date(Date.now() + 86_400_000).toISOString(), minutes: 45, mode: "IN_PERSON", location: "", panel: [pan.id, hrm.id] });
    expect(iv).toMatchObject({ status: "SCHEDULED", location: "YPF office, Accra" });

    const panelView = await H.job(await v(pan), jobId);
    expect(panelView.applications.map((a) => a.id)).toEqual([appId]);
    await expect(H.application(await v(staff), appId)).rejects.toMatchObject({ statusCode: 404 });

    const rating = { ratings: [{ competency: "Programme delivery", score: 4, note: "Clear example" }], recommendation: "YES" as const, notes: "Ran a 300-student programme end to end." };
    await expect(H.submitScorecard(await v(rec), iv.id, rating)).rejects.toMatchObject({ statusCode: 403 });
    await H.submitScorecard(await v(hrm), iv.id, rating);
    expect((await listPeopleNotifications(await v(pan))).some((n) => n.id === `iv:${iv.id}:booked`)).toBe(true);
    let seen = await H.application(await v(pan), appId);
    expect(seen.canSeeScores).toBe(false);
    expect(seen.scorecards).toHaveLength(0);
    expect(seen.myScorecardDue).toEqual([iv.id]);
    await H.submitScorecard(await v(pan), iv.id, { ...rating, recommendation: "STRONG_YES" });
    await expect(H.submitScorecard(await v(pan), iv.id, rating)).rejects.toMatchObject({ statusCode: 409 });
    seen = await H.application(await v(pan), appId);
    expect(seen.scorecards).toHaveLength(2);
    expect(seen.application.stage).toBe("INTERVIEW");

    await expect(H.moveApplication(await v(rec), appId, "HIRED", "")).rejects.toMatchObject({ statusCode: 409 });
    await H.moveApplication(await v(rec), appId, "REFERENCE", "Strong panel");
    await H.requestReference(await v(rec), appId, { name: "Dr Kojo Ansah", email: "kojo@example.test", relation: "Former manager" });
    await H.recordReference(await v(rec), appId, 0, "Reliable and honest; no concerns about working with young people.");
    await H.toggleCheck(await v(rec), appId, 0);
    const refd = (await H.application(await v(rec), appId)).application;
    expect(refd.references?.[0].status).toBe("RECEIVED");
    expect(refd.checks?.[0]).toMatchObject({ done: true, by: rec.id });
  });

  it("offers: approved by others with the PIN, signed through a private link, becoming a staff record", async () => {
    await expect(H.createOffer(await v(rec), appId, { basic: "0", allowances: [], startDate: addDays(todayIso(), 40), contractType: "FIXED", probationMonths: 3 }, rec.actor)).rejects.toMatchObject({ statusCode: 422 });
    const made = await H.createOffer(await v(rec), appId, { basic: "5500.00", allowances: [{ code: "TRANSPORT", amount: "300.00" }], startDate: addDays(todayIso(), 40), contractType: "FIXED", probationMonths: 3 }, rec.actor);
    offerId = made.id;
    expect(made.inBand).toBe(false); // above the band's 5000.00
    await expect(H.createOffer(await v(rec), appId, { basic: "4000.00", allowances: [], startDate: addDays(todayIso(), 40), contractType: "FIXED", probationMonths: 3 }, rec.actor)).rejects.toMatchObject({ statusCode: 409 });

    const [raw] = await dbClient.db.select().from(Offers).where(eq(Offers.id, offerId));
    expect(raw.contentEnc).not.toContain("5500");
    const asHr = await H.application(await v(hrm), appId);
    expect(asHr.offer).toMatchObject({ basic: "5500.00", status: "PENDING_APPROVAL" });
    expect(asHr.offer!.steps.map((s) => s.role)).toEqual(["hr.manager", "hr.payroll_approver", "hr.executive"]);
    expect((await H.application(await v(pan), appId)).offer).toBeNull();

    expect((await H.hiringTasks(await v(hrm))).find((t) => t.id === offerId)).toMatchObject({ kind: "OFFER" });
    expect((await H.hiringTasks(await v(ed))).find((t) => t.id === offerId)).toBeUndefined();
    await expect(H.sendOffer(await v(rec), offerId, rec.actor)).rejects.toMatchObject({ statusCode: 409 });
    await H.decideOffer(await v(hrm), offerId, "APPROVE", "", hrm.actor, pin());
    await H.decideOffer(await v(fd), offerId, "APPROVE", "Approved above band", fd.actor, pin());
    expect(await H.decideOffer(await v(ed), offerId, "APPROVE", "", ed.actor, pin())).toEqual({ status: "APPROVED" });

    token = await H.sendOffer(await v(rec), offerId, rec.actor);
    expect(token.length).toBeGreaterThan(20);
    expect((await H.application(await v(rec), appId)).offer?.token).toBe(token);
    expect(await C.offerByToken("x".repeat(32))).toBeNull();
    const cand = await C.offerByToken(token);
    expect(cand).toMatchObject({ status: "SENT", candidateName: `Abena Mensah ${tag}`, createdBy: "" });
    expect(cand!.letter).toContain("GHS 5,500.00");
    expect(JSON.stringify(cand!.steps)).not.toContain(hrm.id);

    await expect(C.respondToOffer(token, true, "Someone Else")).rejects.toMatchObject({ statusCode: 422 });
    await C.respondToOffer(token, true, `abena  mensah ${tag}`);
    await expect(C.respondToOffer(token, true, `Abena Mensah ${tag}`)).rejects.toMatchObject({ statusCode: 409 });

    const [o] = await dbClient.db.select().from(Offers).where(eq(Offers.id, offerId));
    expect(o.status).toBe("SIGNED");
    newEmp = o.employeeId!;
    const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, newEmp));
    expect(e).toMatchObject({ status: "PRE_HIRE", title: `Programme Officer ${tag}`, departmentId: dept, contractType: "FIXED", email: candidateEmail });
    expect(await R.openPay(e.payEnc)).toEqual({ basic: "5500.00", allowances: [{ code: "TRANSPORT", amount: "300.00" }] });
    const [r] = await dbClient.db.select().from(Requisitions).where(eq(Requisitions.id, reqId));
    expect(r.status).toBe("FILLED");
    expect((await C.applicationStatus(candidateEmail))[0].label).toBe("Welcome to YPF");
    expect(await C.career(jobId)).toBeNull();
    await expect(J.convertToEmployee(await v(hrm), offerId, hrm.actor)).rejects.toMatchObject({ statusCode: 409 });

    const analytics = await H.hiringAnalytics(await v(rec));
    expect(analytics.hires).toBeGreaterThan(0);
    await expect(H.hiringAnalytics(await v(staff))).rejects.toMatchObject({ statusCode: 403 });
  });

  it("onboarding tasks are ticked by their owners; exits tell Pulse, check Finance, work out final pay and remove access", async () => {
    const plan = (await J.onboardings(await v(hrm))).rows.find((p) => p.employeeId === newEmp)!;
    expect(plan.tasks).toHaveLength(10);
    const hrTask = plan.tasks.find((t) => t.owner === "HR")!;
    await expect(J.toggleTask(await v(staff), "on", plan.id, hrTask.id, staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    await J.toggleTask(await v(hrm), "on", plan.id, hrTask.id, hrm.actor);
    expect((await J.onboardings(await v(hrm))).rows.find((p) => p.id === plan.id)!.tasks.find((t) => t.id === hrTask.id)).toMatchObject({ done: true, doneBy: hrm.id });
    expect((await J.onboardings(await v(staff))).rows.find((p) => p.id === plan.id)).toBeUndefined();

    const staffEmp = emps[2];
    const lastDay = addDays(todayIso(), 20);
    await expect(J.startOffboarding(await v(rec), staffEmp, { type: "RESIGNATION", noticeDate: todayIso(), lastDay, reason: "" }, rec.actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(J.startOffboarding(await v(hrm), staffEmp, { type: "RESIGNATION", noticeDate: lastDay, lastDay: todayIso(), reason: "" }, hrm.actor)).rejects.toMatchObject({ statusCode: 422 });
    const { id } = await J.startOffboarding(await v(hrm), staffEmp, { type: "RESIGNATION", noticeDate: todayIso(), lastDay, reason: "New job" }, hrm.actor);
    await expect(J.startOffboarding(await v(hrm), staffEmp, { type: "RESIGNATION", noticeDate: todayIso(), lastDay, reason: "" }, hrm.actor)).rejects.toMatchObject({ statusCode: 409 });
    const [e] = await dbClient.db.select().from(Employees).where(eq(Employees.id, staffEmp));
    expect(e).toMatchObject({ status: "NOTICE", terminationDate: lastDay });
    const [evt] = await dbClient.db.select().from(OutboxEvents).where(and(eq(OutboxEvents.eventType, "hr.employee.leaving"), eq(OutboxEvents.aggregateId, staffEmp)));
    expect(evt.payload).toMatchObject({ constituentId: staff.id, lastDay });

    await expect(J.calculateFinalPay(await v(hrm), id, hrm.actor)).rejects.toMatchObject({ statusCode: 409 });
    const clear = await J.financeClearance(await v(hrm), id, hrm.actor);
    expect(clear).toMatchObject({ advancesOutstanding: "0.00", claimsOwed: "0.00" });
    const fp = await J.calculateFinalPay(await v(hrm), id, hrm.actor);
    expect(fp.leavePay).toMatch(/^\d+\.\d{2}$/);
    const listed = (await J.offboardings(await v(hrm))).rows.find((o) => o.id === id)!;
    expect(listed.tasks.find((t) => t.owner === "FINANCE")?.done).toBe(true);
    expect(listed.finalPay).toEqual(fp);
    expect((await J.offboardings(await v(lead))).rows.find((o) => o.id === id)).toMatchObject({ finalPay: null, reason: "" });

    await expect(J.revokeAccess(await v(hrm), id, hrm.actor, pin())).rejects.toMatchObject({ statusCode: 409 });
    await dbClient.db.update(Offboardings).set({ lastDay: addDays(todayIso(), -1), noticeDate: addDays(todayIso(), -2) }).where(eq(Offboardings.id, id));
    await expect(J.revokeAccess(await v(hrm), id, hrm.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await dbClient.db.insert(RoleAssignments).values({ constituentId: staff.id, role: HrRoles.EMPLOYEE, scopeType: "global" });
    const out = await J.revokeAccess(await v(hrm), id, hrm.actor, pin());
    expect(out.roles).toBeGreaterThan(0);
    const [gone] = await dbClient.db.select().from(Employees).where(eq(Employees.id, staffEmp));
    expect(gone.status).toBe("TERMINATED");
    const live = await dbClient.db.select().from(RoleAssignments).where(and(eq(RoleAssignments.constituentId, staff.id)));
    expect(live.every((r) => r.revokedAt)).toBe(true);
  });

  it("policies: staff acknowledge the current version; a new version asks again", async () => {
    const { id } = await J.savePolicy(await v(hrm), { title: `Travel policy ${tag}`, version: "1.0", summary: "How we book and claim work travel.", body: "Book through the office; claim within 90 days with receipts.", mandatory: true }, hrm.actor);
    policyIds.push(id);
    await expect(J.savePolicy(await v(staff), { title: "x", version: "1.0", summary: "", body: "", mandatory: true }, staff.actor)).rejects.toMatchObject({ statusCode: 403 });
    await J.acknowledge(await v(pan), id, pan.actor);
    await J.acknowledge(await v(pan), id, pan.actor);
    const mine = (await J.policies(await v(pan))).find((p) => p.id === id)!;
    expect(mine.acknowledgedAt).not.toBeNull();
    expect(mine.required).toBe(0);
    const hrView = (await J.policies(await v(hrm))).find((p) => p.id === id)!;
    expect(hrView.acknowledged).toBe(1);
    expect(hrView.required).toBeGreaterThan(1);
    expect((await J.policyGaps(await v(hrm))).find((g) => g.employee === pan.name)?.missing ?? []).not.toContain(`Travel policy ${tag}`);

    await expect(J.savePolicy(await v(hrm), { id, title: `Travel policy ${tag}`, version: "1.0", summary: "How we book and claim work travel.", body: "Changed text without a new version.", mandatory: true }, hrm.actor)).rejects.toMatchObject({ statusCode: 422 });
    await J.savePolicy(await v(hrm), { id, title: `Travel policy ${tag}`, version: "1.1", summary: "How we book and claim work travel.", body: "Book through the office; claim within 60 days with receipts.", mandatory: true }, hrm.actor);
    expect((await J.policies(await v(pan))).find((p) => p.id === id)!.acknowledgedAt).toBeNull();
    expect((await J.policyGaps(await v(hrm))).find((g) => g.employee === pan.name)?.missing).toContain(`Travel policy ${tag}`);
  });

  it("HTTP: careers work without signing in; recruitment needs two-step sign-in", async () => {
    const list = await request(server).get("/api/v1/careers/jobs");
    expect(list.status).toBe(200);
    const status = await request(server).post("/api/v1/careers/status").send({ email: candidateEmail });
    expect(status.status).toBe(200);
    expect(status.body.data[0].label).toBe("Welcome to YPF");
    const offer = await request(server).get(`/api/v1/careers/offers/${token}`);
    expect(offer.body.data).toMatchObject({ status: "SIGNED" });

    expect((await request(server).get("/api/v1/hr/requisitions")).status).toBe(401);
    const cookie = await cookieFor(rec);
    const reqsRes = await request(server).get("/api/v1/hr/requisitions").set("Cookie", cookie);
    expect(reqsRes.status).toBe(200);
    expect(reqsRes.body.data.rows.some((r: { id: string }) => r.id === reqId)).toBe(true);
    const pol = await request(server).get("/api/v1/hr/policies").set("Cookie", cookie);
    expect(pol.status).toBe(200);
  });
});
