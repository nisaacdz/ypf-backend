/**
 * YPF People paperwork against a real database: documents (uploaded files
 * checked from their bytes, checked by someone else in HR, medical ones hidden
 * from auditors), probation (check-ins by their manager, decided by the HR
 * Manager, a confirmation letter issued), contracts and the compliance
 * calendar, and HR letters (salary letters only by the HR Manager, with the PIN).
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
import { ComplianceDone, Departments, EmployeeDocuments, Employees, HrLetters, PeopleFiles, Probations } from "@/modules/hr/db/schema";
import * as R from "@/modules/hr/services/records";
import * as D from "@/modules/hr/services/documents";
import * as P from "@/modules/hr/services/probation";
import * as L from "@/modules/hr/services/letters";
import { listPeopleNotifications } from "@/modules/hr/services/notifications";

const tag = randomUUID().slice(0, 8);
const pin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: new Date() });
const noPin = (): SessionAuthState => ({ sessionId: "s", aal: 2, mfaVerifiedAt: new Date(), approvalPinAt: null });
const made: string[] = [];
const stored = new Map<string, Buffer>();
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");
const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

async function person(label: string, role?: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: label, lastName: `Pap${tag}`, email: `hrp-${label.toLowerCase()}-${tag}@ypf.test` })
    .returning();
  made.push(c.id);
  if (role) await dbClient.db.insert(RoleAssignments).values({ constituentId: c.id, role, scopeType: "global" });
  return { id: c.id, email: c.email!, name: `${label} Pap${tag}`, actor: { type: "USER", constituentId: c.id } as Actor };
}

async function cookieFor(p: { id: string; email: string }) {
  const userId = randomUUID();
  const s = await createSession({ constituentId: p.id, userId });
  await dbClient.db.transaction((tx) => markMfaVerified(tx, s.id, "TOTP"));
  return `access_token=${encodeData({ id: userId, constituentId: p.id, email: p.email, fullName: "HR Test", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
}

describe("People paperwork", () => {
  let manager: Awaited<ReturnType<typeof person>>;
  let officer: Awaited<ReturnType<typeof person>>;
  let auditor: Awaited<ReturnType<typeof person>>;
  let ama: Awaited<ReturnType<typeof person>>;
  let kofi: Awaited<ReturnType<typeof person>>;
  let dept: string;
  let amaEmp: string;
  let kofiEmp: string;
  const v = (p: { id: string }) => R.viewerFor(p.id);

  beforeAll(async () => {
    D.setPeopleStorage(
      async (f) => {
        const id = `test/${randomUUID()}`;
        stored.set(id, f.buffer);
        return { externalId: id };
      },
      async (id) => `https://files.test/${id}?sig=x`,
    );
    [manager, officer, auditor, ama, kofi] = await Promise.all([
      person("Mansa", HrRoles.MANAGER),
      person("Efua", HrRoles.OFFICER),
      person("Aud", HrRoles.AUDITOR),
      person("Ama"),
      person("Kofi"),
    ]);
    dept = (await R.saveDepartment(await v(officer), { name: `Paperwork ${tag}` }, officer.actor)).id;
    kofiEmp = (
      await R.createEmployee(await v(manager), { name: kofi.name, email: kofi.email, title: "Programme Lead", departmentId: dept, contractType: "PERMANENT", hireDate: "2024-03-01" }, manager.actor, pin())
    ).id;
    amaEmp = (
      await R.createEmployee(
        await v(manager),
        {
          name: ama.name,
          email: ama.email,
          title: "Programme Officer",
          departmentId: dept,
          managerId: kofiEmp,
          contractType: "FIXED",
          hireDate: iso(-80),
          contractEnd: iso(40),
          probationEnd: iso(10),
          pay: { basic: "4000", allowances: [{ code: "TRANSPORT", amount: "300" }] },
        },
        manager.actor,
        pin(),
      )
    ).id;
  });

  afterAll(async () => {
    const emps = (await dbClient.db.select({ id: Employees.id }).from(Employees).where(inArray(Employees.constituentId, made))).map((e) => e.id);
    if (emps.length) {
      await dbClient.db.delete(EmployeeDocuments).where(inArray(EmployeeDocuments.employeeId, emps));
      await dbClient.db.delete(Probations).where(inArray(Probations.employeeId, emps));
      await dbClient.db.delete(HrLetters).where(inArray(HrLetters.employeeId, emps));
      await dbClient.db.delete(ComplianceDone).where(inArray(ComplianceDone.itemId, emps.map((id) => `pe-${id}-${iso(10)}`)));
      await dbClient.db.update(Employees).set({ managerId: null }).where(inArray(Employees.id, emps));
      await dbClient.db.delete(Employees).where(inArray(Employees.id, emps));
    }
    await dbClient.db.delete(PeopleFiles).where(inArray(PeopleFiles.uploadedBy, made));
    if (dept) await dbClient.db.delete(Departments).where(eq(Departments.id, dept));
    await dbClient.db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
    await dbClient.db.delete(schema.Constituents).where(inArray(schema.Constituents.id, made));
  });

  it("documents: files checked from their bytes; staff add their own, someone else in HR checks them", async () => {
    await expect(D.uploadPeopleFile(await v(ama), { buffer: Buffer.from("MZ not a pdf at all"), originalname: "cv.pdf" }, ama.actor)).rejects.toMatchObject({ code: "UNSUPPORTED_FILE" });
    const f = await D.uploadPeopleFile(await v(ama), { buffer: PDF, originalname: "ghana-card.pdf" }, ama.actor);
    expect(stored.size).toBe(1);
    // Someone else's upload can't be attached.
    await expect(D.addDocument(await v(officer), { employeeId: amaEmp, category: "ID", name: "Ghana Card", fileId: f.id, expiresAt: null }, officer.actor)).rejects.toMatchObject({ statusCode: 422 });
    // Staff can't add to someone else's file.
    await expect(D.addDocument(await v(ama), { employeeId: kofiEmp, category: "ID", name: "Ghana Card", fileId: f.id, expiresAt: null }, ama.actor)).rejects.toMatchObject({ statusCode: 403 });
    const doc = await D.addDocument(await v(ama), { category: "ID", name: "Ghana Card", fileId: f.id, expiresAt: iso(60) }, ama.actor);
    expect(doc).toMatchObject({ status: "PENDING_CHECK", employeeId: amaEmp, fileName: "ghana-card.pdf" });
    await expect(D.addDocument(await v(ama), { category: "ID", name: "Again", fileId: f.id, expiresAt: null }, ama.actor)).rejects.toMatchObject({ statusCode: 409 });

    expect((await D.documentsToCheck(await v(officer))).map((d) => d.id)).toContain(doc.id);
    await expect(D.checkDocument(await v(officer), doc.id, false, "", officer.actor)).rejects.toMatchObject({ statusCode: 422 });
    await expect(D.checkDocument(await v(ama), doc.id, true, "", ama.actor)).rejects.toMatchObject({ statusCode: 403 });
    await D.checkDocument(await v(officer), doc.id, true, "", officer.actor);
    await expect(D.checkDocument(await v(officer), doc.id, true, "", officer.actor)).rejects.toMatchObject({ statusCode: 409 });

    // What HR adds for someone counts as checked; medical is hidden from auditors.
    const mf = await D.uploadPeopleFile(await v(officer), { buffer: PDF, originalname: "sick-note.pdf" }, officer.actor);
    const med = await D.addDocument(await v(officer), { employeeId: amaEmp, category: "MEDICAL", name: "Sick note", fileId: mf.id, expiresAt: null }, officer.actor);
    expect(med).toMatchObject({ status: "VERIFIED", restricted: true });
    expect((await D.listDocuments(await v(auditor), amaEmp)).map((d) => d.id)).toEqual([doc.id]);
    expect((await D.listDocuments(await v(ama))).length).toBe(2);
    await expect(D.listDocuments(await v(kofi), amaEmp)).rejects.toMatchObject({ statusCode: 403 });

    const link = await D.documentLink(await v(ama), doc.id, ama.actor);
    expect(link).toMatchObject({ fileName: "ghana-card.pdf", mimeType: "application/pdf" });
    expect(link.url).toContain("https://files.test/");
    await expect(D.documentLink(await v(auditor), med.id, auditor.actor)).rejects.toMatchObject({ statusCode: 404 });

    const notes = await listPeopleNotifications(await v(ama));
    expect(notes.some((n) => n.id === `doc:${doc.id}:checked`)).toBe(true);
  });

  it("probation: their manager records check-ins; the HR Manager confirms and a letter is issued", async () => {
    const list = await P.listProbations(await v(kofi));
    const p = list.find((x) => x.employeeId === amaEmp)!;
    expect(p).toBeTruthy();
    expect(p.checkins.map((c) => c.day)).toEqual([30, 60, 90]);
    expect(p.checkins[2].due).toBe(iso(10)); // capped at the end date
    expect((await P.listProbations(await v(ama))).map((x) => x.id)).toEqual([p.id]);

    await expect(P.saveCheckin(await v(ama), p.id, 30, 4, "I think I'm doing well", ama.actor)).rejects.toMatchObject({ code: "SOD_SELF" });
    await expect(P.saveCheckin(await v(kofi), p.id, 30, 6, "Doing well so far", kofi.actor)).rejects.toMatchObject({ statusCode: 422 });
    await P.saveCheckin(await v(kofi), p.id, 30, 4, "Settling in well, good with partners", kofi.actor);

    await expect(P.decideProbation(await v(officer), p.id, "CONFIRMED", "Met every goal set", undefined, officer.actor, pin())).rejects.toMatchObject({ statusCode: 403 });
    await expect(P.decideProbation(await v(manager), p.id, "ENDED", "Did not meet the goals", undefined, manager.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await expect(P.decideProbation(await v(manager), p.id, "EXTENDED", "Needs more time", iso(5), manager.actor, pin())).rejects.toMatchObject({ statusCode: 422 });
    await P.decideProbation(await v(manager), p.id, "EXTENDED", "Needs more time on reporting", iso(20), manager.actor, pin());
    expect((await dbClient.db.select().from(Employees).where(eq(Employees.id, amaEmp)))[0].probationEnd).toBe(iso(20));

    const res = await P.decideProbation(await v(manager), p.id, "CONFIRMED", "Reporting is now on time", undefined, manager.actor, pin());
    expect(res.letter).toMatch(/^HR-GH-\d{4}-\d{3,}$/);
    expect((await dbClient.db.select().from(Employees).where(eq(Employees.id, amaEmp)))[0].probationEnd).toBeNull();
    const letters = await L.listLetters(await v(ama), amaEmp);
    expect(letters[0]).toMatchObject({ type: "PROBATION", status: "ISSUED", number: res.letter });
    expect(letters[0].body).toContain("confirm your appointment");
    expect((await listPeopleNotifications(await v(ama))).some((n) => n.id === `prob:${p.id}:decided`)).toBe(true);
    // Confirmed: no new review is opened.
    expect((await P.listProbations(await v(ama))).filter((x) => !x.outcome)).toEqual([]);
  });

  it("contracts and the compliance calendar are for HR and payroll", async () => {
    await expect(P.listContracts(await v(kofi))).rejects.toMatchObject({ statusCode: 403 });
    const c = (await P.listContracts(await v(officer))).find((x) => x.employeeId === amaEmp)!;
    expect(c).toMatchObject({ type: "FIXED", end: iso(40), daysLeft: 40 });

    await expect(P.complianceCalendar(await v(kofi))).rejects.toMatchObject({ statusCode: 403 });
    const items = await P.complianceCalendar(await v(officer));
    const end = items.find((i) => i.id === `ce-${amaEmp}-${iso(40)}`)!;
    expect(end).toMatchObject({ kind: "CONTRACT_END", severity: "WARN", done: false });
    expect(items.some((i) => i.kind === "DOCUMENT_EXPIRY" && i.title.includes(ama.name))).toBe(true);
    expect(items.filter((i) => i.kind === "PAYE_DUE")).toHaveLength(3);

    await P.markCompliance(await v(officer), end.id, true, officer.actor);
    expect((await P.complianceCalendar(await v(officer))).find((i) => i.id === end.id)!.done).toBe(true);
    await P.markCompliance(await v(officer), end.id, false, officer.actor);
    expect((await P.complianceCalendar(await v(officer))).find((i) => i.id === end.id)!.done).toBe(false);
  });

  it("letters: staff ask, HR drafts and issues; salary letters only by the HR Manager with the PIN", async () => {
    const asked = await L.requestLetter(await v(ama), { type: "EMPLOYMENT", addressee: "The Embassy", purpose: "Visa application" }, ama.actor);
    expect(asked).toMatchObject({ status: "REQUESTED", number: null });
    await expect(L.listLetters(await v(ama))).rejects.toMatchObject({ statusCode: 403 });
    expect((await L.listLetters(await v(officer))).map((l) => l.id)).toContain(asked.id);

    const draft = await L.draftLetter(await v(officer), asked.id);
    expect(draft.body).toContain(ama.name);
    expect(draft.body).toContain("Visa application");
    await expect(L.issueLetter(await v(officer), asked.id, "too short", officer.actor, pin())).rejects.toMatchObject({ statusCode: 422 });
    const issued = await L.issueLetter(await v(officer), asked.id, draft.body, officer.actor, noPin());
    expect(issued.number).toMatch(/^HR-GH-\d{4}-\d{3,}$/);

    const salary = await L.requestLetter(await v(ama), { type: "SALARY", addressee: "The Bank", purpose: "Loan application" }, ama.actor);
    await expect(L.draftLetter(await v(officer), salary.id)).rejects.toMatchObject({ statusCode: 403 });
    expect((await L.listLetters(await v(officer))).find((l) => l.id === salary.id)!.body).toBe("");
    const sd = await L.draftLetter(await v(manager), salary.id);
    expect(sd.body).toContain("GHS 4,300.00");
    await expect(L.issueLetter(await v(manager), salary.id, sd.body, manager.actor, noPin())).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await L.issueLetter(await v(manager), salary.id, sd.body, manager.actor, pin());
    // The person reads their own salary letter; others in HR don't.
    expect((await L.listLetters(await v(ama), amaEmp)).find((l) => l.id === salary.id)!.body).toContain("GHS 4,300.00");
    expect((await L.listLetters(await v(officer), amaEmp)).find((l) => l.id === salary.id)!.body).toBe("");

    const intro = await L.requestLetter(await v(ama), { type: "INTRODUCTION", addressee: "", purpose: "Field visit" }, ama.actor);
    await expect(L.declineLetter(await v(officer), intro.id, "no", officer.actor)).rejects.toMatchObject({ statusCode: 422 });
    await L.declineLetter(await v(officer), intro.id, "Ask your manager for this one", officer.actor);
    const notes = await listPeopleNotifications(await v(ama));
    expect(notes.some((n) => n.id === `letter:${intro.id}:declined`)).toBe(true);
    expect(notes.some((n) => n.id === `letter:${issued.id}:issued`)).toBe(true);
  });

  it("the HTTP routes need two-step sign-in and take uploads", async () => {
    const cookie = await cookieFor(ama);
    const up = await request(server).post("/api/v1/hr/files").set("Cookie", cookie).attach("file", PDF, "cert.pdf");
    expect(up.status).toBe(201);
    const add = await request(server).post("/api/v1/hr/documents").set("Cookie", cookie).send({ category: "CERTIFICATE", name: "Degree", fileId: up.body.data.id });
    expect(add.status).toBe(201);
    const mine = await request(server).get("/api/v1/hr/documents").set("Cookie", cookie);
    expect(mine.body.data.map((d: { id: string }) => d.id)).toContain(add.body.data.id);
    expect((await request(server).get("/api/v1/hr/compliance").set("Cookie", cookie)).status).toBe(403);
    expect((await request(server).get("/api/v1/hr/letters").set("Cookie", cookie)).status).toBe(403);
    expect((await request(server).get(`/api/v1/hr/letters?employeeId=${amaEmp}`).set("Cookie", cookie)).status).toBe(200);
  });
});
