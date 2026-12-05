/**
 * Role-change requests against a real Postgres: an app's access admin asks,
 * the UMS super admin decides, and approval carries out the change through
 * the normal grant path (scope, SoD and audit). Also the management-board
 * bridge and who may see which roles over HTTP.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, isNull, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { assignRole, CoreRoles, evaluate, loadSubject, type Actor } from "@/modules/core/public";
import { FinancePermissions, FinanceRoles } from "@/modules/finance/public";
import { HrRoles } from "@/modules/hr/public";
import { StudioRoles } from "@/modules/studio/public";
import { cancelRoleRequest, createRoleRequest, decideRoleRequest } from "@/modules/core/policy/roleRequests";
import { RoleAssignments, RoleRequests } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Roles", lastName: label, email: `rr-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return c;
}

const actorOf = (c: { id: string }, legacyRoles: string[] = []): Actor => ({ type: "USER", constituentId: c.id, legacyRoles });

async function cookieFor(c: { id: string; email: string | null }, roles: string[] = []) {
  const userId = randomUUID();
  const session = await createSession({ constituentId: c.id, userId });
  await dbClient.db.transaction((tx) => markMfaVerified(tx, session.id, "TOTP"));
  const token = encodeData(
    { id: userId, constituentId: c.id, email: c.email ?? "", fullName: "Roles Test", roles, profiles: ["MEMBER"], sid: session.id },
    { expiresIn: "1h" },
  );
  return `access_token=${token}`;
}

const activeRoles = async (constituentId: string) =>
  (
    await dbClient.db
      .select({ role: RoleAssignments.role, id: RoleAssignments.id })
      .from(RoleAssignments)
      .where(and(eq(RoleAssignments.constituentId, constituentId), isNull(RoleAssignments.revokedAt)))
  ).map((r) => r.role);

describe("role-change requests", () => {
  let superAdmin: Actor;
  let superAdminRow: Awaited<ReturnType<typeof person>>;
  let accessAdmin: Awaited<ReturnType<typeof person>>;
  let target: Awaited<ReturnType<typeof person>>;
  let outsider: Awaited<ReturnType<typeof person>>;

  beforeAll(async () => {
    superAdminRow = await person("super");
    superAdmin = actorOf(superAdminRow, ["ADMIN.SUPER_ADMIN"]);
    accessAdmin = await person("access-admin");
    target = await person("target");
    outsider = await person("outsider");
    await assignRole({ constituentId: accessAdmin.id, role: FinanceRoles.ACCESS_ADMIN, reason: "runs Finance access" }, superAdmin);
  });

  it("refuses requests the asker may not make", async () => {
    const admin = actorOf(accessAdmin);
    const base = { action: "GRANT" as const, constituentId: target.id, reason: "needs it" };
    await expect(createRoleRequest({ ...base, role: CoreRoles.AUDIT_VIEWER }, admin)).rejects.toThrow(/granted directly/);
    await expect(createRoleRequest({ ...base, role: StudioRoles.DESIGNER }, admin)).rejects.toThrow(/studio roles/);
    await expect(createRoleRequest({ ...base, constituentId: accessAdmin.id, role: FinanceRoles.AUDITOR }, admin)).rejects.toThrow(/yourself/);
    await expect(createRoleRequest({ ...base, role: FinanceRoles.AUDITOR }, actorOf(outsider))).rejects.toThrow(/finance roles/);
    await expect(createRoleRequest({ ...base, role: FinanceRoles.AUDITOR, reason: " " }, admin)).rejects.toThrow(/why/);
    // Same checks as a real grant: a budget holder can't be global.
    await expect(createRoleRequest({ ...base, role: FinanceRoles.BUDGET_HOLDER, scope: { type: "global" } }, admin)).rejects.toThrow(/scope/);
  });

  it("grants on approval, once, through the audited grant path", async () => {
    const admin = actorOf(accessAdmin);
    const rq = await createRoleRequest({ action: "GRANT", constituentId: target.id, role: FinanceRoles.AUDITOR, reason: "year-end audit" }, admin);
    expect(rq.status).toBe("PENDING");
    expect(rq.module).toBe("finance");
    await expect(
      createRoleRequest({ action: "GRANT", constituentId: target.id, role: FinanceRoles.AUDITOR, reason: "again" }, admin),
    ).rejects.toThrow(/already waiting/);
    expect(await activeRoles(target.id)).not.toContain(FinanceRoles.AUDITOR);

    await expect(decideRoleRequest(rq.id, { decision: "APPROVE" }, actorOf(outsider))).rejects.toThrow(/permission/);
    await expect(decideRoleRequest(rq.id, { decision: "APPROVE" }, admin)).rejects.toThrow(/permission/);

    const done = await decideRoleRequest(rq.id, { decision: "APPROVE", comment: "ok" }, superAdmin);
    expect(done.status).toBe("APPROVED");
    expect(done.decidedBy).toBe(superAdminRow.id);
    expect(done.resultAssignmentId).toBeTruthy();
    expect(await activeRoles(target.id)).toContain(FinanceRoles.AUDITOR);

    const audit = await dbClient.db.execute<{ metadata: { viaRequestId?: string } }>(
      sql`SELECT metadata FROM core.audit_events WHERE action = 'role.assigned' AND resource_id = ${done.resultAssignmentId}`,
    );
    expect(audit[0].metadata.viaRequestId).toBe(rq.id);

    await expect(decideRoleRequest(rq.id, { decision: "DECLINE", comment: "too late" }, superAdmin)).rejects.toThrow(/already approved/);
  });

  it("revokes on approval", async () => {
    const [assignment] = await dbClient.db
      .select()
      .from(RoleAssignments)
      .where(and(eq(RoleAssignments.constituentId, target.id), eq(RoleAssignments.role, FinanceRoles.AUDITOR), isNull(RoleAssignments.revokedAt)));
    const rq = await createRoleRequest({ action: "REVOKE", assignmentId: assignment.id, reason: "audit finished" }, actorOf(accessAdmin));
    expect(rq.role).toBe(FinanceRoles.AUDITOR);
    await decideRoleRequest(rq.id, { decision: "APPROVE" }, superAdmin);
    expect(await activeRoles(target.id)).not.toContain(FinanceRoles.AUDITOR);
  });

  it("needs a comment to decline, and lets only the asker cancel", async () => {
    const admin = actorOf(accessAdmin);
    const a = await createRoleRequest({ action: "GRANT", constituentId: target.id, role: FinanceRoles.GRANTS_MANAGER, reason: "donor reports" }, admin);
    await expect(decideRoleRequest(a.id, { decision: "DECLINE" }, superAdmin)).rejects.toThrow(/why/);
    expect((await decideRoleRequest(a.id, { decision: "DECLINE", comment: "use the accountant" }, superAdmin)).status).toBe("DECLINED");

    const b = await createRoleRequest({ action: "GRANT", constituentId: target.id, role: FinanceRoles.GRANTS_MANAGER, reason: "second try" }, admin);
    await expect(cancelRoleRequest(b.id, superAdmin)).rejects.toThrow(/Only the person who asked/);
    expect((await cancelRoleRequest(b.id, admin)).status).toBe("CANCELLED");
  });

  it("keeps SoD rules: a conflicting grant isn't applied without an override", async () => {
    const admin = actorOf(accessAdmin);
    const accountant = await person("accountant");
    await assignRole({ constituentId: accountant.id, role: FinanceRoles.ACCOUNTANT }, superAdmin);
    const rq = await createRoleRequest(
      { action: "GRANT", constituentId: accountant.id, role: FinanceRoles.TREASURER, reason: "cover leave", },
      admin,
    );
    await expect(decideRoleRequest(rq.id, { decision: "APPROVE" }, superAdmin)).rejects.toThrow(/SOD_CONFLICT/);
    const [still] = await dbClient.db.select().from(RoleRequests).where(eq(RoleRequests.id, rq.id));
    expect(still.status).toBe("PENDING");
    expect(await activeRoles(accountant.id)).not.toContain(FinanceRoles.TREASURER);
  });

  it("stops anyone deciding their own request or access, in the database too", async () => {
    const msg = await dbClient.db
      .update(RoleRequests)
      .set({ status: "APPROVED", decidedBy: accessAdmin.id, decidedAt: new Date() })
      .where(eq(RoleRequests.requestedBy, accessAdmin.id))
      .then(() => "updated")
      .catch((e: { cause?: { message?: string }; message?: string }) => e.cause?.message ?? e.message ?? "");
    expect(msg).toMatch(/role_requests_no_self_decision/);
  });
});

describe("management board bridge", () => {
  it("gives board committee members read-only oversight in every app", async () => {
    let [board] = await dbClient.db.select().from(schema.Committees).where(eq(schema.Committees.alias, "management_board"));
    if (!board) {
      [board] = await dbClient.db
        .insert(schema.Committees)
        .values({ name: `Management Board ${randomUUID().slice(0, 6)}`, alias: "management_board" })
        .returning();
    }
    const member = await person("board");
    const subject = await loadSubject(member.id, [`MEMBER.committeemember.${board.id}`]);
    expect(subject.grants.map((g) => g.role)).toContain(CoreRoles.BOARD_MEMBER);
    expect(evaluate(subject, FinancePermissions.REPORT_READ).allowed).toBe(true);
    expect(evaluate(subject, "hr.summary.read").allowed).toBe(true);
    expect(evaluate(subject, FinancePermissions.PAYMENT_RELEASE).allowed).toBe(false);

    const other = await loadSubject(member.id, [`MEMBER.committeemember.${randomUUID()}`]);
    expect(other.grants.map((g) => g.role)).not.toContain(CoreRoles.BOARD_MEMBER);
  });
});

describe("role visibility over HTTP", () => {
  it("shows an access admin only their app, and requests need two-step sign-in", async () => {
    const superRow = await person("http-super");
    const admin = await person("http-admin");
    const plain = await person("http-plain");
    await assignRole(
      { constituentId: admin.id, role: HrRoles.ACCESS_ADMIN, reason: "runs People access" },
      actorOf(superRow, ["ADMIN.SUPER_ADMIN"]),
    );
    const adminCookie = await cookieFor(admin);
    const plainCookie = await cookieFor(plain);

    const catalog = await request(server).get("/api/v1/core/roles/catalog").set("Cookie", adminCookie).expect(200);
    const modules = new Set(catalog.body.data.roles.map((r: { module: string }) => r.module));
    expect([...modules]).toEqual(["hr"]);

    await request(server).get("/api/v1/core/roles/assignments?module=hr").set("Cookie", adminCookie).expect(200);
    await request(server).get("/api/v1/core/roles/assignments?module=finance").set("Cookie", adminCookie).expect(403);
    await request(server).get("/api/v1/core/roles/assignments").set("Cookie", adminCookie).expect(403);
    await request(server).get("/api/v1/core/roles/requests").set("Cookie", plainCookie).expect(403);

    const abilities = await request(server).get("/api/v1/core/roles/requests/abilities").set("Cookie", adminCookie).expect(200);
    expect(abilities.body.data).toMatchObject({ requestableModules: ["hr"], canApprove: false, canAssignDirectly: false });

    const created = await request(server)
      .post("/api/v1/core/roles/requests")
      .set("Cookie", adminCookie)
      .set("Idempotency-Key", `rr-${randomUUID()}`)
      .send({ action: "GRANT", constituentId: plain.id, role: HrRoles.RECRUITER, reason: "new recruiter" })
      .expect(201);
    expect(created.body.data.status).toBe("PENDING");

    // Lists carry names, so admin screens don't show bare ids.
    const listed = await request(server).get("/api/v1/core/roles/requests?module=hr").set("Cookie", adminCookie).expect(200);
    const mine = listed.body.data.find((r: { id: string }) => r.id === created.body.data.id);
    expect(mine).toMatchObject({ person: { id: plain.id, name: "Roles http-plain" }, requestedByName: "Roles http-admin", decidedByName: null });
    const held = await request(server).get(`/api/v1/core/roles/assignments?module=hr&constituentId=${admin.id}`).set("Cookie", adminCookie).expect(200);
    expect(held.body.data[0]).toMatchObject({ role: HrRoles.ACCESS_ADMIN, person: { name: "Roles http-admin" }, grantedByName: "Roles http-super" });

    // Person search is for role managers only, and treats % and _ literally.
    // Search by the unique email: earlier runs leave other "http-plain" people behind.
    const found = await request(server).get(`/api/v1/core/people/search?q=${encodeURIComponent(plain.email!)}`).set("Cookie", adminCookie).expect(200);
    expect(found.body.data.map((p: { id: string }) => p.id)).toContain(plain.id);
    const literal = await request(server).get("/api/v1/core/people/search?q=%25%25").set("Cookie", adminCookie).expect(200);
    expect(literal.body.data).toEqual([]);
    await request(server).get("/api/v1/core/people/search?q=http-plain").set("Cookie", plainCookie).expect(403);

    // A session that hasn't passed two-step sign-in can't ask.
    const userId = randomUUID();
    const session = await createSession({ constituentId: admin.id, userId });
    const aal1 = `access_token=${encodeData(
      { id: userId, constituentId: admin.id, email: admin.email ?? "", fullName: "x", roles: [], profiles: ["MEMBER"], sid: session.id },
      { expiresIn: "1h" },
    )}`;
    const denied = await request(server)
      .post("/api/v1/core/roles/requests")
      .set("Cookie", aal1)
      .set("Idempotency-Key", `rr-${randomUUID()}`)
      .send({ action: "GRANT", constituentId: plain.id, role: HrRoles.OFFICER, reason: "new officer" })
      .expect(403);
    expect(denied.body.code ?? denied.body.message).toBeTruthy();
  });
});
