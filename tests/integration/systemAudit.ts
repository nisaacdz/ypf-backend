/**
 * The audit log search behind the UMS System page: pages, a date range with
 * both days included, a text search, and who may read it.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { like } from "drizzle-orm";
import { randomUUID } from "crypto";
import request from "supertest";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";

async function cookieFor(roles: string[], profiles = ["ADMIN"]) {
  const email = `audit-${randomUUID().slice(0, 8)}@ypf.test`;
  const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Audit", lastName: "Reader", email }).returning();
  const userId = randomUUID();
  const session = await createSession({ constituentId: c.id, userId });
  await dbClient.db.transaction((tx) => markMfaVerified(tx, session.id, "TOTP"));
  const token = encodeData({ id: userId, constituentId: c.id, email, fullName: "Audit Reader", roles, profiles, sid: session.id }, { expiresIn: "1h" });
  return `access_token=${token}`;
}

describe("audit log search", () => {
  const tag = `audtest${randomUUID().slice(0, 6)}`;
  let admin: string;

  beforeAll(async () => {
    admin = await cookieFor(["ADMIN.SUPER_ADMIN"]);
    // 25 entries on 3 Mar, 2 on 4 Mar (one in the last second of the day), 1 on 5 Mar.
    const rows = [
      ...Array.from({ length: 25 }, (_, i) => ({ at: `2026-03-03T10:${String(i).padStart(2, "0")}:00Z`, action: `${tag}.bulk` })),
      { at: "2026-03-04T08:00:00Z", action: `${tag}.morning` },
      { at: "2026-03-04T23:59:59Z", action: `${tag}.late` },
      { at: "2026-03-05T00:00:00Z", action: `${tag}.next` },
    ];
    await dbClient.db.insert(schema.AuditLogs).values(
      rows.map((r) => ({ actorId: null, actorEmail: `${tag}@ypf.test`, action: r.action, target: `/x/${tag}`, createdAt: new Date(r.at) })),
    );
  });

  afterAll(async () => {
    await dbClient.db.delete(schema.AuditLogs).where(like(schema.AuditLogs.action, `${tag}.%`));
  });

  const search = (qs: string, cookie = admin) => request(server).get(`/api/v1/system/audit/search?${qs}`).set("Cookie", cookie);

  it("pages newest first and counts every match", async () => {
    const p1 = (await search(`q=${tag}&pageSize=20`).expect(200)).body.data;
    expect(p1.total).toBe(28);
    expect(p1.rows).toHaveLength(20);
    expect(p1.rows[0].action).toBe(`${tag}.next`);
    const p2 = (await search(`q=${tag}&pageSize=20&page=2`).expect(200)).body.data;
    expect(p2.rows).toHaveLength(8);
    const ids = new Set([...p1.rows, ...p2.rows].map((r: { id: string }) => r.id));
    expect(ids.size).toBe(28);
  });

  it("filters by date with both days included", async () => {
    const day = (await search(`q=${tag}&from=2026-03-04&to=2026-03-04`).expect(200)).body.data;
    expect(day.rows.map((r: { action: string }) => r.action).sort()).toEqual([`${tag}.late`, `${tag}.morning`]);
    expect((await search(`q=${tag}&from=2026-03-04`).expect(200)).body.data.total).toBe(3);
    expect((await search(`q=${tag}&to=2026-03-03`).expect(200)).body.data.total).toBe(25);
  });

  it("searches the action, email and target, and refuses bad input", async () => {
    expect((await search(`q=${tag}.late`).expect(200)).body.data.total).toBe(1);
    expect((await search(`q=${encodeURIComponent(`/x/${tag}`)}`).expect(200)).body.data.total).toBe(28);
    expect((await search(`q=${tag}%25`).expect(200)).body.data.total).toBe(0); // % is literal, not a wildcard
    await search("from=2026-03-05&to=2026-03-04").expect(400);
    await search("from=03-04-2026").expect(400);
  });

  it("is only for super admins and the Technical Committee", async () => {
    await search(`q=${tag}`, await cookieFor([], ["MEMBER"])).expect(403);
  });
});
