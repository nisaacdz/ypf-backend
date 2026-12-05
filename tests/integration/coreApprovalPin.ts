/**
 * The approval PIN, end to end over HTTP: created after an authenticator
 * check, stored encrypted, asked for by Finance actions (PIN_REQUIRED),
 * covering exactly one action, locking after 5 wrong tries, reset with the
 * authenticator, changed with the current PIN.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { hashSync } from "bcryptjs";
import { eq, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { systemActor } from "@/modules/core/public";
import { createSession, invalidateSessionCache } from "@/modules/core/identity/sessions";
import { AuthSessions, RoleAssignments } from "@/modules/core/db/schema";
import { FinanceRoles } from "@/modules/finance/public";
import { setupLedger } from "@/modules/finance/services/setup";

const PIN = "482913";

describe("approval PIN", () => {
  let cookie: string;
  let sid: string;
  let constituentId: string;
  let code: string;
  let maxAge = 90;

  const setMfa = async (at: Date | null) => {
    await dbClient.db.update(AuthSessions).set({ mfaVerifiedAt: at, lastSeenAt: new Date() }).where(eq(AuthSessions.id, sid));
    invalidateSessionCache(sid);
  };
  const changeSetting = () =>
    request(server)
      .put(`/api/v1/finance/org-settings/claims?entity=${code}`)
      .set("Cookie", cookie)
      .send({ values: { receiptRequiredAbove: "50.00", maxAgeDays: ++maxAge, financeReviewAbove: "2000.00" }, reason: "Testing the approval PIN" });

  beforeAll(async () => {
    code = `P${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "C")}`;
    const entity = (await setupLedger({ years: [2026], actor: systemActor("test"), entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    const email = `pin-${randomUUID().slice(0, 8)}@ypf.test`;
    const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Pin", lastName: "Director", email }).returning();
    const [u] = await dbClient.db.insert(schema.Users).values({ email, username: email, password: hashSync(`Pw-${randomUUID()}`, 4), constituentId: c.id }).returning();
    constituentId = c.id;
    await dbClient.db.insert(RoleAssignments).values({ constituentId: c.id, role: FinanceRoles.DIRECTOR, scopeType: "entity", scopeId: entity.id });
    sid = (await createSession({ constituentId: c.id, userId: u.id })).id;
    cookie = `access_token=${encodeData({ id: u.id, constituentId: c.id, email, fullName: "Pin Director", roles: [], profiles: ["MEMBER"], sid }, { expiresIn: "1h" })}`;
    await setMfa(new Date());
  });

  it("is created only right after an authenticator check, refuses obvious PINs, and is stored encrypted", async () => {
    expect((await request(server).get("/api/v1/core/pin").set("Cookie", cookie).expect(200)).body.data).toMatchObject({ set: false, attemptsLeft: 5 });

    await request(server).post("/api/v1/core/pin").set("Cookie", cookie).send({ pin: "123456" }).expect(422);
    await request(server).post("/api/v1/core/pin").set("Cookie", cookie).send({ pin: "1111" }).expect(422);

    await setMfa(new Date(Date.now() - 10 * 60_000));
    const stale = await request(server).post("/api/v1/core/pin").set("Cookie", cookie).send({ pin: PIN }).expect(403);
    expect(stale.body.code ?? stale.body.error?.code).toBeDefined();

    await setMfa(new Date());
    const created = await request(server).post("/api/v1/core/pin").set("Cookie", cookie).send({ pin: PIN }).expect(201);
    expect(created.body.data).toMatchObject({ set: true, length: 6 });
    await request(server).post("/api/v1/core/pin").set("Cookie", cookie).send({ pin: "905172" }).expect(409);

    const [stored] = await dbClient.db.execute<{ pin_hash_enc: string }>(sql`SELECT pin_hash_enc FROM core.approval_pins WHERE constituent_id = ${constituentId}`);
    expect(stored.pin_hash_enc.startsWith("enc:v1:")).toBe(true);
    expect(stored.pin_hash_enc).not.toContain(PIN);
  });

  it("a Finance action asks for the PIN even right after sign-in; one PIN covers one action", async () => {
    const asked = await changeSetting().expect(403);
    expect(JSON.stringify(asked.body)).toContain("PIN_REQUIRED");

    const wrong = await request(server).post("/api/v1/core/pin/verify").set("Cookie", cookie).send({ pin: "905172" }).expect(401);
    expect(wrong.body.message).toContain("4 tries left");

    await request(server).post("/api/v1/core/pin/verify").set("Cookie", cookie).send({ pin: PIN }).expect(200);
    await changeSetting().expect(200);

    // Used up: the next action needs the PIN again.
    await changeSetting().expect(403);
  });

  it("locks after 5 wrong tries; the right PIN doesn't work until it's reset with the authenticator", async () => {
    for (let i = 0; i < 4; i++) await request(server).post("/api/v1/core/pin/verify").set("Cookie", cookie).send({ pin: "905172" }).expect(401);
    const locked = await request(server).post("/api/v1/core/pin/verify").set("Cookie", cookie).send({ pin: "905172" }).expect(423);
    expect(locked.body.message).toContain("locked");
    await request(server).post("/api/v1/core/pin/verify").set("Cookie", cookie).send({ pin: PIN }).expect(423);
    expect((await request(server).get("/api/v1/core/pin").set("Cookie", cookie).expect(200)).body.data).toMatchObject({ attemptsLeft: 0 });

    await setMfa(new Date(Date.now() - 10 * 60_000));
    await request(server).post("/api/v1/core/pin/reset").set("Cookie", cookie).send({ pin: "730418" }).expect(403);
    await setMfa(new Date());
    await request(server).post("/api/v1/core/pin/reset").set("Cookie", cookie).send({ pin: "730418" }).expect(200);
    await request(server).post("/api/v1/core/pin/verify").set("Cookie", cookie).send({ pin: "730418" }).expect(200);
    await changeSetting().expect(200);

    const audit = await dbClient.db.execute<{ action: string }>(sql`SELECT action FROM core.audit_events WHERE resource_id = ${constituentId} AND action LIKE 'pin.%' ORDER BY seq`);
    expect(audit.map((a) => a.action)).toEqual(["pin.created", "pin.locked", "pin.reset"]);
  });

  it("changes with the current PIN", async () => {
    await request(server).post("/api/v1/core/pin/change").set("Cookie", cookie).send({ current: "905172", pin: "2580" }).expect(401);
    const changed = await request(server).post("/api/v1/core/pin/change").set("Cookie", cookie).send({ current: "730418", pin: "2580" }).expect(200);
    expect(changed.body.data).toMatchObject({ set: true, length: 4 });
    await request(server).post("/api/v1/core/pin/verify").set("Cookie", cookie).send({ pin: "2580" }).expect(200);
  });
});
