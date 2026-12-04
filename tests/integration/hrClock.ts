/**
 * YPF People, first slice: clocking in from any YPF app, and GET /core/me.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { hashSync } from "bcryptjs";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { assignRole, type Actor } from "@/modules/core/public";
import { HrRoles } from "@/modules/hr/public";

// A 1×1 JPEG is enough: the server only checks type and size.
const SELFIE = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString("base64");
const AT_OFFICE = { lat: 5.6358, lng: -0.1613, accuracy: 15, device: "Test phone" };

async function makeUser(label: string) {
  const email = `hr-clock-${label}-${randomUUID().slice(0, 8)}@ypf.test`;
  const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Clock", lastName: label, email }).returning();
  const [u] = await dbClient.db
    .insert(schema.Users)
    .values({ email, username: email, password: hashSync(`Pw-${randomUUID()}`, 4), constituentId: c.id })
    .returning();
  await dbClient.db.insert(schema.Members).values({ constituentId: c.id, startedAt: new Date() });
  const cookie = `access_token=${encodeData(
    { id: u.id, constituentId: c.id, email, fullName: `Clock ${label}`, roles: [], profiles: ["MEMBER"] },
    { expiresIn: "1h" },
  )}`;
  return { constituentId: c.id, email, cookie };
}

describe("clocking in from any YPF app", () => {
  let admin: Actor;
  let member: Awaited<ReturnType<typeof makeUser>>;
  let staff: Awaited<ReturnType<typeof makeUser>>;
  let other: Awaited<ReturnType<typeof makeUser>>;

  beforeAll(async () => {
    const [a] = await dbClient.db
      .insert(schema.Constituents)
      .values({ firstName: "Clock", lastName: "Admin", email: `hr-clock-admin-${randomUUID().slice(0, 8)}@ypf.test` })
      .returning();
    admin = { type: "USER", constituentId: a.id, email: a.email ?? undefined, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
    member = await makeUser("member");
    staff = await makeUser("staff");
    other = await makeUser("other");
    await assignRole({ constituentId: staff.constituentId, role: HrRoles.RECRUITER }, admin);
    await assignRole({ constituentId: other.constituentId, role: HrRoles.OFFICER }, admin);
  });

  it("GET /core/me lists the apps someone may open, with their roles", async () => {
    const m = await request(server).get("/api/v1/core/me").set("Cookie", member.cookie).expect(200);
    expect(m.body.data).toMatchObject({ email: member.email, mfa: { enrolled: false }, session: { aal: 1 } });
    expect(m.body.data.apps.ums.access).toBe(true);
    expect(m.body.data.apps.ums.permissions).toContain("ums.events.view");
    expect(m.body.data.apps.people).toEqual({ access: false, roles: [], permissions: [] });

    const s = await request(server).get("/api/v1/core/me").set("Cookie", staff.cookie).expect(200);
    expect(s.body.data.apps.people).toEqual({ access: true, roles: ["hr.recruiter"], permissions: ["hr.recruitment.manage"] });
    expect(s.body.data.apps.finance.access).toBe(false);
  });

  it("members who aren't staff can't clock in", async () => {
    const res = await request(server).get("/api/v1/hr/clock/me").set("Cookie", member.cookie).expect(403);
    expect(res.body.message).toMatch(/for YPF staff/);
  });

  it("needs a selfie and a location, and a place when working in the field", async () => {
    const noPhoto = await request(server)
      .post("/api/v1/hr/clock/in")
      .set("Cookie", other.cookie)
      .send({ app: "Finance", site: "OFFICE", ...AT_OFFICE })
      .expect(422);
    expect(noPhoto.body.message).toMatch(/selfie/);
    await request(server)
      .post("/api/v1/hr/clock/in")
      .set("Cookie", other.cookie)
      .send({ app: "UMS", site: "OFFICE", photo: SELFIE, device: "x" })
      .expect(422);
    await request(server)
      .post("/api/v1/hr/clock/in")
      .set("Cookie", other.cookie)
      .send({ app: "UMS", site: "FIELD", place: "", photo: SELFIE, ...AT_OFFICE })
      .expect(422);
    await request(server)
      .post("/api/v1/hr/clock/in")
      .set("Cookie", other.cookie)
      .send({ app: "Excel", site: "OFFICE", photo: SELFIE, ...AT_OFFICE })
      .expect(400);
  });

  it("clocks in once a day, works out the site on the server, then clocks out", async () => {
    const res = await request(server)
      .post("/api/v1/hr/clock/in")
      .set("Cookie", staff.cookie)
      .send({ app: "studio", site: "OFFICE", place: "", photo: SELFIE, ...AT_OFFICE })
      .expect(201);
    const entry = res.body.data;
    expect(entry).toMatchObject({
      userId: staff.constituentId,
      app: "STUDIO",
      site: "OFFICE",
      place: "YPF office, East Legon",
      out: null,
      flags: [],
      proofIn: { siteName: "YPF office, East Legon", accuracy: 15, photo: SELFIE },
    });
    expect(entry.proofIn.distanceM).toBeLessThan(50);

    await request(server)
      .post("/api/v1/hr/clock/in")
      .set("Cookie", staff.cookie)
      .send({ app: "UMS", site: "OFFICE", photo: SELFIE, ...AT_OFFICE })
      .expect(409);

    const me = await request(server).get("/api/v1/hr/clock/me").set("Cookie", staff.cookie).expect(200);
    expect(me.headers["cache-control"]).toBe("no-store");
    expect(me.body.data.today.id).toBe(entry.id);
    expect(me.body.data.today.proofIn.photo).toBe(SELFIE);
    expect(me.body.data.recent[0].proofIn.photo).toBeNull(); // lists never carry selfies
    expect(me.body.data.sites.length).toBeGreaterThanOrEqual(3);
    expect(me.body.data.policy).toMatchObject({ requirePhoto: true, lateAfter: "09:15", timezone: "Africa/Accra" });

    const out = await request(server)
      .post("/api/v1/hr/clock/out")
      .set("Cookie", staff.cookie)
      .send({ photo: SELFIE, lat: 5.7, lng: -0.1612, accuracy: 20, device: "Test phone" })
      .expect(200);
    expect(out.body.data.out).not.toBeNull();
    // Same rule as the apps: leaving from far away is flagged for HR.
    expect(out.body.data.flags).toEqual([expect.stringMatching(/^On clock-out: 7\.\d km from the office/)]);
    await request(server).post("/api/v1/hr/clock/out").set("Cookie", staff.cookie).send({ ...AT_OFFICE }).expect(409);

    // Only the owner (or HR with attendance access and two-step sign-in) sees the selfie.
    const mine = await request(server).get(`/api/v1/hr/clock/entries/${entry.id}/photo/in`).set("Cookie", staff.cookie).expect(200);
    expect(mine.headers["content-type"]).toBe("image/jpeg");
    await request(server).get(`/api/v1/hr/clock/entries/${entry.id}/photo/in`).set("Cookie", other.cookie).expect(403);
    await request(server).get(`/api/v1/hr/clock/entries/${entry.id}/photo/in`).set("Cookie", member.cookie).expect(403);
  });

  it("HR lists need two-step sign-in", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const res = await request(server).get(`/api/v1/hr/clock/entries?from=${today}&to=${today}`).set("Cookie", other.cookie).expect(403);
    expect(JSON.stringify(res.body)).toMatch(/MFA|two-step|sign/i);
  });
});
