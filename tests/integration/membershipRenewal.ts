/**
 * Membership card renewal: a card is valid for a year from joining; a super
 * admin renews it a year at a time; a member can ask from 30 days before.
 */
import { randomUUID } from "crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { createSession } from "@/modules/core/identity/sessions";
import * as renewals from "@/shared/services/membershipRenewalService";
import * as membersService from "@/shared/services/membersService";
import { cardToken, checkCard } from "@/shared/services/memberCardService";
import { listNotifications } from "@/shared/services/notificationService";

const DAY = 86_400_000;
const tag = `ren${Date.now()}`;
const ids: string[] = [];

async function person(label: string, opts: { startedDaysAgo: number; validInDays?: number; status?: "ACTIVE" | "SUSPENDED" }) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Ren", lastName: `${label}${tag}`, email: `${label}-${tag}@ypf.test` })
    .returning();
  ids.push(c.id);
  const startedAt = new Date(Date.now() - opts.startedDaysAgo * DAY);
  const [m] = await dbClient.db
    .insert(schema.Members)
    .values({
      constituentId: c.id,
      startedAt,
      status: opts.status ?? "ACTIVE",
      validUntil: opts.validInDays === undefined ? null : new Date(Date.now() + opts.validInDays * DAY),
    })
    .returning();
  return { constituentId: c.id, memberId: m.id, publicId: c.publicId };
}

