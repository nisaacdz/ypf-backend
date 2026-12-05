/**
 * Platform core against a real Postgres: audit chain triggers, outbox
 * exactly-once delivery, gap-free numbering, RLS helpers, role grants and
 * the /api/v1/core routes.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import {
  assignRole,
  CoreRoles,
  defineRole,
  definePermission,
  defineSodConflict,
  getRole,
  nextDocumentNumber,
  publishEvent,
  recordAuditEvent,
  revokeAllRoles,
  setActorContext,
  subscribe,
  systemActor,
  verifyAuditChain,
  type Actor,
} from "@/modules/core/public";
import { runDomainEventHandler } from "@/modules/core/events/outboxWorker";
import { OutboxEvents } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";

class Rollback extends Error {}

async function inRolledBackTx(fn: (tx: Parameters<Parameters<typeof dbClient.db.transaction>[0]>[0]) => Promise<void>) {
  await dbClient.db
    .transaction(async (tx) => {
      await fn(tx);
      throw new Rollback();
    })
    .catch((e) => {
      if (!(e instanceof Rollback)) throw e;
    });
}

async function makeConstituent(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({
      firstName: "Core",
      lastName: label,
      email: `core-${label}-${randomUUID().slice(0, 8)}@ypf.test`,
    })
    .returning();
  return c;
}

/** Cookie for a fresh server-side session that has just passed MFA (AAL2 + step-up). */
async function cookieFor(c: { id: string; email: string | null }, roles: string[] = []) {
  const userId = randomUUID();
  const session = await createSession({ constituentId: c.id, userId });
  await dbClient.db.transaction((tx) => markMfaVerified(tx, session.id, "TOTP"));
  const token = encodeData(
    {
      id: userId,
      constituentId: c.id,
      email: c.email ?? "",
      fullName: "Core Test",
      roles,
      profiles: ["ADMIN"],
      sid: session.id,
    },
    { expiresIn: "1h" },
  );
  return `access_token=${token}`;
}

const SYSTEM = systemActor("core-tests");

/** Runs a statement expected to fail; returns the underlying Postgres error message. */
async function pgError(query: ReturnType<typeof sql>): Promise<string> {
  try {
    await dbClient.db.execute(query);
  } catch (e) {
    const err = e as { message?: string; cause?: { message?: string } };
    return err.cause?.message ?? err.message ?? String(e);
  }
  throw new Error("Expected the statement to fail, but it succeeded");
}

describe("platform core: audit log", () => {
  it("chains events and verifies", async () => {
    const a = await recordAuditEvent(dbClient.db, { actor: SYSTEM, module: "core", action: "test.first" });
    const b = await recordAuditEvent(dbClient.db, {
      actor: SYSTEM,
      module: "core",
      action: "test.second",
      after: { password: "x", amount: "10.00" },
    });
    expect(b.seq).toBe(a.seq + 1);
    expect(b.hash).toMatch(/^[0-9a-f]{64}$/);

    const [row] = await dbClient.db.select().from(schema.AuditEvents).where(eq(schema.AuditEvents.seq, b.seq));
    expect(row.prevHash).toBe(a.hash);
    expect((row.after as Record<string, unknown>).password).toBe("[REDACTED]");

    const v = await verifyAuditChain(1);
    expect(v).toMatchObject({ ok: true, firstBadSeq: null });
    expect(v.lastSeq).toBeGreaterThanOrEqual(b.seq);
  });

  it("rejects badly named actions", async () => {
    await expect(
      recordAuditEvent(dbClient.db, { actor: SYSTEM, module: "core", action: "NotDotted" }),
    ).rejects.toThrow(/lower_snake_case/);
  });

  it("blocks UPDATE, DELETE and TRUNCATE, and protects the chain head", async () => {
    expect(await pgError(sql`UPDATE core.audit_events SET action = 'x.y'`)).toMatch(/APPEND_ONLY/);
    expect(await pgError(sql`DELETE FROM core.audit_events`)).toMatch(/APPEND_ONLY/);
    expect(await pgError(sql`TRUNCATE core.audit_events`)).toMatch(/APPEND_ONLY/);
    expect(await pgError(sql`UPDATE core.audit_chain_head SET last_seq = 0`)).toMatch(/PROTECTED/);
    expect(await pgError(sql`DELETE FROM core.audit_chain_head`)).toMatch(/PROTECTED/);
  });

  it("detects tampering by someone who disables the triggers", async () => {
    const e = await recordAuditEvent(dbClient.db, { actor: SYSTEM, module: "core", action: "test.tamper_target" });
    await inRolledBackTx(async (tx) => {
      await tx.execute(sql`ALTER TABLE core.audit_events DISABLE TRIGGER audit_events_no_update_delete`);
      await tx.execute(sql`UPDATE core.audit_events SET reason = 'edited' WHERE seq = ${e.seq}`);
      const v = await verifyAuditChain(1, null, tx);
      expect(v).toMatchObject({ ok: false, firstBadSeq: e.seq, reason: "row contents changed (hash mismatch)" });
    });
    expect((await verifyAuditChain(1)).ok).toBe(true);
  });

  it("rolls back with the business transaction", async () => {
    // Other test files write audit events at the same time, so look for this
    // event itself rather than comparing the chain's last number.
    const marker = `rolled-back-${randomUUID()}`;
    await inRolledBackTx(async (tx) => {
      await recordAuditEvent(tx, { actor: SYSTEM, module: "core", action: "test.rolled_back", reason: marker });
    });
    const found = await dbClient.db.execute(sql`SELECT 1 FROM core.audit_events WHERE reason = ${marker}`);
    expect(found.length).toBe(0);
    expect((await verifyAuditChain(1)).ok).toBe(true);
  });
});

