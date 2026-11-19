/**
 * Sessions + MFA against a real database and the real HTTP routes:
 * login creates a revocable session; TOTP enrolment, verification, replay
 * protection, recovery codes, lockout; MFA / step-up enforcement on
 * policy-protected routes; logout and "sign out other devices".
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
import { totp } from "@/modules/core/identity/totp";
import { createSession, getLiveSession, invalidateSessionCache } from "@/modules/core/identity/sessions";
import { AuthSessions, MfaAttemptState } from "@/modules/core/db/schema";

async function makeUser(label: string) {
  const email = `core-id-${label}-${randomUUID().slice(0, 8)}@ypf.test`;
  const password = `Pw-${randomUUID()}`;
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Identity", lastName: label, email })
    .returning();
  const [u] = await dbClient.db
    .insert(schema.Users)
    .values({ email, username: email, password: hashSync(password, 4), constituentId: c.id })
    .returning();
  await dbClient.db.insert(schema.Members).values({ constituentId: c.id, startedAt: new Date() });
  return { constituentId: c.id, userId: u.id, email, password };
}

function cookieFrom(res: request.Response): string {
  const raw = res.headers["set-cookie"] as unknown as string[] | undefined;
  const cookie = raw?.map((c) => c.split(";")[0]).filter((c) => c.startsWith("access_token=") && c.length > 13).pop();
  if (!cookie) throw new Error("No access_token cookie set");
  return cookie;
}

function tokenCookie(user: { constituentId: string; userId: string; email: string }, opts: { sid?: string; roles?: string[] } = {}) {
  return `access_token=${encodeData(
    {
      id: user.userId,
      constituentId: user.constituentId,
      email: user.email,
      fullName: "Identity Test",
      roles: opts.roles ?? [],
      profiles: ["MEMBER"],
      ...(opts.sid ? { sid: opts.sid } : {}),
    },
    { expiresIn: "1h" },
  )}`;
}

async function setMfaVerifiedAt(sessionId: string, at: Date | null) {
  await dbClient.db.update(AuthSessions).set({ mfaVerifiedAt: at, lastSeenAt: new Date() }).where(eq(AuthSessions.id, sessionId));
  invalidateSessionCache(sessionId);
}

describe("sessions and two-step sign-in", () => {
  let alice: Awaited<ReturnType<typeof makeUser>>;
  let cookie: string;
  let sid: string;
  let secret: string;
  let recoveryCodes: string[];

  beforeAll(async () => {
    alice = await makeUser("alice");
  });

  it("login creates a server-side session carried in the token", async () => {
    const res = await request(server)
      .post("/api/v1/auth/login")
      .send({ username: alice.email, password: alice.password })
      .expect(200);
    cookie = cookieFrom(res);
    expect(res.body.data.security).toEqual({ mfaEnrolled: false, aal: 1 });

    const status = await request(server).get("/api/v1/core/mfa/status").set("Cookie", cookie).expect(200);
    expect(status.body.data.enrolled).toBe(false);
    expect(status.body.data.session.aal).toBe(1);
    sid = status.body.data.session.sessionId;
    expect(await getLiveSession(sid)).not.toBeNull();
  });

  it("enrols TOTP, issues recovery codes once, and raises the session to AAL2", async () => {
    const enrol = await request(server).post("/api/v1/core/mfa/totp/enroll").set("Cookie", cookie).send({}).expect(201);
    expect(enrol.headers["cache-control"]).toBe("no-store");
    secret = enrol.body.data.secret;
    expect(enrol.body.data.otpauthUri).toContain(`secret=${secret}`);

    // Secret is stored encrypted, never in plain text.
    const rows = await dbClient.db.execute<{ secret_enc: string }>(
      sql`SELECT secret_enc FROM core.mfa_factors WHERE id = ${enrol.body.data.factorId}`,
    );
    expect(rows[0].secret_enc.startsWith("enc:v1:")).toBe(true);
    expect(rows[0].secret_enc).not.toContain(secret);

    await request(server)
      .post("/api/v1/core/mfa/totp/confirm")
      .set("Cookie", cookie)
      .send({ factorId: enrol.body.data.factorId, code: "000000" === totp(secret) ? "111111" : "000000" })
      .expect(400);

    const confirm = await request(server)
      .post("/api/v1/core/mfa/totp/confirm")
      .set("Cookie", cookie)
      .send({ factorId: enrol.body.data.factorId, code: totp(secret) })
      .expect(200);
    recoveryCodes = confirm.body.data.recoveryCodes;
    expect(recoveryCodes).toHaveLength(10);
    expect(confirm.body.data.session.aal).toBe(2);

    const status = await request(server).get("/api/v1/core/mfa/status").set("Cookie", cookie).expect(200);
    expect(status.body.data).toMatchObject({ enrolled: true, recoveryCodesRemaining: 10 });
  });

  it("rejects a replayed code and accepts the next one", async () => {
    await request(server).post("/api/v1/core/mfa/verify").set("Cookie", cookie).send({ code: totp(secret) }).expect(400);
    const next = totp(secret, new Date(Date.now() + 30_000));
    const ok = await request(server).post("/api/v1/core/mfa/verify").set("Cookie", cookie).send({ code: next }).expect(200);
    expect(ok.body.data).toMatchObject({ method: "TOTP", session: { aal: 2 } });
  });

  it("recovery codes work exactly once", async () => {
    const code = recoveryCodes[0].toUpperCase(); // case and dashes don't matter
    const used = await request(server).post("/api/v1/core/mfa/verify").set("Cookie", cookie).send({ code }).expect(200);
    expect(used.body.data).toMatchObject({ method: "RECOVERY_CODE", recoveryCodesRemaining: 9 });
    await request(server).post("/api/v1/core/mfa/verify").set("Cookie", cookie).send({ code }).expect(400);
  });

  it("login reports MFA as enrolled and starts at AAL1 again", async () => {
    const res = await request(server)
      .post("/api/v1/auth/login")
      .send({ username: alice.email, password: alice.password })
      .expect(200);
    expect(res.body.data.security).toEqual({ mfaEnrolled: true, aal: 1 });
  });

  it("step-up is required to add a second authenticator or regenerate codes", async () => {
    await setMfaVerifiedAt(sid, new Date(Date.now() - 10 * 60_000)); // AAL2 but stale
    const r1 = await request(server).post("/api/v1/core/mfa/totp/enroll").set("Cookie", cookie).send({}).expect(403);
    expect(r1.body.code).toBe("STEP_UP_REQUIRED");
    await request(server).post("/api/v1/core/mfa/recovery-codes/regenerate").set("Cookie", cookie).expect(403);
    await setMfaVerifiedAt(sid, new Date());
    const r2 = await request(server).post("/api/v1/core/mfa/recovery-codes/regenerate").set("Cookie", cookie).expect(200);
    expect(r2.body.data.recoveryCodes).toHaveLength(10);
  });

  it("locks MFA after 5 wrong codes, across sessions", async () => {
    await dbClient.db.delete(MfaAttemptState).where(eq(MfaAttemptState.constituentId, alice.constituentId));
    for (let i = 0; i < 5; i++) {
      await request(server).post("/api/v1/core/mfa/verify").set("Cookie", cookie).send({ code: "abcde-fghij" }).expect(400);
    }
    const locked = await request(server)
      .post("/api/v1/core/mfa/verify")
      .set("Cookie", cookie)
      .send({ code: totp(secret, new Date(Date.now() + 60_000)) })
      .expect(429);
    expect(locked.body.message).toMatch(/Too many/);
    await dbClient.db.delete(MfaAttemptState).where(eq(MfaAttemptState.constituentId, alice.constituentId));
  });

  it("signs out other devices but keeps this one", async () => {
    const other = await createSession({ constituentId: alice.constituentId, userId: alice.userId });
    const res = await request(server).post("/api/v1/core/sessions/revoke-others").set("Cookie", cookie).expect(200);
    expect(res.body.data.revoked).toBeGreaterThanOrEqual(2); // `other` + the second login above
    invalidateSessionCache(other.id);
    expect(await getLiveSession(other.id)).toBeNull();
    expect(await getLiveSession(sid)).not.toBeNull();
  });

  it("logout revokes the session for every app", async () => {
    await request(server).post("/api/v1/auth/logout").set("Cookie", cookie).expect(200);
    const after = await request(server).get("/api/v1/core/mfa/status").set("Cookie", cookie).expect(401);
    expect(after.body.code).toBe("SESSION_ENDED");
  });
});

describe("MFA enforcement on policy-protected routes", () => {
  let admin: Awaited<ReturnType<typeof makeUser>>;
  let target: Awaited<ReturnType<typeof makeUser>>;

  beforeAll(async () => {
    admin = await makeUser("admin");
    target = await makeUser("target");
  });

  it("legacy tokens without a session get AAL1 and can't manage MFA", async () => {
    const legacy = tokenCookie(admin, { roles: ["ADMIN.SUPER_ADMIN"] });
    const r = await request(server).get("/api/v1/core/roles/catalog").set("Cookie", legacy).expect(403);
    expect(r.body.code).toBe("MFA_REQUIRED");
    const e = await request(server).post("/api/v1/core/mfa/totp/enroll").set("Cookie", legacy).send({}).expect(401);
    expect(e.body.code).toBe("SESSION_REQUIRED");
  });

  it("requires AAL2 for core permissions and fresh step-up for sensitive ones", async () => {
    const session = await createSession({ constituentId: admin.constituentId, userId: admin.userId });
    const cookie = tokenCookie(admin, { sid: session.id, roles: ["ADMIN.SUPER_ADMIN"] });

    const aal1 = await request(server).get("/api/v1/core/roles/catalog").set("Cookie", cookie).expect(403);
    expect(aal1.body.code).toBe("MFA_REQUIRED");

    await setMfaVerifiedAt(session.id, new Date(Date.now() - 10 * 60_000));
    await request(server).get("/api/v1/core/roles/catalog").set("Cookie", cookie).expect(200);
    const stale = await request(server)
      .post("/api/v1/core/roles/assignments")
      .set("Cookie", cookie)
      .set("Idempotency-Key", `k-${randomUUID()}`)
      .send({ constituentId: target.constituentId, role: "core.audit_viewer" })
      .expect(403);
    expect(stale.body.code).toBe("STEP_UP_REQUIRED");

    await setMfaVerifiedAt(session.id, new Date());
    await request(server)
      .post("/api/v1/core/roles/assignments")
      .set("Cookie", cookie)
      .set("Idempotency-Key", `k-${randomUUID()}`)
      .send({ constituentId: target.constituentId, role: "core.audit_viewer" })
      .expect(201);
  });

  it("security admins can sign someone out everywhere; revoked tokens stop working", async () => {
    const adminSession = await createSession({ constituentId: admin.constituentId, userId: admin.userId });
    await setMfaVerifiedAt(adminSession.id, new Date());
    const adminCookie = tokenCookie(admin, { sid: adminSession.id, roles: ["ADMIN.SUPER_ADMIN"] });

    const targetSession = await createSession({ constituentId: target.constituentId, userId: target.userId });
    const targetCookie = tokenCookie(target, { sid: targetSession.id });
    await request(server).get("/api/v1/core/sessions").set("Cookie", targetCookie).expect(200);

    await request(server)
      .post(`/api/v1/core/sessions/admin/${target.constituentId}/revoke-all`)
      .set("Cookie", adminCookie)
      .send({ reason: "lost laptop reported" })
      .expect(200);
    const after = await request(server).get("/api/v1/core/sessions").set("Cookie", targetCookie).expect(401);
    expect(after.body.code).toBe("SESSION_ENDED");
  });

  it("nobody can reset their own MFA through the admin route", async () => {
    const s = await createSession({ constituentId: admin.constituentId, userId: admin.userId });
    await setMfaVerifiedAt(s.id, new Date());
    const c = tokenCookie(admin, { sid: s.id, roles: ["ADMIN.SUPER_ADMIN"] });
    await request(server)
      .post(`/api/v1/core/mfa/admin/${admin.constituentId}/reset`)
      .set("Cookie", c)
      .send({ reason: "testing self reset" })
      .expect(403);
  });
});
