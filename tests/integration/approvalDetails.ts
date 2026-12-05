/**
 * What approvers see before deciding: a role request's details (the role's
 * rights, the person's current roles, a separation-of-duties clash, their
 * earlier requests), and membership card checks (signed tokens, live status).
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { eq } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { HrRoles } from "@/modules/hr/public";
import { RoleAssignments, RoleRequests } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { cardToken, readCardToken } from "@/shared/services/memberCardService";

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Detail", lastName: label, email: `ad-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return c;
}

async function cookieFor(c: { id: string; email: string | null }, roles: string[] = []) {
  const userId = randomUUID();
  const session = await createSession({ constituentId: c.id, userId });
  await dbClient.db.transaction((tx) => markMfaVerified(tx, session.id, "TOTP"));
  return `access_token=${encodeData({ id: userId, constituentId: c.id, email: c.email ?? "", fullName: "Detail Test", roles, profiles: ["MEMBER"], sid: session.id }, { expiresIn: "1h" })}`;
}

describe("role request details", () => {
  let admin: Awaited<ReturnType<typeof person>>;
  let target: Awaited<ReturnType<typeof person>>;
  let asker: Awaited<ReturnType<typeof person>>;
  let requestId: string;

  beforeAll(async () => {
    [admin, target, asker] = await Promise.all([person("super"), person("target"), person("asker")]);
    // The target already prepares payroll; the request would also make them its approver.
    await dbClient.db.insert(RoleAssignments).values({ constituentId: target.id, role: HrRoles.PAYROLL_OFFICER, scopeType: "global", reason: "test" });
    await dbClient.db.insert(RoleRequests).values({ constituentId: target.id, action: "GRANT", role: HrRoles.OFFICER, module: "hr", reason: "Covering leave", requestedBy: asker.id, status: "DECLINED", decidedBy: admin.id, decidedAt: new Date() });
    const [r] = await dbClient.db
      .insert(RoleRequests)
      .values({ constituentId: target.id, action: "GRANT", role: HrRoles.PAYROLL_APPROVER, module: "hr", reason: "Second signer for December payroll", requestedBy: asker.id })
      .returning();
    requestId = r.id;
  });

  it("shows the role's rights, current roles, the clash and history", async () => {
    const res = await request(server).get(`/api/v1/core/roles/requests/${requestId}/details`).set("Cookie", await cookieFor(admin, ["ADMIN.SUPER_ADMIN"])).expect(200);
    const d = res.body.data;
    expect(d.request).toMatchObject({ id: requestId, reason: "Second signer for December payroll", person: { id: target.id, name: "Detail target" }, requestedByName: "Detail asker" });
    expect(d.role.key).toBe(HrRoles.PAYROLL_APPROVER);
    expect(d.role.permissions.length).toBeGreaterThan(0);
    expect(d.role.permissions[0].description).not.toBe(d.role.permissions[0].key);
    expect(d.currentRoles.map((c: { role: string }) => c.role)).toContain(HrRoles.PAYROLL_OFFICER);
    expect(d.conflicts).toEqual([expect.objectContaining({ withRole: HrRoles.PAYROLL_OFFICER, reason: expect.stringContaining("approving") })]);
    expect(d.history).toEqual([expect.objectContaining({ role: HrRoles.OFFICER, status: "DECLINED", decidedByName: "Detail super" })]);
  });

  it("is only for people who manage roles", async () => {
    await request(server).get(`/api/v1/core/roles/requests/${requestId}/details`).set("Cookie", await cookieFor(asker)).expect(403);
    await request(server).get(`/api/v1/core/roles/requests/${randomUUID()}/details`).set("Cookie", await cookieFor(admin, ["ADMIN.SUPER_ADMIN"])).expect(404);
  });
});

describe("membership card checks", () => {
  let member: Awaited<ReturnType<typeof person>>;
  let token: string;

  beforeAll(async () => {
    member = await person("card");
    const start = new Date();
    start.setMonth(start.getMonth() - 2);
    await dbClient.db.insert(schema.Members).values({ constituentId: member.id, startedAt: start });
    token = cardToken(member.publicId);
  });

  const check = (t: string) => request(server).get(`/api/v1/verify/member/${encodeURIComponent(t)}`).expect(200).then((r) => r.body.data);

  it("accepts a genuine card and shows only what a door check needs", async () => {
    const d = await check(token);
    expect(d.result).toBe("valid");
    expect(d.member).toMatchObject({ name: "Detail card", membershipId: member.publicId.toUpperCase() });
    expect(Object.keys(d.member).sort()).toEqual(["memberSince", "membershipId", "name", "photoUrl", "status", "validUntil"]);
  });

  it("refuses forged or altered cards", async () => {
    expect(readCardToken(token)).toBe(member.publicId.toUpperCase());
    const [v, id, sig] = token.split(".");
    expect((await check(`${v}.${id}.${sig.slice(0, -2)}AA`)).result).toBe("invalid");
    expect((await check(`${v}.YPF-2026-ZZZZZZ.${sig}`)).result).toBe("invalid");
    expect((await check("YPFMC|1|YPF-2026-ZZZZZZ|active|2027-01-01")).result).toBe("invalid");
  });

  it("reads the status live: an ended membership fails on an old card", async () => {
    await dbClient.db.update(schema.Members).set({ endedAt: new Date(Date.now() - 1000) }).where(eq(schema.Members.constituentId, member.id));
    expect((await check(token)).result).toBe("inactive");
  });

  it("gives a signed-in member their own card's token", async () => {
    const res = await request(server).get("/api/v1/verify/my-card").set("Cookie", await cookieFor(member)).expect(200);
    expect(res.body.data.token).toBe(token);
  });
});