describe("Membership card renewal", () => {
  let admin = "";
  let lapsed: Awaited<ReturnType<typeof person>>;
  let soon: Awaited<ReturnType<typeof person>>;
  let fresh: Awaited<ReturnType<typeof person>>;
  let suspended: Awaited<ReturnType<typeof person>>;

  beforeAll(async () => {
    const [a] = await dbClient.db
      .insert(schema.Constituents)
      .values({ firstName: "Ren", lastName: `Admin${tag}`, email: `admin-${tag}@ypf.test` })
      .returning();
    admin = a.id;
    ids.push(admin);
    // Joined 400 days ago, before valid_until existed: falls back to a year from joining.
    lapsed = await person("lapsed", { startedDaysAgo: 400 });
    soon = await person("soon", { startedDaysAgo: 350, validInDays: 10 });
    fresh = await person("fresh", { startedDaysAgo: 5, validInDays: 360 });
    suspended = await person("susp", { startedDaysAgo: 400, status: "SUSPENDED" });
  });

  afterAll(async () => {
    const memberIds = (await dbClient.db.select({ id: schema.Members.id }).from(schema.Members).where(inArray(schema.Members.constituentId, ids))).map((m) => m.id);
    if (memberIds.length) await dbClient.db.delete(schema.AuditEvents).where(and(eq(schema.AuditEvents.action, "membership.renewed"), inArray(schema.AuditEvents.resourceId, memberIds)));
    await dbClient.db.delete(schema.Constituents).where(inArray(schema.Constituents.id, ids));
  });

  it("shows a card a year past joining as expired, and finds it with the card filter", async () => {
    const check = await checkCard(cardToken(lapsed.publicId));
    expect(check.result).toBe("expired");

    const expired = await membersService.getMembers({ page: 1, pageSize: 100, card: "expired", search: tag } as never);
    expect(expired.items.map((m) => m.constituentId)).toContain(lapsed.constituentId);
    expect(expired.items.map((m) => m.constituentId)).not.toContain(fresh.constituentId);

    const expiring = await membersService.getMembers({ page: 1, pageSize: 100, card: "expiring", search: tag } as never);
    expect(expiring.items.map((m) => m.constituentId)).toEqual([soon.constituentId]);
  });

  it("lets a member ask only from 30 days before the end date", async () => {
    await expect(renewals.requestRenewal(fresh.constituentId)).rejects.toMatchObject({ statusCode: 409 });
    const asked = await renewals.requestRenewal(soon.constituentId);
    expect(asked.renewalRequestedAt).toBeTruthy();
    // Asking again keeps the first date.
    expect((await renewals.requestRenewal(soon.constituentId)).renewalRequestedAt).toBe(asked.renewalRequestedAt);

    const requested = await membersService.getMembers({ page: 1, pageSize: 100, card: "requested", search: tag } as never);
    expect(requested.items.map((m) => m.constituentId)).toEqual([soon.constituentId]);
  });

  it("tells super admins and the membership team who asked", async () => {
    const forSuper = await listNotifications({ constituentId: admin, roles: null, contactInbox: false, applications: false, duesApprover: true });
    expect(forSuper.items.some((n) => n.id.startsWith(`review:renewal:${soon.memberId}`))).toBe(true);

    const forMembershipTeam = await listNotifications({ constituentId: admin, roles: null, contactInbox: false, applications: true, duesApprover: false });
    expect(forMembershipTeam.items.some((n) => n.id.startsWith(`review:renewal:${soon.memberId}`))).toBe(true);

    const forMember = await listNotifications({ constituentId: admin, roles: null, contactInbox: false, applications: false, duesApprover: false });
    expect(forMember.items.some((n) => n.id.startsWith(`review:renewal:${soon.memberId}`))).toBe(false);
  });

  it("renews from the end date while valid, from today once lapsed, and skips non-active members", async () => {
    const before = Date.now();
    const result = await renewals.renewMemberships({
      constituentIds: [lapsed.constituentId, soon.constituentId, suspended.constituentId],
      renewedBy: admin,
    });

    const byId = new Map(result.renewed.map((r) => [r.constituentId, new Date(r.validUntil).getTime()]));
    // Lapsed: a full year from today.
    expect(Math.abs(byId.get(lapsed.constituentId)! - (before + 365 * DAY))).toBeLessThan(2 * DAY);
    // Still valid for 10 days: a year on from that end date.
    expect(Math.abs(byId.get(soon.constituentId)! - (before + 375 * DAY))).toBeLessThan(2 * DAY);
    expect(result.skipped).toEqual([expect.objectContaining({ constituentId: suspended.constituentId, reason: "Membership is suspended" })]);

    // The request is cleared, the card checks out again, and "member since" didn't move.
    const [m] = await dbClient.db.select().from(schema.Members).where(eq(schema.Members.id, soon.memberId));
    expect(m.renewalRequestedAt).toBeNull();
    expect(m.startedAt.getTime()).toBeLessThan(before - 349 * DAY);
    expect((await checkCard(cardToken(lapsed.publicId))).result).toBe("valid");

    // Recorded twice over: renewal history and the audit log.
    const history = await renewals.getRenewalHistory(lapsed.constituentId);
    expect(history).toHaveLength(1);
    expect(history[0].renewedBy).toBe(`Ren Admin${tag}`);
    const audit = await dbClient.db.select().from(schema.AuditEvents).where(and(eq(schema.AuditEvents.action, "membership.renewed"), eq(schema.AuditEvents.resourceId, lapsed.memberId)));
    expect(audit).toHaveLength(1);
  });

  it("gives a new member a year from joining", async () => {
    const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Ren", lastName: `New${tag}`, email: `new-${tag}@ypf.test` }).returning();
    ids.push(c.id);
    const memberId = await membersService.enrollGlobal(c.id);
    const [m] = await dbClient.db.select().from(schema.Members).where(eq(schema.Members.id, memberId));
    expect(Math.abs(m.validUntil!.getTime() - (m.startedAt.getTime() + 365 * DAY))).toBeLessThan(2 * DAY);
  });

  it("only lets signed-in super admins and the membership team renew", async () => {
    await request(server).post("/api/v1/members/renew").send({ constituentIds: [lapsed.constituentId] }).expect(401);
    await request(server).post("/api/v1/members/me/renewal-request").expect(401);

    const cookieFor = async (constituentId: string, profiles: string[], roles: string[]) => {
      const userId = randomUUID();
      const s = await createSession({ constituentId, userId });
      return `access_token=${encodeData({ id: userId, constituentId, email: `${constituentId}@ypf.test`, fullName: "Ren Test", roles, profiles, sid: s.id }, { expiresIn: "1h" })}`;
    };

    const plainCookie = await cookieFor(fresh.constituentId, ["MEMBER"], []);
    await request(server).post("/api/v1/members/renew").set("Cookie", plainCookie).send({ constituentIds: [lapsed.constituentId] }).expect(403);
    await request(server).get(`/api/v1/members/${lapsed.constituentId}/renewals`).set("Cookie", plainCookie).expect(403);

    // Ensure the HR committee exists so the membership-team guard exercises live committee roles.
    let hrCommittee = await dbClient.db.query.Committees.findFirst({ where: eq(schema.Committees.alias, "hr") });
    let createdHr = false;
    if (!hrCommittee) {
      [hrCommittee] = await dbClient.db
        .insert(schema.Committees)
        .values({ name: "Human Resource Management Committee", alias: "hr", description: "Test HR" })
        .returning();
      createdHr = true;
    }

    try {
      const hrCookie = await cookieFor(admin, ["MEMBER"], [`MEMBER.committeemember.${hrCommittee.id}`]);
      const res = await request(server)
        .post("/api/v1/members/renew")
        .set("Cookie", hrCookie)
        .send({ constituentIds: [lapsed.constituentId] })
        .expect(200);
      expect(res.body.data.renewed).toHaveLength(1);
      await request(server).get(`/api/v1/members/${lapsed.constituentId}/renewals`).set("Cookie", hrCookie).expect(200);
    } finally {
      if (createdHr && hrCommittee) {
        await dbClient.db.delete(schema.Committees).where(eq(schema.Committees.id, hrCommittee.id));
      }
    }
  });
});
