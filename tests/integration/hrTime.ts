/**
 * YPF People leave, timesheets and attendance against a real database:
 * leave in working days within the balance, decided by the line manager
 * (never yourself), who's away without reasons; timesheets filled from
 * clock-ins, adjusted and approved by HR (never their own); flagged clock-ins
 * reviewed by the manager or HR.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { type Actor, type SessionAuthState } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { HrRoles } from "@/modules/hr/policies";
import { ClockEntries, Departments, Employees, LeaveCarryOver, LeaveRequests, Timesheets } from "@/modules/hr/db/schema";
import { addDays, mondayOf, todayIso, workingDays } from "@/modules/hr/domain/ghanaLeave";
import * as R from "@/modules/hr/services/records";
import * as L from "@/modules/hr/services/leave";
import * as T from "@/modules/hr/services/time";
import { listPeopleNotifications } from "@/modules/hr/services/notifications";

const tag = randomUUID().slice(0, 8);
const pin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: new Date() });
const made: string[] = [];
const proof = { lat: null, lng: null, accuracy: null, siteId: null, siteName: null, distanceM: null, device: "test", hasPhoto: false };

async function person(label: string, role?: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: label, lastName: `Tim${tag}`, email: `hrt-${label.toLowerCase()}-${tag}@ypf.test` })
    .returning();
  made.push(c.id);
  if (role) await dbClient.db.insert(RoleAssignments).values({ constituentId: c.id, role, scopeType: "global" });
  return { id: c.id, email: c.email!, name: `${label} Tim${tag}`, actor: { type: "USER", constituentId: c.id } as Actor };
}

async function cookieFor(p: { id: string; email: string }) {
  const userId = randomUUID();
  const s = await createSession({ constituentId: p.id, userId });
  await dbClient.db.transaction((tx) => markMfaVerified(tx, s.id, "TOTP"));
  return `access_token=${encodeData({ id: userId, constituentId: p.id, email: p.email, fullName: "HR Test", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
}

describe("People leave and time", () => {
  let officer: Awaited<ReturnType<typeof person>>;
  let exec: Awaited<ReturnType<typeof person>>;
  let lead: Awaited<ReturnType<typeof person>>;
  let ama: Awaited<ReturnType<typeof person>>;
  let kofi: Awaited<ReturnType<typeof person>>;
  let dept: string;
  let leadEmp: string;
  let amaEmp: string;
  let kofiEmp: string;
  const v = (p: { id: string }) => R.viewerFor(p.id);
  const lastWeek = addDays(mondayOf(todayIso()), -7);

  beforeAll(async () => {
    [officer, exec, lead, ama, kofi] = await Promise.all([person("Efua", HrRoles.OFFICER), person("Nana", HrRoles.EXECUTIVE), person("Lead"), person("Ama"), person("Kofi")]);
    dept = (await R.saveDepartment(await v(officer), { name: `Time ${tag}` }, officer.actor)).id;
    const add = async (p: typeof ama, managerId?: string) =>
      (await R.createEmployee(await v(officer), { name: p.name, email: p.email, title: "Officer", departmentId: dept, managerId, contractType: "PERMANENT", hireDate: "2025-01-06" }, officer.actor, pin())).id;
    leadEmp = await add(lead);
    amaEmp = await add(ama, leadEmp);
    kofiEmp = await add(kofi, leadEmp);
    // Ama clocked in last Monday to Wednesday; no clock-out on Wednesday, and Tuesday was flagged.
    await dbClient.db.insert(ClockEntries).values([
      { constituentId: ama.id, app: "FINANCE", workDate: lastWeek, workplace: "OFFICE", place: "Office", clockInAt: new Date(`${lastWeek}T08:00:00Z`), clockOutAt: new Date(`${lastWeek}T17:00:00Z`), proofIn: proof },
      { constituentId: ama.id, app: "PEOPLE", workDate: addDays(lastWeek, 1), workplace: "FIELD", place: "Kumasi", clockInAt: new Date(`${addDays(lastWeek, 1)}T09:00:00Z`), clockOutAt: new Date(`${addDays(lastWeek, 1)}T13:00:00Z`), proofIn: proof, flags: ["1.2 km from the nearest site"] },
      { constituentId: ama.id, app: "PEOPLE", workDate: addDays(lastWeek, 2), workplace: "OFFICE", place: "Office", clockInAt: new Date(`${addDays(lastWeek, 2)}T08:00:00Z`), proofIn: proof },
    ]);
  });

  afterAll(async () => {
    const emps = [leadEmp, amaEmp, kofiEmp].filter(Boolean);
    if (emps.length) {
      await dbClient.db.delete(LeaveRequests).where(inArray(LeaveRequests.employeeId, emps));
      await dbClient.db.delete(LeaveCarryOver).where(inArray(LeaveCarryOver.employeeId, emps));
      await dbClient.db.delete(Timesheets).where(inArray(Timesheets.employeeId, emps));
      await dbClient.db.update(Employees).set({ managerId: null }).where(inArray(Employees.id, emps));
      await dbClient.db.delete(Employees).where(inArray(Employees.id, emps));
    }
    await dbClient.db.delete(ClockEntries).where(inArray(ClockEntries.constituentId, made));
    if (dept) await dbClient.db.delete(Departments).where(eq(Departments.id, dept));
    await dbClient.db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
    await dbClient.db.delete(schema.Constituents).where(inArray(schema.Constituents.id, made));
  });

  it("counts working days without weekends or public holidays", () => {
    expect(workingDays("2027-02-08", "2027-02-12")).toBe(5);
    expect(workingDays("2026-12-21", "2026-12-28")).toBe(5); // Christmas (Fri) out; Boxing Day is a Saturday
    expect(workingDays("2026-12-26", "2026-12-27")).toBe(0);
  });

  it("leave: within the balance, no overlaps, cover not away; the line manager decides, never yourself", async () => {
    const setup = L.leaveSetup(await v(ama));
    expect(setup.types.find((t) => t.code === "ANNUAL")).toMatchObject({ entitlement: 20 });

    await expect(L.requestLeave(await v(ama), { type: "ANNUAL", start: "2027-02-08", end: "2027-05-28", reason: "", reliefId: null, hasDocument: false }, ama.actor)).rejects.toMatchObject({ code: "NOT_ENOUGH_LEAVE" });
    await expect(L.requestLeave(await v(ama), { type: "SICK", start: "2027-02-08", end: "2027-02-09", reason: "", reliefId: null, hasDocument: false }, ama.actor)).rejects.toMatchObject({ statusCode: 422 });
    await expect(L.requestLeave(await v(ama), { type: "ANNUAL", start: "2027-02-06", end: "2027-02-07", reason: "", reliefId: null, hasDocument: false }, ama.actor)).rejects.toMatchObject({ statusCode: 422 });

    const kofiAway = await L.requestLeave(await v(kofi), { type: "ANNUAL", start: "2027-02-10", end: "2027-02-11", reason: "Family", reliefId: null, hasDocument: false }, kofi.actor);
    expect(kofiAway).toMatchObject({ days: 2, approverId: leadEmp, status: "PENDING" });
    await L.decideLeave(await v(lead), kofiAway.id, "APPROVE", "", lead.actor);

    await expect(L.requestLeave(await v(ama), { type: "ANNUAL", start: "2027-02-08", end: "2027-02-12", reason: "Trip", reliefId: kofiEmp, hasDocument: false }, ama.actor)).rejects.toMatchObject({ statusCode: 409 });
    const mine = await L.requestLeave(await v(ama), { type: "ANNUAL", start: "2027-02-08", end: "2027-02-12", reason: "Trip home", reliefId: leadEmp, hasDocument: false }, ama.actor);
    expect(mine).toMatchObject({ days: 5, reliefName: lead.name });
    await expect(L.requestLeave(await v(ama), { type: "ANNUAL", start: "2027-02-12", end: "2027-02-15", reason: "", reliefId: null, hasDocument: false }, ama.actor)).rejects.toMatchObject({ statusCode: 409 });

    const bal = (await L.balancesFor(amaEmp, 2027)).find((b) => b.code === "ANNUAL")!;
    expect(bal).toMatchObject({ entitled: 20, booked: 5, left: 15 });

    await expect(L.decideLeave(await v(ama), mine.id, "APPROVE", "", ama.actor)).rejects.toMatchObject({ code: "SOD_SELF" });
    await expect(L.decideLeave(await v(kofi), mine.id, "APPROVE", "", kofi.actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(L.decideLeave(await v(lead), mine.id, "REJECT", "", lead.actor)).rejects.toMatchObject({ statusCode: 422 });
    expect((await L.leaveRequests(await v(lead), "team")).map((l) => l.id)).toEqual(expect.arrayContaining([mine.id, kofiAway.id]));
    expect((await listPeopleNotifications(await v(lead))).some((n) => n.id === `leave:${mine.id}:wait`)).toBe(true);
    await L.decideLeave(await v(lead), mine.id, "REJECT", "Team offsite that week, try March", lead.actor);
    expect((await listPeopleNotifications(await v(ama))).some((n) => n.id === `leave:${mine.id}:rejected`)).toBe(true);

    await expect(L.leaveRequests(await v(ama), "all")).rejects.toMatchObject({ statusCode: 403 });
    expect((await L.leaveRequests(await v(exec), "all")).some((l) => l.id === kofiAway.id)).toBe(true);
    const away = await L.whoIsAway(await v(ama), "2027-02-01", "2027-02-28");
    const k = away.find((a) => a.id === kofiAway.id)!;
    expect(k).toMatchObject({ name: kofi.name, department: `Time ${tag}` });
    expect(JSON.stringify(k)).not.toContain("Family");

    await expect(L.cancelLeave(await v(ama), kofiAway.id, ama.actor)).rejects.toMatchObject({ statusCode: 403 });
    await L.cancelLeave(await v(kofi), kofiAway.id, kofi.actor);
    expect((await L.balancesFor(kofiEmp, 2027)).find((b) => b.code === "ANNUAL")!.left).toBe(20);
  });

  it("timesheets fill from clock-ins; HR adjusts and approves, never their own", async () => {
    const mine = await T.myTimesheets(await v(ama));
    const wk = mine.find((t) => t.weekStart === lastWeek)!;
    expect(wk).toMatchObject({ status: "SUBMITTED", total: 20, apps: expect.arrayContaining(["Finance", "People"]) });
    // Monday 9 h less lunch = 8; Tuesday 4 h (no lunch under 5 h); Wednesday no clock-out = 8.
    expect(wk.lines[0].hours.slice(0, 3)).toEqual([8, 4, 8]);
    expect(wk.notes.some((n) => n.includes("no clock-out"))).toBe(true);

    await expect(T.teamTimesheets(await v(lead))).rejects.toMatchObject({ statusCode: 403 });
    expect((await T.teamTimesheets(await v(officer))).some((t) => t.id === wk.id)).toBe(true);

    await expect(T.adjustTimesheetDay(await v(officer), wk.id, 2, 7.5, "no", officer.actor)).rejects.toMatchObject({ statusCode: 422 });
    await T.adjustTimesheetDay(await v(officer), wk.id, 2, 7.5, "Forgot to clock out, confirmed with Lead", officer.actor);
    const after = (await T.myTimesheets(await v(ama))).find((t) => t.id === wk.id)!;
    expect(after.total).toBe(19.5);

    await expect(T.decideTimesheet(await v(officer), wk.id, "RETURN", "", officer.actor)).rejects.toMatchObject({ statusCode: 422 });
    await T.decideTimesheet(await v(officer), wk.id, "APPROVE", "", officer.actor);
    await expect(T.adjustTimesheetDay(await v(officer), wk.id, 0, 1, "Too late to change", officer.actor)).rejects.toMatchObject({ statusCode: 409 });
    expect((await listPeopleNotifications(await v(ama))).some((n) => n.id === `ts:${wk.id}:approved`)).toBe(true);
    const hours = await T.hoursByProgramme(await v(ama));
    expect(hours.find((h) => h.programme === "General / admin")!.hours).toBeGreaterThanOrEqual(19.5);
    const s = await T.suggestTimesheet(await v(ama), lastWeek);
    expect(s.lines[0].hours[2]).toBe(7.5);
  });

  it("flagged clock-ins: their manager or HR reviews, never their own", async () => {
    const team = await T.attendance(await v(lead));
    const flagged = team.find((c) => c.employeeId === amaEmp && c.flags.length)!;
    expect(flagged).toMatchObject({ employeeName: ama.name, review: null });
    expect(await T.attendance(await v(kofi))).toEqual([]);
    expect((await listPeopleNotifications(await v(lead))).some((n) => n.id === `clock:${flagged.id}:flag`)).toBe(true);
    await expect(T.reviewClock(await v(kofi), flagged.id, true, "", kofi.actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(T.reviewClock(await v(lead), flagged.id, false, "why", lead.actor)).rejects.toMatchObject({ statusCode: 422 });
    await T.reviewClock(await v(lead), flagged.id, false, "Which partner were you visiting?", lead.actor);
    expect((await T.attendance(await v(officer))).find((c) => c.id === flagged.id)!.review).toMatchObject({ status: "QUERIED" });
    expect((await listPeopleNotifications(await v(ama))).some((n) => n.id === `clock:${flagged.id}:queried`)).toBe(true);
  });

  it("year end carries up to 5 annual-leave days over", async () => {
    const r = await L.carryOverLeave(2027);
    expect(r.people).toBeGreaterThan(0);
    const [row] = await dbClient.db.select().from(LeaveCarryOver).where(eq(LeaveCarryOver.employeeId, kofiEmp));
    expect(row).toMatchObject({ year: 2028, type: "ANNUAL", days: 5, expired: 15 });
    expect((await L.balancesFor(kofiEmp, 2028)).find((b) => b.code === "ANNUAL")!.entitled).toBe(25);
  });

  it("the HTTP routes need two-step sign-in", async () => {
    const cookie = await cookieFor(ama);
    expect((await request(server).get("/api/v1/hr/leave/me").set("Cookie", cookie)).body.data.balances).toHaveLength(7);
    expect((await request(server).get("/api/v1/hr/leave/requests?scope=all").set("Cookie", cookie)).status).toBe(403);
    expect((await request(server).get("/api/v1/hr/timesheets").set("Cookie", cookie)).status).toBe(403);
    expect((await request(server).get("/api/v1/hr/timesheets/me").set("Cookie", cookie)).status).toBe(200);
    expect((await request(server).get("/api/v1/hr/leave/away?start=2027-02-01&end=2027-02-28").set("Cookie", cookie)).status).toBe(200);
  });
});
