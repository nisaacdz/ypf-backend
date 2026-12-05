/**
 * Finance's audit log a page at a time: total count, pages, a date range and
 * a search, alongside the older limit/beforeSeq style and the chain check.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { hashSync } from "bcryptjs";
import { eq } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { recordAuditEvent, systemActor } from "@/modules/core/public";
import { createSession, invalidateSessionCache } from "@/modules/core/identity/sessions";
import { AuthSessions, RoleAssignments } from "@/modules/core/db/schema";
import { FinanceRoles } from "@/modules/finance/public";
import { setupLedger } from "@/modules/finance/services/setup";

describe("finance audit log pages", () => {
  const tag = `fa${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  let cookie: string;
  let code: string;

  beforeAll(async () => {
    code = `A${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "D")}`;
    const entity = (await setupLedger({ years: [2026], actor: systemActor("test"), entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    const email = `fa-${randomUUID().slice(0, 8)}@ypf.test`;
    const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Audit", lastName: tag, email }).returning();
    const [u] = await dbClient.db.insert(schema.Users).values({ email, username: email, password: hashSync(`Pw-${randomUUID()}`, 4), constituentId: c.id }).returning();
    await dbClient.db.insert(RoleAssignments).values({ constituentId: c.id, role: FinanceRoles.AUDITOR, scopeType: "entity", scopeId: entity.id });
    const sid = (await createSession({ constituentId: c.id, userId: u.id })).id;
    await dbClient.db.update(AuthSessions).set({ mfaVerifiedAt: new Date() }).where(eq(AuthSessions.id, sid));
    invalidateSessionCache(sid);
    cookie = `access_token=${encodeData({ id: u.id, constituentId: c.id, email, fullName: "Audit Reader", roles: [], profiles: ["MEMBER"], sid }, { expiresIn: "1h" })}`;
    for (let i = 0; i < 23; i++) {
      await recordAuditEvent(dbClient.db, { actor: systemActor("test"), module: "finance", action: "settings.changed", resource: { type: "test_setting", id: `${tag}-${i}` }, reason: i === 7 ? `special ${tag}` : undefined });
    }
  });

  const audit = (qs: string) => request(server).get(`/api/v1/finance/audit?entity=${code}&${qs}`).set("Cookie", cookie);

  it("pages with a total and keeps the chain check", async () => {
    const p1 = (await audit(`page=1&pageSize=10&q=${tag}`).expect(200)).body.data;
    expect(p1.total).toBe(23);
    expect(p1.events).toHaveLength(10);
    expect(p1.events[0].target).toBe(`test_setting ${tag}-22`);
    expect(typeof p1.intact).toBe("boolean");
    const p3 = (await audit(`page=3&pageSize=10&q=${tag}`).expect(200)).body.data;
    expect(p3.events).toHaveLength(3);
    expect(p3.events.at(-1).target).toBe(`test_setting ${tag}-0`);
  });

  it("filters by day and searches the reason", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    expect((await audit(`page=1&q=${tag}&from=${today}&to=${today}`).expect(200)).body.data.total).toBe(23);
    expect((await audit(`page=1&q=${tag}&to=${yesterday}`).expect(200)).body.data.total).toBe(0);
    expect((await audit(`page=1&q=special%20${tag}`).expect(200)).body.data.total).toBe(1);
    await audit(`page=1&from=${today}&to=${yesterday}`).expect(400);
  });

  it("still answers the older limit style", async () => {
    const old = (await audit("limit=5").expect(200)).body.data;
    expect(old.events).toHaveLength(5);
    expect(old.total).toBeUndefined();
  });
});
