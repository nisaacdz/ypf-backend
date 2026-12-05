/**
 * UMS notifications: what a member sees about themselves, what an admin sees
 * about others, and read tracking (announcements stay in step both ways).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { HrRoles } from "@/modules/hr/public";
import { RoleRequests } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";

const DAY = 86_400_000;
type Item = { id: string; kind: string; title: string; href: string | null; read: boolean };

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Notify", lastName: label, email: `un-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return c;
}

async function cookieFor(c: { id: string; email: string | null }, opts: { roles?: string[]; profiles?: string[]; mfa?: boolean } = {}) {
  const userId = randomUUID();
  const session = await createSession({ constituentId: c.id, userId });
  if (opts.mfa !== false) await dbClient.db.transaction((tx) => markMfaVerified(tx, session.id, "TOTP"));
  return `access_token=${encodeData({ id: userId, constituentId: c.id, email: c.email ?? "", fullName: "Notify Test", roles: opts.roles ?? [], profiles: opts.profiles ?? ["MEMBER"], sid: session.id }, { expiresIn: "1h" })}`;
}

describe("UMS notifications", () => {
  let member: Awaited<ReturnType<typeof person>>;
  let admin: Awaited<ReturnType<typeof person>>;
  let approver: Awaited<ReturnType<typeof person>>;
  let memberCookie: string;
  const ids = { announcement: "", dues: "", reminder: "", event: "", contact: "", granted: "", pending: "", membership: "" };

  beforeAll(async () => {
    [member, admin, approver] = await Promise.all([person("member"), person("admin"), person("approver")]);
    memberCookie = await cookieFor(member);

    // Joined almost a year ago, so the card runs out within 30 days.
    const started = new Date(Date.now() - 350 * DAY);
    const [m] = await dbClient.db.insert(schema.Members).values({ constituentId: member.id, startedAt: started }).returning();
    ids.membership = m.id;

    const [a] = await dbClient.db
      .insert(schema.Announcements)
      .values({ title: `Town hall ${randomUUID().slice(0, 6)}`, content: "**Join us** on <b>Friday</b>.", targetCriteria: {} as never, status: "PUBLISHED", publishedAt: new Date(Date.now() - DAY) })
      .returning();
    ids.announcement = a.id;
    await dbClient.db.insert(schema.ConstituentAnnouncements).values({ announcementId: a.id, constituentId: member.id });

    // A past period, so this never becomes anyone's "current month" dues.
    const [d] = await dbClient.db.insert(schema.Dues).values({ amount: "20.00", currency: "GHS", periodStart: new Date("2020-01-01"), periodEnd: new Date("2020-01-31") }).returning();
    ids.dues = d.id;
    const [r] = await dbClient.db.insert(schema.DuesReminders).values({ constituentId: member.id, duesId: d.id }).returning();
    ids.reminder = r.id;

    const start = new Date(Date.now() + DAY);
    const [e] = await dbClient.db
      .insert(schema.Events)
      .values({ name: "Mentorship evening", type: "MENTORSHIP", scheduledStart: start, scheduledEnd: new Date(start.getTime() + 2 * 3_600_000), location: "Accra" })
      .returning();
    ids.event = e.id;
    await dbClient.db.insert(schema.EventAttendees).values({ eventId: e.id, constituentId: member.id });

    const [g] = await dbClient.db
      .insert(RoleRequests)
      .values({ constituentId: member.id, action: "GRANT", role: HrRoles.OFFICER, module: "hr", reason: "Help with onboarding", requestedBy: admin.id, status: "APPROVED", decidedBy: approver.id, decidedAt: new Date(), decisionComment: "Welcome aboard" })
      .returning();
    ids.granted = g.id;
    const [p] = await dbClient.db
      .insert(RoleRequests)
      .values({ constituentId: member.id, action: "GRANT", role: HrRoles.PAYROLL_OFFICER, module: "hr", reason: "December payroll", requestedBy: member.id })
      .returning();
    ids.pending = p.id;

    const [c] = await dbClient.db.insert(schema.ContactSubmissions).values({ name: "Ama Visitor", email: `visitor-${randomUUID().slice(0, 6)}@ypf.test`, subject: "Partnership idea", message: "Hello" }).returning();
    ids.contact = c.id;
  });

  afterAll(async () => {
    if (!ids.contact) return; // setup failed part-way; the rows it made are tagged by name for manual cleanup
    await dbClient.db.delete(schema.ContactSubmissions).where(eq(schema.ContactSubmissions.id, ids.contact));
    await dbClient.db.delete(schema.Events).where(eq(schema.Events.id, ids.event));
    await dbClient.db.delete(schema.Announcements).where(eq(schema.Announcements.id, ids.announcement));
    await dbClient.db.delete(schema.DuesReminders).where(eq(schema.DuesReminders.id, ids.reminder));
    await dbClient.db.delete(schema.Dues).where(eq(schema.Dues.id, ids.dues));
    await dbClient.db.delete(RoleRequests).where(inArray(RoleRequests.id, [ids.granted, ids.pending]));
  });

  const list = (cookie: string) => request(server).get("/api/v1/notifications").set("Cookie", cookie).expect(200).then((r) => r.body.data as { items: Item[]; unread: number });

  it("tells a member about their own things, and nothing about others", async () => {
    const { items, unread } = await list(memberCookie);
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get(`ann:${ids.announcement}`)).toMatchObject({ kind: "announcement", href: `/dashboard/me/announcements/${ids.announcement}`, read: false });
    expect(byId.get(`dues:${ids.reminder}`)).toMatchObject({ kind: "dues", title: "Your dues for January 2020 aren't fully paid", href: "/dashboard/me/dues" });
    expect(byId.get(`event:${ids.event}:soon`)).toMatchObject({ kind: "event", title: "Coming up: Mentorship evening" });
    expect(byId.get(`role:${ids.granted}:APPROVED`)?.title).toMatch(/^You now have the .+ role$/);
    expect(items.find((i) => i.id.startsWith(`card:${ids.membership}:`))).toMatchObject({ kind: "membership", href: "/dashboard/me/membership-card" });
    // Their own pending request isn't something for them to review, and they don't read the inbox.
    expect(items.some((i) => i.kind === "review" || i.kind === "message")).toBe(false);
    expect(unread).toBe(items.filter((i) => !i.read).length);
  });

  it("keeps read state, and announcements stay in step with their own read flag", async () => {
    await request(server).post("/api/v1/notifications/read").set("Cookie", memberCookie).send({ ids: [`ann:${ids.announcement}`, `dues:${ids.reminder}`] }).expect(200);
    const { items } = await list(memberCookie);
    expect(items.find((i) => i.id === `ann:${ids.announcement}`)?.read).toBe(true);
    expect(items.find((i) => i.id === `dues:${ids.reminder}`)?.read).toBe(true);
    const [ca] = await dbClient.db
      .select()
      .from(schema.ConstituentAnnouncements)
      .where(and(eq(schema.ConstituentAnnouncements.announcementId, ids.announcement), eq(schema.ConstituentAnnouncements.constituentId, member.id)));
    expect(ca.isRead).toBe(true);

    await request(server).post("/api/v1/notifications/read").set("Cookie", memberCookie).send({}).expect(200);
    expect((await list(memberCookie)).unread).toBe(0);
  });

  it("shows an admin role changes to review and new messages", async () => {
    const { items } = await list(await cookieFor(admin, { roles: ["ADMIN.SUPER_ADMIN"], profiles: ["ADMIN"] }));
    expect(items.find((i) => i.id === `review:${ids.pending}`)).toMatchObject({ kind: "review", href: `/dashboard/admin/access?tab=waiting&review=${ids.pending}` });
    expect(items.find((i) => i.id === `review:${ids.pending}`)?.title).toContain("Notify member");
    expect(items.find((i) => i.id === `message:${ids.contact}`)).toMatchObject({ title: "New message: Partnership idea", href: "/dashboard/admin/contact-submissions" });
  });

  it("leaves reviews out until the session has passed two-step sign-in", async () => {
    const { items } = await list(await cookieFor(admin, { roles: ["ADMIN.SUPER_ADMIN"], profiles: ["ADMIN"], mfa: false }));
    // Role reviews need two-step sign-in. (A dues change waiting for the super
    // admin still shows: approving it asks for the code.)
    expect(items.some((i) => i.kind === "review" && !i.id.startsWith("review:duespolicy:"))).toBe(false);
    expect(items.some((i) => i.id === `message:${ids.contact}`)).toBe(true);
  });

  it("needs sign-in", async () => {
    await request(server).get("/api/v1/notifications").expect(401);
  });
});