describe("platform core: document numbers", () => {
  it("is gap-free: rolled-back numbers are reused", async () => {
    const scope = `T${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const spec = { docType: "PV", scope, period: "2027" };
    const first = await dbClient.db.transaction((tx) => nextDocumentNumber(tx, spec));
    expect(first.number).toBe(`PV-${scope}-2027-000001`);

    await inRolledBackTx(async (tx) => {
      expect((await nextDocumentNumber(tx, spec)).value).toBe(2);
    });

    const second = await dbClient.db.transaction((tx) => nextDocumentNumber(tx, spec));
    expect(second.number).toBe(`PV-${scope}-2027-000002`);
  });
});

describe("platform core: outbox", () => {
  it("only commits events with their transaction and applies handlers exactly once", async () => {
    let calls = 0;
    const type = `core_test.thing_${randomUUID().slice(0, 8).replace(/-/g, "")}.happened`;
    const handlerName = `core-test-${randomUUID().slice(0, 8)}`;
    subscribe<{ n: number }>(type, handlerName, async (event) => {
      expect(event.payload.n).toBe(42);
      calls++;
    });

    await inRolledBackTx(async (tx) => {
      await publishEvent(tx, { type, payload: { n: 1 } });
    });
    const none = await dbClient.db.select().from(OutboxEvents).where(eq(OutboxEvents.eventType, type));
    expect(none).toHaveLength(0);

    const eventId = await dbClient.db.transaction((tx) => publishEvent(tx, { type, payload: { n: 42 } }));
    await runDomainEventHandler({ eventId, handler: handlerName });
    await runDomainEventHandler({ eventId, handler: handlerName }); // duplicate delivery
    expect(calls).toBe(1);
  });
});

describe("platform core: RLS helpers", () => {
  it("has_scope denies by default and honours the actor context", async () => {
    const project = randomUUID();
    const [{ allowed: noCtx }] = await dbClient.db.execute<{ allowed: boolean }>(
      sql`SELECT core.has_scope('project', ${project}::uuid) AS allowed`,
    );
    expect(noCtx).toBe(false);

    const actor: Actor = { type: "USER", constituentId: randomUUID() };
    await dbClient.db.transaction(async (tx) => {
      await setActorContext(tx, actor, [{ type: "project", id: project }]);
      const [r] = await tx.execute<{ mine: boolean; other: boolean; who: string }>(sql`
        SELECT core.has_scope('project', ${project}::uuid) AS mine,
               core.has_scope('project', ${randomUUID()}::uuid) AS other,
               core.current_actor_id()::text AS who`);
      expect(r).toEqual({ mine: true, other: false, who: actor.constituentId });
    });

    await dbClient.db.transaction(async (tx) => {
      await setActorContext(tx, actor, [{ type: "global" }]);
      const [r] = await tx.execute<{ any: boolean }>(sql`SELECT core.has_scope('entity', ${randomUUID()}::uuid) AS any`);
      expect(r.any).toBe(true);
    });
  });
});

describe("platform core: role assignments", () => {
  let admin: Awaited<ReturnType<typeof makeConstituent>>;
  let target: Awaited<ReturnType<typeof makeConstituent>>;
  let adminActor: Actor;

  beforeAll(async () => {
    admin = await makeConstituent("admin");
    target = await makeConstituent("target");
    adminActor = { type: "USER", constituentId: admin.id, email: admin.email ?? undefined, legacyRoles: ["ADMIN.SUPER_ADMIN"] };

    if (!getRole("coretest.payer")) {
      definePermission({ key: "coretest.payment.release", module: "coretest", description: "release" });
      defineRole({ key: "coretest.payer", module: "coretest", label: "Payer", permissions: ["coretest.payment.release"], scopeTypes: ["global", "entity"] });
      defineRole({ key: "coretest.vendor_editor", module: "coretest", label: "Vendor editor", permissions: [], scopeTypes: ["global"] });
      defineSodConflict("coretest.payer", "coretest.vendor_editor", "edit payees vs release payments");
    }
  });

  it("grants, audits and blocks self-grants", async () => {
    const row = await assignRole({ constituentId: target.id, role: CoreRoles.AUDIT_VIEWER }, adminActor);
    expect(row.role).toBe(CoreRoles.AUDIT_VIEWER);

    const audits = await dbClient.db.execute<{ n: string }>(
      sql`SELECT count(*) AS n FROM core.audit_events WHERE action = 'role.assigned' AND resource_id = ${row.id}`,
    );
    expect(Number(audits[0].n)).toBe(1);

    await expect(assignRole({ constituentId: admin.id, role: CoreRoles.AUDIT_VIEWER }, adminActor)).rejects.toThrow(/yourself/);
    await expect(assignRole({ constituentId: target.id, role: CoreRoles.AUDIT_VIEWER }, adminActor)).rejects.toThrow(/already holds/);
  });

  it("refuses granters without core.roles.assign", async () => {
    const nobody: Actor = { type: "USER", constituentId: target.id };
    await expect(assignRole({ constituentId: admin.id, role: CoreRoles.AUDIT_VIEWER }, nobody)).rejects.toThrow(/permission/);
  });

  it("enforces SoD conflicts unless overridden by a governance approver", async () => {
    await assignRole({ constituentId: target.id, role: "coretest.vendor_editor" }, adminActor);
    await expect(assignRole({ constituentId: target.id, role: "coretest.payer" }, adminActor)).rejects.toThrow(/SOD_CONFLICT/);
    await expect(
      assignRole({ constituentId: target.id, role: "coretest.payer", sodOverrideReason: "tiny team" }, adminActor),
    ).rejects.toThrow(/core.sod.override/);
  });

  it("revokes everything for a leaver", async () => {
    const n = await dbClient.db.transaction((tx) => revokeAllRoles(tx, target.id, "terminated", SYSTEM));
    expect(n).toBeGreaterThanOrEqual(2);
  });

  it("serves the core API with policy checks", async () => {
    const adminCookie = await cookieFor(admin, ["ADMIN.SUPER_ADMIN"]);
    const plainCookie = await cookieFor(target);

    await request(server).get("/api/v1/core/roles/catalog").set("Cookie", plainCookie).expect(403);
    const catalog = await request(server).get("/api/v1/core/roles/catalog").set("Cookie", adminCookie).expect(200);
    expect(catalog.body.data.roles.map((r: { key: string }) => r.key)).toContain(CoreRoles.SECURITY_ADMIN);

    const key = `grant-${randomUUID()}`;
    const body = { constituentId: target.id, role: CoreRoles.AUDIT_VIEWER };
    await request(server).post("/api/v1/core/roles/assignments").set("Cookie", adminCookie).send(body).expect(400); // no key
    const first = await request(server)
      .post("/api/v1/core/roles/assignments")
      .set("Cookie", adminCookie)
      .set("Idempotency-Key", key)
      .send(body)
      .expect(201);
    const replay = await request(server)
      .post("/api/v1/core/roles/assignments")
      .set("Cookie", adminCookie)
      .set("Idempotency-Key", key)
      .send(body)
      .expect(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body.data.id).toBe(first.body.data.id);
    await request(server)
      .post("/api/v1/core/roles/assignments")
      .set("Cookie", adminCookie)
      .set("Idempotency-Key", key)
      .send({ ...body, role: CoreRoles.SECURITY_ADMIN })
      .expect(422);

    const verify = await request(server).post("/api/v1/core/audit/verify").set("Cookie", adminCookie).send({}).expect(200);
    expect(verify.body.data.ok).toBe(true);

    const events = await request(server)
      .get("/api/v1/core/audit/events?module=core&action=role.assigned&limit=5")
      .set("Cookie", adminCookie)
      .expect(200);
    expect(events.body.data.events.length).toBeGreaterThan(0);
  });
});
