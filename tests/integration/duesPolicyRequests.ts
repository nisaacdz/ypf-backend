/**
 * Changes to the monthly dues amount need the super admin's approval:
 * Finance asks, the super admin approves (the new amount applies) or
 * declines, the asker can cancel, and the super admin can set it directly.
 * Payments and reminders are untouched by this.
 *
 * Changes the live dues policy while it runs, and puts it back afterwards.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { getActiveDuesPolicy } from "@/shared/services/duesService";

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Dues", lastName: label, email: `dp-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return c;
}

async function cookieFor(c: { id: string; email: string | null }, opts: { roles?: string[]; mfa?: boolean } = {}) {
  const userId = randomUUID();
  const session = await createSession({ constituentId: c.id, userId });
  if (opts.mfa !== false) await dbClient.db.transaction((tx) => markMfaVerified(tx, session.id, "TOTP"));
  // ADMIN profile: passes the Finance management check without a committee seat.
  return `access_token=${encodeData({ id: userId, constituentId: c.id, email: c.email ?? "", fullName: "Dues Test", roles: opts.roles ?? [], profiles: ["ADMIN"], sid: session.id }, { expiresIn: "1h" })}`;
}

describe("dues policy approval", () => {
  const started = new Date(Date.now() - 1000);
  let original: Awaited<ReturnType<typeof getActiveDuesPolicy>>;
  let financeCookie: string;
  let otherFinanceCookie: string;
  let superCookie: string;
  let superNoMfaCookie: string;
  let requestId: string;
  const made: string[] = [];
  // A real request waiting when the test starts is moved aside and put back after.
  let setAside: { id: string; decisionComment: string | null }[] = [];

  beforeAll(async () => {
    original = await getActiveDuesPolicy();
    // Only one change can wait at a time; move a real one aside for the test.
    setAside = await dbClient.db
      .update(schema.DuesPolicyRequests)
      .set({ status: "CANCELLED" })
      .where(eq(schema.DuesPolicyRequests.status, "PENDING"))
      .returning({ id: schema.DuesPolicyRequests.id, decisionComment: schema.DuesPolicyRequests.decisionComment });
    const [finance, other, admin] = await Promise.all([person("finance"), person("finance2"), person("super")]);
    financeCookie = await cookieFor(finance);
    otherFinanceCookie = await cookieFor(other);
    superCookie = await cookieFor(admin, { roles: ["ADMIN.SUPER_ADMIN"] });
    superNoMfaCookie = await cookieFor(admin, { roles: ["ADMIN.SUPER_ADMIN"], mfa: false });
  });

  afterAll(async () => {
    if (made.length) await dbClient.db.delete(schema.DuesPolicyRequests).where(inArray(schema.DuesPolicyRequests.id, made));
    // Put the policy back exactly as it was.
    await dbClient.db.delete(schema.DuesPolicies).where(gt(schema.DuesPolicies.effectiveFrom, started));
    if (original) await dbClient.db.update(schema.DuesPolicies).set({ endedAt: null }).where(eq(schema.DuesPolicies.id, original.id));
    for (const r of setAside) {
      await dbClient.db.update(schema.DuesPolicyRequests).set({ status: "PENDING", decisionComment: r.decisionComment }).where(eq(schema.DuesPolicyRequests.id, r.id));
    }
  });

  const current = async () => (await getActiveDuesPolicy())?.amount;
  const target = () => (Number(original?.amount ?? 0) + 7.5).toFixed(2);

  it("lets Finance ask, one request at a time, but not set the amount", async () => {
    await request(server).put("/api/v1/dues/policy").set("Cookie", financeCookie).send({ amount: 99, currency: "GHS" }).expect(403);
    await request(server).post("/api/v1/dues/policy/requests").set("Cookie", financeCookie).send({ amount: Number(target()), currency: "GHS" }).expect(400);

    const res = await request(server).post("/api/v1/dues/policy/requests").set("Cookie", financeCookie).send({ amount: Number(target()), currency: "GHS", reason: "Venue costs went up" }).expect(201);
    requestId = res.body.data.id;
    made.push(requestId);
    expect(res.body.data).toMatchObject({ status: "PENDING", amount: target(), previousAmount: original?.amount ?? null });
    expect(await current()).toBe(original?.amount);

    const dup = await request(server).post("/api/v1/dues/policy/requests").set("Cookie", otherFinanceCookie).send({ amount: 50, currency: "GHS", reason: "Another idea" }).expect(409);
    expect(dup.body.code ?? dup.body.message).toBeTruthy();
  });

  it("tells the super admin, who alone decides and must be two-step signed in", async () => {
    const notes = (await request(server).get("/api/v1/notifications").set("Cookie", superCookie).expect(200)).body.data.items;
    expect(notes.find((n: { id: string }) => n.id === `review:duespolicy:${requestId}`)).toMatchObject({ kind: "review", href: "/dashboard/approvals" });

    await request(server).post(`/api/v1/dues/policy/requests/${requestId}/decide`).set("Cookie", otherFinanceCookie).send({ decision: "APPROVE" }).expect(403);
    await request(server).post(`/api/v1/dues/policy/requests/${requestId}/decide`).set("Cookie", superNoMfaCookie).send({ decision: "APPROVE" }).expect(403);
    await request(server).post(`/api/v1/dues/policy/requests/${requestId}/decide`).set("Cookie", superCookie).send({ decision: "DECLINE" }).expect(400);
  });

  it("applies the new amount on approval and tells whoever asked", async () => {
    const res = await request(server).post(`/api/v1/dues/policy/requests/${requestId}/decide`).set("Cookie", superCookie).send({ decision: "APPROVE", comment: "Agreed at the board" }).expect(200);
    expect(res.body.data).toMatchObject({ status: "APPROVED", decisionComment: "Agreed at the board" });
    const active = await getActiveDuesPolicy();
    expect(active?.amount).toBe(target());
    expect(res.body.data.resultPolicyId).toBe(active?.id);
    await request(server).post(`/api/v1/dues/policy/requests/${requestId}/decide`).set("Cookie", superCookie).send({ decision: "APPROVE" }).expect(409);

    const notes = (await request(server).get("/api/v1/notifications").set("Cookie", financeCookie).expect(200)).body.data.items;
    expect(notes.find((n: { id: string }) => n.id === `duespolicy:${requestId}:APPROVED`)?.title).toBe(`Approved: dues are now GHS ${target()} a month`);

    const [event] = await dbClient.db
      .select()
      .from(schema.AuditEvents)
      .where(and(eq(schema.AuditEvents.resourceId, requestId), eq(schema.AuditEvents.action, "dues_policy.change_approved")));
    expect(event).toBeTruthy();
  });

  it("lets only the asker cancel", async () => {
    const res = await request(server).post("/api/v1/dues/policy/requests").set("Cookie", financeCookie).send({ amount: 3, currency: "GHS", reason: "Trial amount" }).expect(201);
    made.push(res.body.data.id);
    await request(server).post(`/api/v1/dues/policy/requests/${res.body.data.id}/cancel`).set("Cookie", otherFinanceCookie).expect(403);
    const done = await request(server).post(`/api/v1/dues/policy/requests/${res.body.data.id}/cancel`).set("Cookie", financeCookie).expect(200);
    expect(done.body.data.status).toBe("CANCELLED");
  });

  it("lets the super admin set it directly, which overtakes a waiting request", async () => {
    const waiting = await request(server).post("/api/v1/dues/policy/requests").set("Cookie", financeCookie).send({ amount: 4, currency: "GHS", reason: "Another trial" }).expect(201);
    made.push(waiting.body.data.id);
    await request(server).put("/api/v1/dues/policy").set("Cookie", superNoMfaCookie).send({ amount: 6, currency: "GHS" }).expect(403);
    await request(server).put("/api/v1/dues/policy").set("Cookie", superCookie).send({ amount: 6, currency: "GHS", reason: "Board decision" }).expect(200);
    expect(await current()).toBe("6.00");
    const [row] = await dbClient.db.select().from(schema.DuesPolicyRequests).where(eq(schema.DuesPolicyRequests.id, waiting.body.data.id));
    expect(row.status).toBe("CANCELLED");
    const pending = await dbClient.db.select().from(schema.DuesPolicyRequests).where(and(eq(schema.DuesPolicyRequests.status, "PENDING"), isNull(schema.DuesPolicyRequests.decidedBy)));
    expect(pending).toHaveLength(0);
  });
});
