/**
 * Members can find each other, but personal details (personal email,
 * WhatsApp, membership status, dues standing) are only for the people whose
 * work needs them, and for the member themself. The constituent records
 * behind the People directory follow the People directory's rule.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { createSession } from "@/modules/core/identity/sessions";

const tag = `mv${randomUUID().replace(/-/g, "").slice(0, 8)}`;

async function member(label: string, status: "ACTIVE" | "SUSPENDED" = "ACTIVE") {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Vis", lastName: `${label}${tag}`, email: `${label}-${tag}@ypf.test`, whatsapp: `+23320${Math.floor(Math.random() * 1e7)}` })
    .returning();
  await dbClient.db.insert(schema.Members).values({ constituentId: c.id, startedAt: new Date(Date.now() - 86_400_000), status });
  return c;
}

async function cookieFor(c: { id: string; email: string | null }, profiles: string[], roles: string[] = []) {
  const userId = randomUUID();
  const session = await createSession({ constituentId: c.id, userId });
  return `access_token=${encodeData({ id: userId, constituentId: c.id, email: c.email ?? "", fullName: "Vis Test", roles, profiles, sid: session.id }, { expiresIn: "1h" })}`;
}

describe("member details by audience", () => {
  let active: Awaited<ReturnType<typeof member>>;
  let suspended: Awaited<ReturnType<typeof member>>;
  let plain: string;
  let financeTitle: string;
  let admin: string;
  let own: string;

  beforeAll(async () => {
    [active, suspended] = await Promise.all([member("active"), member("suspended", "SUSPENDED")]);
    const viewer = await member("viewer");
    plain = await cookieFor(viewer, ["MEMBER"]);
    // A committee title that isn't HR or a chapter role: no People access.
    financeTitle = await cookieFor(viewer, ["MEMBER"], [`MEMBER.committeemember.${randomUUID()}`]);
    admin = await cookieFor(viewer, ["ADMIN"]);
    own = await cookieFor(active, ["MEMBER"]);
  });

  const list = (cookie: string, qs = "") =>
    request(server).get(`/api/v1/members?search=${tag}${qs}`).set("Cookie", cookie).expect(200).then((r) => r.body.data.items as Record<string, unknown>[]);

  it("lets an ordinary member find active members, without personal details", async () => {
    const items = await list(plain);
    const a = items.find((i) => i.constituentId === active.id)!;
    expect(a).toMatchObject({ fullName: expect.stringContaining("Vis"), publicId: expect.any(String) });
    expect(a).not.toHaveProperty("email");
    expect(a).not.toHaveProperty("dues");
    expect(a).not.toHaveProperty("status");
    expect(items.some((i) => i.constituentId === suspended.id)).toBe(false);
    // The status filter can't reveal who was suspended.
    expect((await list(plain, "&status=SUSPENDED")).some((i) => i.constituentId === suspended.id)).toBe(false);
  });

  it("gives admins the full list", async () => {
    const items = await list(admin, "&status=SUSPENDED");
    expect(items.find((i) => i.constituentId === suspended.id)).toMatchObject({ status: "SUSPENDED" });
    const all = await list(admin);
    expect(all.find((i) => i.constituentId === active.id)).toHaveProperty("email", active.email);
  });

  it("hides a profile's WhatsApp number from others, not from its owner or admins", async () => {
    const other = await request(server).get(`/api/v1/members/${active.id}`).set("Cookie", plain).expect(200);
    expect(other.body.data).not.toHaveProperty("whatsapp");
    expect(other.body.data.firstName).toBe("Vis");
    const mine = await request(server).get(`/api/v1/members/${active.id}`).set("Cookie", own).expect(200);
    expect(mine.body.data.whatsapp).toBe(active.whatsapp);
    const byAdmin = await request(server).get(`/api/v1/members/${active.id}`).set("Cookie", admin).expect(200);
    expect(byAdmin.body.data.whatsapp).toBe(active.whatsapp);
  });

  it("keeps constituent records to the People directory's audience", async () => {
    await request(server).get(`/api/v1/constituents/${active.id}`).set("Cookie", financeTitle).expect(403);
    await request(server).get(`/api/v1/constituents/${active.id}`).set("Cookie", admin).expect(200);
  });
});
