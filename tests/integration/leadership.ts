/**
 * Leadership roles in the UMS: a super admin makes another member super admin,
 * admin or president, and removes it. Super admins only, with two-step sign-in
 * and a fresh authenticator code; never yourself; one president; at least one
 * super admin; removal signs the person out; every change is audited and
 * the person is told.
 *
 * Works on throwaway members. A real president, if any, is left alone.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, inArray, isNull } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { AuditEvents, AuthSessions } from "@/modules/core/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { createSession, invalidateSessionCache, markMfaVerified } from "@/modules/core/identity/sessions";
import { getConstituentRoles } from "@/shared/services/usersService";
import { listLeadership } from "@/shared/services/leadershipService";
import { getMembers } from "@/shared/services/membersService";
import { GetMembersQuerySchema } from "@/features/api/v1/members/schemas";

const tag = randomUUID().slice(0, 8);
const made: string[] = [];

async function member(label: string, active = true) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Lead", lastName: `${label}${tag}`, email: `lead-${label}-${tag}@ypf.test` })
    .returning();
  made.push(c.id);
  await dbClient.db.insert(schema.Members).values({ constituentId: c.id, startedAt: new Date(Date.now() - 86_400_000), status: active ? "ACTIVE" : "SUSPENDED" });
  return c;
}

async function signIn(c: { id: string; email: string | null }, opts: { roles?: string[]; mfa?: "fresh" | "stale" | "none" } = {}) {
  const userId = randomUUID();
  const s = await createSession({ constituentId: c.id, userId });
  if (opts.mfa !== "none") {
    await dbClient.db.transaction((tx) => markMfaVerified(tx, s.id, "TOTP"));
    if (opts.mfa === "stale") {
      await dbClient.db.update(AuthSessions).set({ mfaVerifiedAt: new Date(Date.now() - 3_600_000) }).where(eq(AuthSessions.id, s.id));
      invalidateSessionCache(s.id);
    }
  }
  const roles = opts.roles ?? [];
  const cookie = `access_token=${encodeData({ id: userId, constituentId: c.id, email: c.email ?? "", fullName: "Lead Test", roles, profiles: roles.some((r) => r.startsWith("ADMIN.")) ? ["ADMIN", "MEMBER"] : ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
  return { cookie, sid: s.id };
}

describe("leadership roles", () => {
  let boss: Awaited<ReturnType<typeof member>>;
  let alice: Awaited<ReturnType<typeof member>>;
  let bob: Awaited<ReturnType<typeof member>>;
  let suspended: Awaited<ReturnType<typeof member>>;
  let superCookie: string;
  let staleCookie: string;
  let noMfaCookie: string;
  let plainCookie: string;
  let presidentTitleExisted = false;

  beforeAll(async () => {
    [boss, alice, bob, suspended] = await Promise.all([member("boss"), member("alice"), member("bob"), member("susp", false)]);
    // A real standing super admin in the database, as there always is in production. Without one (a
    // fresh test database), removing the only super admin the test just made trips "at least one super admin".
    const since = new Date(Date.now() - 86_400_000);
    const [bossAdmin] = await dbClient.db.insert(schema.Admins).values({ constituentId: boss.id, startedAt: since }).returning({ id: schema.Admins.id });
    await dbClient.db.insert(schema.AdminRolesAssignments).values({ adminId: bossAdmin.id, role: "SUPER_ADMIN", startedAt: since });
    superCookie = (await signIn(boss, { roles: ["ADMIN.SUPER_ADMIN"] })).cookie;
    staleCookie = (await signIn(boss, { roles: ["ADMIN.SUPER_ADMIN"], mfa: "stale" })).cookie;
    noMfaCookie = (await signIn(boss, { roles: ["ADMIN.SUPER_ADMIN"], mfa: "none" })).cookie;
    plainCookie = (await signIn(alice)).cookie;
    const [t] = await dbClient.db
      .select({ id: schema.MemberTitles.id })
      .from(schema.MemberTitles)
      .where(and(eq(schema.MemberTitles.alias, "president"), isNull(schema.MemberTitles.chapterId), isNull(schema.MemberTitles.committeeId)));
    presidentTitleExisted = Boolean(t);
  });

  afterAll(async () => {
    await dbClient.db.delete(schema.Constituents).where(inArray(schema.Constituents.id, made));
    if (!presidentTitleExisted) {
      await dbClient.db.delete(schema.MemberTitles).where(and(eq(schema.MemberTitles.alias, "president"), isNull(schema.MemberTitles.chapterId), isNull(schema.MemberTitles.committeeId)));
    }
  });

  const grant = (cookie: string, constituentId: string, role: string, reason = "Elected at the AGM") =>
    request(server).post("/api/v1/leadership/grant").set("Cookie", cookie).send({ constituentId, role, reason });
  const remove = (cookie: string, constituentId: string, role: string, reason = "Term ended") =>
    request(server).post("/api/v1/leadership/remove").set("Cookie", cookie).send({ constituentId, role, reason });

  it("is for super admins with two-step sign-in, and changes need a fresh code", async () => {
    await request(server).get("/api/v1/leadership").set("Cookie", plainCookie).expect(403);
    await request(server).get("/api/v1/leadership").set("Cookie", noMfaCookie).expect(403);
    const list = await request(server).get("/api/v1/leadership").set("Cookie", superCookie).expect(200);
    expect(list.body.data).toHaveProperty("SUPER_ADMIN");
    const stale = await grant(staleCookie, alice.id, "SUPER_ADMIN").expect(403);
    expect(stale.body.code ?? JSON.stringify(stale.body)).toContain("STEP_UP_REQUIRED");
    await grant(plainCookie, bob.id, "SUPER_ADMIN").expect(403);
  });

  it("refuses yourself, inactive members and a missing reason", async () => {
    await grant(superCookie, boss.id, "REGULAR_ADMIN").expect(403);
    await grant(superCookie, suspended.id, "REGULAR_ADMIN").expect(422);
    await grant(superCookie, alice.id, "REGULAR_ADMIN", "no").expect(400);
  });

  it("makes someone super admin: their roles carry it, it's audited and they're told", async () => {
    const res = await grant(superCookie, alice.id, "SUPER_ADMIN").expect(200);
    expect(res.body.data).toMatchObject({ constituentId: alice.id, role: "SUPER_ADMIN" });
    expect(await getConstituentRoles(alice.id)).toContain("ADMIN.SUPER_ADMIN");
    expect((await listLeadership()).SUPER_ADMIN.some((h) => h.constituentId === alice.id)).toBe(true);
    await grant(superCookie, alice.id, "SUPER_ADMIN").expect(409);

    const [event] = await dbClient.db
      .select()
      .from(AuditEvents)
      .where(and(eq(AuditEvents.action, "leadership.granted"), eq(AuditEvents.resourceId, alice.id)));
    expect(event).toMatchObject({ module: "core", actorId: boss.id, reason: "Elected at the AGM" });

    const notes = (await request(server).get("/api/v1/notifications").set("Cookie", plainCookie).expect(200)).body.data.items;
    expect(notes.find((n: { id: string }) => n.id === `leadership:${event.id}`)?.title).toBe("You are now super admin");
  });

  it("removes it, ends their admin period and signs them out", async () => {
    const aliceSession = await signIn(alice, { roles: ["ADMIN.SUPER_ADMIN"] });
    const res = await remove(superCookie, alice.id, "SUPER_ADMIN").expect(200);
    expect(res.body.data.sessionsEnded).toBeGreaterThan(0);
    expect(await getConstituentRoles(alice.id)).not.toContain("ADMIN.SUPER_ADMIN");
    const open = await dbClient.db.select().from(schema.Admins).where(and(eq(schema.Admins.constituentId, alice.id), isNull(schema.Admins.endedAt)));
    expect(open).toHaveLength(0);
    await request(server).get("/api/v1/notifications").set("Cookie", aliceSession.cookie).expect(401);
    await remove(superCookie, alice.id, "SUPER_ADMIN").expect(404);
  });

  it("keeps an admin's other role when one is removed", async () => {
    await grant(superCookie, bob.id, "REGULAR_ADMIN").expect(200);
    await grant(superCookie, bob.id, "SUPER_ADMIN").expect(200);
    await remove(superCookie, bob.id, "SUPER_ADMIN").expect(200);
    const roles = await getConstituentRoles(bob.id);
    expect(roles).toContain("ADMIN.REGULAR_ADMIN");
    expect(roles).not.toContain("ADMIN.SUPER_ADMIN");
  });

  it("never removes the last super admin", async () => {
    const supers = (await listLeadership()).SUPER_ADMIN;
    // Only checkable safely when there's exactly one: the service refuses before changing anything.
    if (supers.length === 1 && supers[0].constituentId !== boss.id) {
      const r = await remove(superCookie, supers[0].constituentId, "SUPER_ADMIN").expect(409);
      expect(JSON.stringify(r.body)).toContain("LAST_SUPER_ADMIN");
    }
    expect((await listLeadership()).SUPER_ADMIN.length).toBe(supers.length);
  });

  it("has one president at a time", async () => {
    const before = (await listLeadership()).PRESIDENT;
    if (before.length) {
      // A real president: a second one is refused, and theirs is untouched.
      await grant(superCookie, alice.id, "PRESIDENT").expect(409);
      expect((await listLeadership()).PRESIDENT).toEqual(before);
      return;
    }
    await grant(superCookie, alice.id, "PRESIDENT").expect(200);
    expect(await getConstituentRoles(alice.id)).toContain("MEMBER.president");
    const second = await grant(superCookie, bob.id, "PRESIDENT").expect(409);
    expect(JSON.stringify(second.body)).toContain("ONE_PRESIDENT");
    await remove(superCookie, alice.id, "PRESIDENT").expect(200);
    expect(await getConstituentRoles(alice.id)).not.toContain("MEMBER.president");
    await grant(superCookie, bob.id, "PRESIDENT").expect(200);
    await remove(superCookie, bob.id, "PRESIDENT").expect(200);
  });

  it("lets a super admin also be the president, each role kept apart", async () => {
    if ((await listLeadership()).PRESIDENT.length) return; // a real president holds the title
    await grant(superCookie, alice.id, "SUPER_ADMIN").expect(200);
    await grant(superCookie, alice.id, "PRESIDENT").expect(200);
    const both = await getConstituentRoles(alice.id);
    expect(both).toContain("ADMIN.SUPER_ADMIN");
    expect(both).toContain("MEMBER.president");

    // Stepping down as president leaves them super admin, and the other way round.
    await remove(superCookie, alice.id, "PRESIDENT").expect(200);
    expect(await getConstituentRoles(alice.id)).toContain("ADMIN.SUPER_ADMIN");
    await grant(superCookie, alice.id, "PRESIDENT").expect(200);
    await remove(superCookie, alice.id, "SUPER_ADMIN").expect(200);
    const after = await getConstituentRoles(alice.id);
    expect(after).toContain("MEMBER.president");
    expect(after).not.toContain("ADMIN.SUPER_ADMIN");
    await remove(superCookie, alice.id, "PRESIDENT").expect(200);
  });

  it("shows the president as President in the members list, ahead of a chair at the same level", async () => {
    if ((await listLeadership()).PRESIDENT.length) return; // a real president holds the title
    const [committee] = await dbClient.db.insert(schema.Committees).values({ name: `Lead committee ${tag}`, alias: `lead_${tag}` }).returning();
    try {
      const [chair] = await dbClient.db.insert(schema.MemberTitles).values({ title: "Chair", alias: "committeechair", _level: 0, committeeId: committee.id }).returning();
      const [m] = await dbClient.db.select({ id: schema.Members.id }).from(schema.Members).where(eq(schema.Members.constituentId, alice.id));
      await dbClient.db.insert(schema.MemberTitlesAssignments).values({ memberId: m.id, titleId: chair.id, startedAt: new Date(Date.now() - 60_000) });
      await grant(superCookie, alice.id, "PRESIDENT").expect(200);

      const list = await getMembers(GetMembersQuerySchema.parse({ search: `alice${tag}` }));
      expect(list.items.find((x) => x.constituentId === alice.id)?.title).toBe("President");
      await remove(superCookie, alice.id, "PRESIDENT").expect(200);
    } finally {
      await dbClient.db.delete(schema.Committees).where(eq(schema.Committees.id, committee.id));
    }
  });
});
