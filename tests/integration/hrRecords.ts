/**
 * YPF People staff records against a real database: the organisation, adding
 * staff (linked to their login, pay encrypted), who sees personal details and
 * pay, job changes (decided by someone else, inside the grade band, with the
 * PIN) and salary account changes (checked by someone else, how they checked,
 * then a waiting period). Restricted values never reach the audit log.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { eq, inArray, like, or } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { type Actor, type SessionAuthState } from "@/modules/core/public";
import { AuditEvents, RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { HrRoles } from "@/modules/hr/policies";
import { BankChanges, Departments, Employees, Grades, JobChanges, Positions } from "@/modules/hr/db/schema";
import * as R from "@/modules/hr/services/records";
import { listPeopleNotifications, markPeopleNotificationsRead } from "@/modules/hr/services/notifications";

const tag = randomUUID().slice(0, 8);
const pin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: new Date() });
const noPin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: null });
const made: string[] = [];

async function person(label: string, role?: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: label, lastName: `Rec${tag}`, email: `hr-${label.toLowerCase()}-${tag}@ypf.test` })
    .returning();
  made.push(c.id);
  if (role) await dbClient.db.insert(RoleAssignments).values({ constituentId: c.id, role, scopeType: "global" });
  return { id: c.id, email: c.email!, name: `${label} Rec${tag}`, actor: { type: "USER", constituentId: c.id } as Actor };
}

async function cookieFor(p: { id: string; email: string }, mfa = true) {
  const userId = randomUUID();
  const s = await createSession({ constituentId: p.id, userId });
  if (mfa) await dbClient.db.transaction((tx) => markMfaVerified(tx, s.id, "TOTP"));
  return `access_token=${encodeData({ id: userId, constituentId: p.id, email: p.email, fullName: "HR Test", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
}

describe("People staff records", () => {
  let manager: Awaited<ReturnType<typeof person>>;
  let officer: Awaited<ReturnType<typeof person>>;
  let payroll: Awaited<ReturnType<typeof person>>;
  let ama: Awaited<ReturnType<typeof person>>;
  let kofi: Awaited<ReturnType<typeof person>>;
  let outsider: Awaited<ReturnType<typeof person>>;
  let dept: string;
  let g3: string;
  let g4: string;
  let pos: string;
  let amaEmp: string;
  let kofiEmp: string;
  const v = (p: { id: string }) => R.viewerFor(p.id);

  beforeAll(async () => {
    [manager, officer, payroll, ama, kofi, outsider] = await Promise.all([
      person("Mansa", HrRoles.MANAGER),
      person("Efua", HrRoles.OFFICER),
      person("Yaw", HrRoles.PAYROLL_OFFICER),
      person("Ama"),
      person("Kofi"),
      person("Out"),
    ]);
  });

  afterAll(async () => {
    const emps = (
      await dbClient.db.select({ id: Employees.id }).from(Employees).where(or(inArray(Employees.constituentId, made), like(Employees.email, `%-${tag}@import.test`)))
    ).map((e) => e.id);
    if (emps.length) {
      await dbClient.db.delete(BankChanges).where(inArray(BankChanges.employeeId, emps));
      await dbClient.db.delete(JobChanges).where(inArray(JobChanges.employeeId, emps));
      await dbClient.db.update(Employees).set({ managerId: null }).where(inArray(Employees.id, emps));
      await dbClient.db.delete(Employees).where(inArray(Employees.id, emps));
    }
    if (pos) await dbClient.db.delete(Positions).where(eq(Positions.id, pos));
    if (dept) await dbClient.db.delete(Departments).where(eq(Departments.id, dept));
    await dbClient.db.delete(Departments).where(eq(Departments.name, `Imported ${tag}`));
    await dbClient.db.delete(Grades).where(or(eq(Grades.id, g3 ?? randomUUID()), eq(Grades.id, g4 ?? randomUUID())));
    await dbClient.db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
    await dbClient.db.delete(schema.Constituents).where(inArray(schema.Constituents.id, made));
  });

  it("works out who may do what from People roles", async () => {
    expect(await v(manager)).toMatchObject({ staff: true, manage: true, pay: true, approveJobChange: true, settings: true });
    expect(await v(officer)).toMatchObject({ staff: true, manage: true, pay: false, approveJobChange: false });
    expect(await v(payroll)).toMatchObject({ staff: true, manage: false, pay: true });
    expect(await v(outsider)).toMatchObject({ staff: false, manage: false, pay: false });
    await expect(R.listEmployees(await v(outsider))).rejects.toMatchObject({ code: "NOT_STAFF" });
  });

  it("HR builds the organisation; pay bands need someone who sees pay and the PIN", async () => {
    dept = (await R.saveDepartment(await v(officer), { name: `Programmes ${tag}` }, officer.actor)).id;
    await expect(R.saveDepartment(await v(officer), { name: `programmes ${tag}` }, officer.actor)).rejects.toMatchObject({ statusCode: 409 });
    const band = { code: `G3${tag.slice(0, 4)}`.toUpperCase().slice(0, 10), name: "Officer", min: "3000", mid: "4000", max: "5000" };
    await expect(R.saveGrade(await v(officer), band, officer.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await expect(R.saveGrade(await v(manager), band, manager.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await expect(R.saveGrade(await v(manager), { ...band, min: "6000" }, manager.actor, pin())).rejects.toMatchObject({ statusCode: 422 });
    g3 = (await R.saveGrade(await v(manager), band, manager.actor, pin())).id;
    g4 = (await R.saveGrade(await v(manager), { code: `G4${tag.slice(0, 4)}`.toUpperCase(), name: "Senior", min: "5000", mid: "6500", max: "8000" }, manager.actor, pin())).id;
    pos = (await R.savePosition(await v(officer), { title: "Programme Officer", departmentId: dept, gradeId: g3, funding: [{ projectId: null, pct: 100 }] }, officer.actor)).id;
    await expect(R.savePosition(await v(officer), { title: "Bad", departmentId: dept, gradeId: g3, funding: [{ projectId: null, pct: 60 }] }, officer.actor)).rejects.toMatchObject({ statusCode: 422 });
    const grades = await R.listGrades(await v(kofi).then((x) => ({ ...x, staff: true })));
    expect(grades.find((g) => g.id === g3)).toMatchObject({ min: "", max: "" });
  });

  it("adds staff linked to their login; only someone who sees pay sets starting pay, with the PIN", async () => {
    const base = { title: "Programme Officer", departmentId: dept, positionId: pos, contractType: "PERMANENT" as const, hireDate: "2026-01-05" };
    await expect(R.createEmployee(await v(officer), { ...base, name: ama.name, email: ama.email, pay: { basic: "4000", allowances: [] } }, officer.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await expect(R.createEmployee(await v(manager), { ...base, name: ama.name, email: ama.email, pay: { basic: "4000", allowances: [] } }, manager.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    const a = await R.createEmployee(
      await v(manager),
      { ...base, name: ama.name, email: ama.email.toUpperCase(), personal: { dob: "1995-04-02", ghanaCard: "GHA-123456789-0" }, pay: { basic: "4000", allowances: [{ code: "TRANSPORT", amount: "300" }] } },
      manager.actor,
      pin(),
    );
    expect(a).toMatchObject({ linkedLogin: true });
    expect(a.employeeNo).toMatch(/^EMP-GH-\d{4,}$/);
    amaEmp = a.id;
    await expect(R.createEmployee(await v(officer), { ...base, name: ama.name, email: ama.email }, officer.actor, pin())).rejects.toMatchObject({ code: "ALREADY_STAFF" });
    kofiEmp = (await R.createEmployee(await v(officer), { title: "Programme Lead", departmentId: dept, contractType: "PERMANENT", hireDate: "2025-03-01", name: kofi.name, email: kofi.email }, officer.actor, pin())).id;
    await R.updateEmployee(await v(officer), amaEmp, { managerId: kofiEmp }, officer.actor);
    await expect(R.updateEmployee(await v(officer), amaEmp, { managerId: amaEmp }, officer.actor)).rejects.toMatchObject({ statusCode: 422 });

    // Stored encrypted: no salary or Ghana Card in the row in the clear.
    const [row] = await dbClient.db.select().from(Employees).where(eq(Employees.id, amaEmp));
    expect(JSON.stringify(row)).not.toContain("4000");
    expect(JSON.stringify(row)).not.toContain("123456789");
    expect((await dbClient.db.select().from(Positions).where(eq(Positions.id, pos)))[0].status).toBe("FILLED");
  });

  it("shows personal details and pay only to those who may see them", async () => {
    const asSelf = await R.getEmployee(await v(ama), amaEmp, ama.actor);
    expect(asSelf.pay).toMatchObject({ basic: "4000.00", gross: "4300.00" });
    expect(asSelf.pay?.allowances[0].name).toBeTruthy();
    expect(asSelf.personal?.ghanaCard).toBe("GHA-123456789-0");

    const asOfficer = await R.getEmployee(await v(officer), amaEmp, officer.actor);
    expect(asOfficer).toMatchObject({ canSeePersonal: true, canSeePay: false, pay: null });

    const asPayroll = await R.getEmployee(await v(payroll), amaEmp, payroll.actor);
    expect(asPayroll).toMatchObject({ canSeePersonal: false, personal: null });
    expect(asPayroll.pay?.basic).toBe("4000.00");

    const asManager = await R.getEmployee(await v(kofi), amaEmp, kofi.actor);
    expect(asManager).toMatchObject({ isMyReport: true, pay: null, personal: null });
    expect(asManager.emergencyContact.phone).toBe("");

    expect((await R.me(await v(ama)))?.id).toBe(amaEmp);
    expect(await R.whoAmI(await v(kofi))).toEqual({ employeeId: kofiEmp, reports: 1 });
  });

  it("job changes: their manager proposes inside the band, the HR Manager decides with the PIN", async () => {
    const change = { employeeId: amaEmp, type: "PROMOTION" as const, title: "Senior Programme Officer", gradeId: g4, effectiveDate: "2027-01-01", reason: "Led the Volta expansion this year" };
    await expect(R.requestJobChange(await v(ama), change, ama.actor)).rejects.toMatchObject({ code: "SOD_SELF" });
    await expect(R.requestJobChange(await v(payroll), change, payroll.actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(R.requestJobChange(await v(kofi), { ...change, basic: "9000" }, kofi.actor)).rejects.toMatchObject({ code: "OUT_OF_BAND" });
    const { id } = await R.requestJobChange(await v(kofi), { ...change, basic: "6000" }, kofi.actor);
    await expect(R.requestJobChange(await v(officer), { ...change, basic: "6000" }, officer.actor)).rejects.toMatchObject({ code: "ALREADY_PENDING" });

    const [stored] = await dbClient.db.select().from(JobChanges).where(eq(JobChanges.id, id));
    expect(JSON.stringify(stored.fromValues) + JSON.stringify(stored.toValues)).not.toContain("6000");

    const officerView = (await R.listJobChanges(await v(officer))).find((j) => j.id === id)!;
    expect(officerView.to.basic).toBeUndefined();
    expect(officerView.summary).toContain("pay change");

    await expect(R.decideJobChange(await v(officer), id, "APPROVE", "", officer.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await expect(R.decideJobChange(await v(manager), id, "APPROVE", "", manager.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await expect(R.decideJobChange(await v(manager), id, "REJECT", "", manager.actor, pin())).rejects.toMatchObject({ statusCode: 422 });
    await R.decideJobChange(await v(manager), id, "APPROVE", "", manager.actor, pin());

    const after = await R.getEmployee(await v(ama), amaEmp, ama.actor);
    expect(after).toMatchObject({ title: "Senior Programme Officer", gradeCode: expect.stringMatching(/^G4/) });
    expect(after.pay).toMatchObject({ basic: "6000.00", gross: "6300.00" });
    expect(after.history[0]).toMatchObject({ status: "APPROVED", from: { basic: "4000.00" }, to: { basic: "6000.00" } });

    // HR's own proposal can't be approved by its proposer.
    const own = await R.requestJobChange(await v(manager), { employeeId: kofiEmp, type: "CONTRACT_RENEWAL", contractEnd: "2028-12-31", effectiveDate: "2027-01-01", reason: "Renewal for the next grant cycle" }, manager.actor);
    await expect(R.decideJobChange(await v(manager), own.id, "APPROVE", "", manager.actor, pin())).rejects.toMatchObject({ code: "SOD_SELF" });
  });

  it("salary account changes: you ask with the PIN, HR checks it (never their own), then pay waits", async () => {
    await expect(R.requestBankChange(await v(ama), { kind: "MOMO", provider: "MTN", number: "12345", accountName: "AMA" }, ama.actor, pin())).rejects.toMatchObject({ statusCode: 422 });
    await expect(R.requestBankChange(await v(ama), { kind: "MOMO", provider: "MTN", number: "0241234567", accountName: "AMA" }, ama.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    const req1 = await R.requestBankChange(await v(ama), { kind: "MOMO", provider: "MTN MoMo", number: "024 123 4567", accountName: "Someone Else" }, ama.actor, pin());
    expect(req1).toMatchObject({ status: "PENDING", numberMasked: "••••4567" });
    expect(req1.flags.some((f) => f.includes("doesn't look like"))).toBe(true);
    await expect(R.requestBankChange(await v(ama), { kind: "MOMO", provider: "MTN", number: "0241234567", accountName: "AMA" }, ama.actor, pin())).rejects.toMatchObject({ code: "ALREADY_PENDING" });

    await expect(R.decideBankChange(await v(payroll), req1.id, "APPROVE", "Called her on file", payroll.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await expect(R.decideBankChange(await v(officer), req1.id, "APPROVE", "ok", officer.actor, pin())).rejects.toMatchObject({ statusCode: 422 });
    await expect(R.decideBankChange(await v(officer), req1.id, "APPROVE", "Called her on the number on file", officer.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    const d = await R.decideBankChange(await v(officer), req1.id, "APPROVE", "Called her on the number on file", officer.actor, pin());
    const hours = (new Date(d.activeFrom!).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(47);

    const mine = await R.getEmployee(await v(ama), amaEmp, ama.actor);
    expect(mine.bank).toMatchObject({ kind: "MOMO", numberMasked: "••••4567", usable: false });
    const [row] = await dbClient.db.select().from(Employees).where(eq(Employees.id, amaEmp));
    expect(JSON.stringify(row)).not.toContain("0241234567");

    // Kofi uses the same number: flagged as a duplicate.
    const dup = await R.requestBankChange(await v(kofi), { kind: "MOMO", provider: "MTN", number: "0241234567", accountName: kofi.name }, kofi.actor, pin());
    expect(dup.flags.some((f) => f.includes("already used by"))).toBe(true);
    await R.decideBankChange(await v(officer), dup.id, "REJECT", "Number belongs to someone else", officer.actor, pin());
  });

  it("never writes salaries or account numbers to the audit log", async () => {
    const events = await dbClient.db.select().from(AuditEvents).where(inArray(AuditEvents.actorId, [manager.id, officer.id, kofi.id, ama.id]));
    expect(events.length).toBeGreaterThan(5);
    const text = JSON.stringify(events);
    for (const secret of ["4000.00", "6000.00", "0241234567", "123456789"]) expect(text).not.toContain(secret);
  });

  it("the People audit log is for the HR Manager and auditors, with names, not values", async () => {
    await expect(R.hrAuditLog(await v(officer))).rejects.toMatchObject({ statusCode: 403 });
    const log = await R.hrAuditLog(await v(manager));
    const mine = log.events.filter((e) => e.target === ama.name);
    expect(mine.map((e) => e.action)).toEqual(expect.arrayContaining(["employee.created", "job_change.approved", "employee.bank_change_approved"]));
    expect(mine.find((e) => e.action === "employee.bank_change_approved")?.detail).toContain("••••4567");
    expect(JSON.stringify(log)).not.toContain("0241234567");
  });

  it("the HTTP routes need two-step sign-in and apply the same rules", async () => {
    await request(server).get("/api/v1/hr/employees").set("Cookie", await cookieFor(officer, false)).expect(403);
    const list = await request(server).get("/api/v1/hr/employees").set("Cookie", await cookieFor(officer)).expect(200);
    const a = list.body.data.find((e: { id: string }) => e.id === amaEmp);
    expect(a).toMatchObject({ canSeePay: false, pay: null });
    const who = await request(server).get("/api/v1/hr/whoami").set("Cookie", await cookieFor(kofi)).expect(200);
    expect(who.body.data).toMatchObject({ employeeId: kofiEmp, reports: 1, can: { staff: true, manage: false } });
    await request(server).get("/api/v1/hr/employees").set("Cookie", await cookieFor(outsider)).expect(403);
    await request(server).get("/api/v1/hr/bank-changes").set("Cookie", await cookieFor(kofi)).expect(403);
  });

  it("job history and the audit log carry real names", async () => {
    const e = await R.getEmployee(await v(ama), amaEmp, ama.actor);
    const promo = e.history.find((h) => h.status === "APPROVED")!;
    expect(promo).toMatchObject({ requestedByName: kofi.name, decidedByName: manager.name });
    const log = await R.hrAuditLog(await v(manager));
    expect(log.events.find((x) => x.actor === manager.id)?.actorName).toBe(manager.name);
  });

  it("notifications: what's waiting for you and decisions about you, read once marked", async () => {
    const amaNotes = await listPeopleNotifications(await v(ama));
    expect(amaNotes.map((n) => n.title)).toEqual(expect.arrayContaining(["Your promotion was approved", "Your salary account change was approved"]));
    expect(JSON.stringify(amaNotes)).not.toContain("6000");
    const kofiNotes = await listPeopleNotifications(await v(kofi));
    expect(kofiNotes.some((n) => n.title === `Job change approved: ${ama.name}`)).toBe(true);
    expect(kofiNotes.some((n) => n.title === "Your salary account change was rejected")).toBe(true);
    // The manager's own renewal proposal is not "waiting for them".
    expect((await listPeopleNotifications(await v(manager))).some((n) => n.id.endsWith(":wait") && n.title.includes(kofi.name))).toBe(false);
    await markPeopleNotificationsRead(await v(ama));
    expect((await listPeopleNotifications(await v(ama))).every((n) => n.read)).toBe(true);
    const http = await request(server).get("/api/v1/hr/notifications").set("Cookie", await cookieFor(ama)).expect(200);
    expect(http.body.data.length).toBe(amaNotes.length);
  });

  it("imports a staff list: checks every row, then adds all of it or nothing", async () => {
    const newbie = await person("Newbie");
    const lead = `lead-${tag}@import.test`;
    const good = [
      { name: "Akua Import Lead", title: "Research Lead", email: lead, department: `Imported ${tag}`, contract: "Permanent", startDate: "03/02/2025", ghanaCard: "GHA-987654321-1" },
      { name: newbie.name, title: "Research Officer", email: newbie.email, department: `Imported ${tag}`, contract: "fixed-term", startDate: "2026-01-12", contractEnd: "2027-01-11", managerEmail: lead, basic: "3,200.00" },
    ];
    const bad = [...good, { name: "X", title: "", email: lead, department: "", contract: "casual", startDate: "soon", managerEmail: "nobody@nowhere.test" }];
    const preview = await R.importEmployees(await v(manager), bad, false, manager.actor, pin());
    expect(preview.ok).toBe(false);
    expect(preview.newDepartments).toEqual([`Imported ${tag}`]);
    expect(preview.rows[2].errors.join(" ")).toMatch(/Full name.*Job title.*row 2.*Department.*Contract.*Start date.*Manager/);
    expect(preview.rows[1].notes[0]).toBe("Linked to their YPF login");
    await expect(R.importEmployees(await v(manager), bad, true, manager.actor, pin())).rejects.toMatchObject({ code: "IMPORT_INVALID" });
    await expect(R.importEmployees(await v(officer), good, false, officer.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await expect(R.importEmployees(await v(manager), good, true, manager.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    expect(await dbClient.db.select().from(Employees).where(like(Employees.email, `%-${tag}@import.test`))).toHaveLength(0);

    const done = await R.importEmployees(await v(manager), good, true, manager.actor, pin());
    expect(done.created).toBe(2);
    const added = (await R.listEmployees(await v(manager))).filter((e) => e.departmentName === `Imported ${tag}`);
    const leadRow = added.find((e) => e.email === lead)!;
    const newRow = added.find((e) => e.email === newbie.email)!;
    expect(leadRow).toMatchObject({ hireDate: "2025-02-03", constituentId: null, personal: { ghanaCard: "GHA-987654321-1" } });
    expect(newRow).toMatchObject({ constituentId: newbie.id, managerId: leadRow.id, contractType: "FIXED", contractEnd: "2027-01-11" });
    expect(newRow.pay?.basic).toBe("3200.00");
    // Running it again finds everyone already there.
    const again = await R.importEmployees(await v(manager), good, false, manager.actor, pin());
    expect(again.rows.every((r) => r.errors.includes("Already on the staff list"))).toBe(true);
  });
});
