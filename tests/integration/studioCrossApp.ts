/**
 * YPF Studio and the other YPF apps: media requests raised from People and Finance, the monthly AI spend
 * Finance receives, the read-only oversight of the UMS super admin and the board, clocking in from Studio,
 * and who sees Studio in the suite switcher (GET /core/me).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, inArray, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { assignRole, CoreRoles, publishEvent, systemActor, type Actor } from "@/modules/core/public";
import { AuditEvents, OutboxEvents, ProcessedEvents, RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { runDomainEventHandler } from "@/modules/core/events/outboxWorker";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioDesignRequests, StudioDesigns, StudioPosts } from "@/modules/studio/db/schema";
import { designVersionHash } from "@/modules/studio/services/creative";
import { HrRoles } from "@/modules/hr/public";
import { ClockEntries } from "@/modules/hr/db/schema";
import { JournalEntries } from "@/modules/finance/db/schema";
import { FinanceRoles } from "@/modules/finance/public";
import { STUDIO_AI_SPEND_EVENT, STUDIO_SPEND_ACTION } from "@/modules/finance/services/studioSpend";
import { listNotifications } from "@/modules/finance/services/notifications";

const tag = randomUUID().slice(0, 8);
const made: string[] = [];
const SELFIE = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString("base64");

async function person(label: string) {
  const email = `xapp-${label}-${tag}@ypf.test`;
  const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: label, lastName: `Xapp${tag}`, email }).returning();
  made.push(c.id);
  const userId = randomUUID();
  const s = await createSession({ constituentId: c.id, userId });
  await dbClient.db.transaction((tx) => markMfaVerified(tx, s.id, "TOTP"));
  const cookie = `access_token=${encodeData({ id: userId, constituentId: c.id, email, fullName: `${label} Xapp${tag}`, roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
  return { id: c.id, email, cookie, actor: { type: "USER", constituentId: c.id, email } as Actor };
}
type P = Awaited<ReturnType<typeof person>>;

const studio = (p: P) => ({
  get: (url: string) => request(server).get(`/api/v1/studio${url}`).set("Cookie", p.cookie),
  post: (url: string, body: unknown = {}) => request(server).post(`/api/v1/studio${url}`).set("Cookie", p.cookie).send(body as object),
  put: (url: string, body: unknown = {}) => request(server).put(`/api/v1/studio${url}`).set("Cookie", p.cookie).send(body as object),
  patch: (url: string, body: unknown = {}) => request(server).patch(`/api/v1/studio${url}`).set("Cookie", p.cookie).send(body as object),
  del: (url: string) => request(server).delete(`/api/v1/studio${url}`).set("Cookie", p.cookie),
});

/** A working day at least `n` days ahead (so lead times pass). */
function later(n: number) {
  const d = new Date(Date.now() + n * 86_400_000);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// A year of its own per run, so a database that already holds earlier runs (audit rows are permanent) still gives clean counts.
const YEAR = 1200 + (parseInt(tag.slice(0, 4), 16) % 800);
const MONTHS = [`${YEAR}-05`, `${YEAR}-06`, `${YEAR}-07`];
/** Publishes the event the way Studio does, then runs Finance's handler as the worker would. */
async function studioReports(month: string, payload: Record<string, unknown>) {
  const id = await dbClient.db.transaction(async (tx) => {
    await publishEvent(tx, { type: STUDIO_AI_SPEND_EVENT, aggregate: { type: "studio_ai_spend", id: month }, payload: { month, currency: "GHS", ...payload }, actor: systemActor("test") });
    const [row] = await tx.select({ id: OutboxEvents.id }).from(OutboxEvents).where(and(eq(OutboxEvents.eventType, STUDIO_AI_SPEND_EVENT), eq(OutboxEvents.aggregateId, month)));
    return row.id;
  });
  await runDomainEventHandler({ eventId: id, handler: "finance.studio-ai-spend" });
  return id;
}
const spendAudit = (month: string) => dbClient.db.select().from(AuditEvents).where(and(eq(AuditEvents.module, "finance"), eq(AuditEvents.action, STUDIO_SPEND_ACTION), eq(AuditEvents.resourceId, month)));

describe("Studio and the other YPF apps", () => {
  let postId: string, designId: string;
  let lead: P, hrStaff: P, finStaff: P, accountant: P, treasurer: P, oversight: P, board: P, member: P, clerk: P;
  const requestIds: string[] = [];

  beforeAll(async () => {
    const [a] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Xapp", lastName: `Admin${tag}`, email: `xapp-admin-${tag}@ypf.test` }).returning();
    made.push(a.id);
    const admin: Actor = { type: "USER", constituentId: a.id, email: a.email ?? undefined, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
    [lead, hrStaff, finStaff, accountant, treasurer, oversight, board, member, clerk] = await Promise.all(["lead", "hr", "fin", "acct", "treas", "oversight", "board", "member", "clerk"].map(person));
    await assignRole({ constituentId: lead.id, role: StudioRoles.COMMS_LEAD, reason: "Cross-app test" }, admin);
    await assignRole({ constituentId: hrStaff.id, role: HrRoles.OFFICER }, admin);
    await assignRole({ constituentId: finStaff.id, role: FinanceRoles.AUDITOR, validUntil: new Date(Date.now() + 30 * 86_400_000) }, admin);
    await assignRole({ constituentId: accountant.id, role: FinanceRoles.ACCOUNTANT }, admin);
    await assignRole({ constituentId: treasurer.id, role: FinanceRoles.TREASURER }, admin);
    await assignRole({ constituentId: oversight.id, role: CoreRoles.OVERSIGHT_ADMIN, reason: "Cross-app test" }, admin);
    await assignRole({ constituentId: board.id, role: CoreRoles.BOARD_MEMBER, reason: "Cross-app test" }, admin);
    await assignRole({ constituentId: clerk.id, role: StudioRoles.CONTRIBUTOR }, admin);
  });

  afterAll(async () => {
    const db = dbClient.db;
    if (requestIds.length) await db.delete(StudioDesignRequests).where(inArray(StudioDesignRequests.id, requestIds));
    await db.delete(StudioPosts).where(inArray(StudioPosts.authorId, made));
    await db.delete(StudioDesigns).where(inArray(StudioDesigns.ownerId, made));
    await db.delete(ClockEntries).where(inArray(ClockEntries.constituentId, made));
    const events = await db.select({ id: OutboxEvents.id }).from(OutboxEvents).where(and(eq(OutboxEvents.eventType, STUDIO_AI_SPEND_EVENT), inArray(OutboxEvents.aggregateId, MONTHS)));
    if (events.length) await db.delete(ProcessedEvents).where(inArray(ProcessedEvents.eventId, events.map((e) => e.id)));
    await db.delete(OutboxEvents).where(and(eq(OutboxEvents.eventType, STUDIO_AI_SPEND_EVENT), inArray(OutboxEvents.aggregateId, MONTHS)));
    await db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
  });

  // ─── 1. Media requests raised from People and Finance ────────────────────

  const brief = (from: string, title: string) => ({ from, type: "post", title, brief: "Announce the new staff handbook on our channels.", channels: ["linkedin", "email"], deadline: later(14), eventId: null });

  it("People and Finance staff raise requests that land on Studio's board, marked with the app they came from", async () => {
    const a = await studio(hrStaff).post("/requests", brief("people", `Handbook ${tag}`)).expect(201);
    const b = await studio(finStaff).post("/requests", brief("finance", `Audit notice ${tag}`)).expect(201);
    requestIds.push(a.body.data.id, b.body.data.id);

    const board = (await studio(lead).get("/requests").expect(200)).body.data.rows as { id: string; from: string; requesterId: string; status: string }[];
    expect(board.find((r) => r.id === a.body.data.id)).toMatchObject({ from: "people", requesterId: hrStaff.id, status: "todo" });
    expect(board.find((r) => r.id === b.body.data.id)).toMatchObject({ from: "finance", requesterId: finStaff.id, status: "todo" });
    const rows = await dbClient.db.select().from(AuditEvents).where(and(eq(AuditEvents.module, "studio"), eq(AuditEvents.action, "studio.request_created"), inArray(AuditEvents.resourceId, requestIds)));
    expect(rows.map((r) => (r.after as { from: string }).from).sort()).toEqual(["finance", "people"]);
  });

  it("the requester sees only their own requests, with the media team's replies and progress", async () => {
    const mine = (await studio(hrStaff).get("/requests/mine").expect(200)).body.data.rows as { id: string; title: string }[];
    expect(mine.map((r) => r.title)).toEqual([`Handbook ${tag}`]);
    const id = mine[0].id;

    await studio(lead).post(`/requests/${id}/comments`, { text: "Which logo should we use?" }).expect(200);
    await studio(hrStaff).post(`/requests/${id}/comments`, { text: "The 2026 one, please." }).expect(200);
    await studio(lead).post(`/requests/${id}/assign`, { assigneeId: lead.id }).expect(200);
    await studio(lead).post(`/requests/${id}/status`, { status: "doing" }).expect(200);

    const one = (await studio(hrStaff).get(`/requests/${id}`).expect(200)).body.data;
    expect(one.request).toMatchObject({ status: "doing", canManage: false, canEdit: false });
    expect(one.request.comments.map((c: { text: string }) => c.text)).toEqual(["Which logo should we use?", "The 2026 one, please."]);
    expect(one.names[lead.id]).toContain("lead");
    expect(one.request.history.length).toBeGreaterThan(1);

    // Someone else's request is not found, not forbidden.
    await studio(finStaff).get(`/requests/${id}`).expect(404);
    await studio(finStaff).post(`/requests/${id}/comments`, { text: "Let me in" }).expect(404);
  });

  it("the requester can cancel and reopen from their own app; a member without a role cannot ask at all", async () => {
    const id = (await studio(hrStaff).get("/requests/mine").expect(200)).body.data.rows[0].id as string;
    await studio(hrStaff).post(`/requests/${id}/cancel`, { reason: "Handbook is postponed" }).expect(200);
    expect((await studio(hrStaff).get(`/requests/${id}`)).body.data.request.status).toBe("cancelled");
    await studio(hrStaff).post(`/requests/${id}/reopen`, {}).expect(200);
    expect((await studio(hrStaff).get(`/requests/${id}`)).body.data.request.status).toBe("doing") // reopened where it was: the media team still has it;

    const denied = await studio(member).post("/requests", brief("people", `Nope ${tag}`)).expect(403);
    expect(denied.body.code).toBe("NOT_STAFF");
    await request(server).get("/api/v1/studio/requests/mine").expect(401);
  });

  it("enforces the lead time and takes reference files uploaded through the library", async () => {
    const soon = await studio(finStaff).post("/requests", { ...brief("finance", `Too soon ${tag}`), deadline: later(1) }).expect(422);
    expect(soon.body.code).toBe("LEAD_TIME");
    const urgent = await studio(finStaff).post("/requests", { ...brief("finance", `Urgent ${tag}`), deadline: later(1), priority: "urgent", urgentReason: "Auditors arrive tomorrow" }).expect(201);
    requestIds.push(urgent.body.data.id);

    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");
    const up = await request(server).post("/api/v1/studio/library/files").set("Cookie", finStaff.cookie).attach("file", png, "logo.png").expect(201);
    const withFile = await studio(finStaff).post("/requests", { ...brief("finance", `With file ${tag}`), attachments: [{ id: up.body.data.id, name: "logo.png" }] }).expect(201);
    requestIds.push(withFile.body.data.id);
    const got = (await studio(finStaff).get(`/requests/${withFile.body.data.id}`)).body.data.request;
    expect(got.attachments).toHaveLength(1);
    const file = await request(server).get(`/api/v1/studio${got.attachments[0].url}`).set("Cookie", finStaff.cookie).expect(200);
    expect(file.headers["content-type"]).toMatch(/image\/png/);
    // The media team can open it too; another requester cannot.
    await request(server).get(`/api/v1/studio${got.attachments[0].url}`).set("Cookie", lead.cookie).expect(200);
    await request(server).get(`/api/v1/studio${got.attachments[0].url}`).set("Cookie", hrStaff.cookie).expect(404);
  });

  // ─── 2. Finance receives the monthly AI spend ────────────────────────────

  it("Finance notes Studio's monthly AI spend in its audit trail and books nothing by itself", async () => {
    await studioReports(MONTHS[0], { totalGhs: "12.40", uses: 31, capGhs: "500.00", byFeature: [{ feature: "studio.transcribe", costGhs: "12.00", uses: 3 }, { feature: "studio.tag", costGhs: "0.40", uses: 28 }] });
    const rows = await spendAudit(MONTHS[0]);
    expect(rows).toHaveLength(1);
    expect(rows[0].actorLabel).toBe("studio-ai-spend");
    expect(rows[0].after).toMatchObject({ month: MONTHS[0], amount: "12.40", currency: "GHS", uses: 31, byFeature: [{ feature: "studio.transcribe", costGhs: "12.00", uses: 3 }, { feature: "studio.tag", costGhs: "0.40", uses: 28 }] });
    expect(rows[0].metadata).toMatchObject({ source: "studio", booked: false });
    const [{ n }] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(JournalEntries).where(eq(JournalEntries.sourceType, "studio_ai_spend"));
    expect(n).toBe(0);
  });

  it("handles a month once, even if the event is delivered twice", async () => {
    const [ev] = await dbClient.db.select().from(OutboxEvents).where(and(eq(OutboxEvents.eventType, STUDIO_AI_SPEND_EVENT), eq(OutboxEvents.aggregateId, MONTHS[0])));
    await runDomainEventHandler({ eventId: ev.id, handler: "finance.studio-ai-spend" });
    expect(await spendAudit(MONTHS[0])).toHaveLength(1);
  });

  it("drops a payload that does not look right instead of recording it", async () => {
    await studioReports(MONTHS[1], { totalGhs: "-5; DROP TABLE" });
    await studioReports("not-a-month", { totalGhs: "1.00" }).catch(() => undefined);
    expect(await spendAudit(MONTHS[1])).toHaveLength(0);
  });

  it("tells the people who book journals (not everyone in Finance), with the amount, until they read it", async () => {
    const entity = randomUUID();
    const mine = await listNotifications(entity, accountant.actor, { approvesBudgetMoves: false, booksJournals: true });
    const note = mine.find((n) => n.id === `studio-ai:${MONTHS[0]}`);
    expect(note).toBeDefined();
    expect(note!.title).toMatch(new RegExp(`Studio AI use for May ${YEAR}: GHS 12\\.40`));
    expect(note!.body).toMatch(/not an invoice/);
    expect(note!.href).toBe("/ledger/journals");
    expect(JSON.stringify(note)).not.toContain(lead.id);

    const treasurerNotes = await listNotifications(entity, treasurer.actor, { approvesBudgetMoves: false, booksJournals: false });
    expect(treasurerNotes.find((n) => n.id.startsWith("studio-ai:"))).toBeUndefined();
  });

  it("a month with no spend is noted for the record but not announced", async () => {
    await studioReports(MONTHS[2], { totalGhs: "0.00", uses: 0, byFeature: [] });
    expect(await spendAudit(MONTHS[2])).toHaveLength(1);
    const notes = await listNotifications(randomUUID(), accountant.actor, { approvesBudgetMoves: false, booksJournals: true });
    expect(notes.find((n) => n.id === `studio-ai:${MONTHS[2]}`)).toBeUndefined();
  });

  // ─── 3. UMS super admin and board: read-only oversight ───────────────────

  it("the UMS super admin reads Studio's audit trail, AI use, posts and spend summary", async () => {
    const o = studio(oversight);
    expect((await o.get("/audit").expect(200)).body.success).toBe(true);
    const usage = (await o.get("/ai/usage").expect(200)).body.data;
    expect(usage).toBeDefined();
    await o.get("/ai/spend-summary?month=2001-05").expect(200);
    await o.get("/posts").expect(200);
    const seen = (await o.get("/requests").expect(200)).body.data.rows as { id: string }[];
    expect(seen.map((r) => r.id)).toContain(requestIds[0]);
    await o.get(`/requests/${requestIds[0]}`).expect(200);
    await o.get("/library/events").expect(200);
    await o.get("/brand-kit").expect(200);
  });

  it("the board reads the audit trail, AI use and posts, but not the library", async () => {
    const b = studio(board);
    await b.get("/audit").expect(200);
    await b.get("/ai/usage").expect(200);
    await b.get("/ai/spend-summary?month=2001-05").expect(200);
    await b.get("/posts").expect(200);
    await b.get("/library/events").expect(403);
    await b.get("/brand-kit").expect(403);
  });

  it("neither can change anything in Studio: every write route answers 403", async () => {
    // A real post and a real request, so a 403 is the permission check and not a missing record.
    const variants = [{ format: "ig_post", scene: [] }];
    const [d] = await dbClient.db.insert(StudioDesigns).values({ title: "Oversight probe", variants, contentHash: designVersionHash({ title: "Oversight probe", variants }), ownerId: lead.id }).returning();
    designId = d.id;
    postId = (await studio(lead).post("/posts", { title: "Probe post", subject: { kind: "design", id: designId }, channels: [{ platform: "instagram", caption: "Hello", altText: "A probe picture for tests" }] }).expect(201)).body.data.id;
    const reqId = requestIds[0];
    const some = randomUUID();
    for (const who of [oversight, board]) {
      const s = studio(who);
      const writes: (() => request.Test)[] = [
        () => s.post("/posts", { title: "Hello", subject: { kind: "design", id: designId }, channels: [{ platform: "instagram", caption: "x", altText: "A probe picture for tests" }] }),
        () => s.patch(`/posts/${postId}`, { title: "Edited" }),
        () => s.post(`/posts/${postId}/submit`, { proposedAt: null }),
        () => s.post(`/posts/${postId}/review`, { decision: "approve", note: "" }),
        () => s.post(`/posts/${postId}/publish`, {}),
        () => s.del(`/posts/${postId}`),
        () => s.post("/accounts", { platform: "instagram", name: "YPF", handle: "@ypf" }),
        () => s.put("/ai/budget", { cap: "900.00", perUser: "100.00", reason: "Oversight must not do this" }),
        () => s.put("/ai/prices", { prices: {}, reason: "Oversight must not do this" }),
        () => s.post("/library/people", { name: "Someone Else", isMinor: false, guardian: null, scopes: ["social"], validTo: later(200), method: "signed_form", evidenceId: null, witness: null }),
        () => s.post(`/library/people/${some}/withdraw`, { reason: "No right to do this" }),
        () => s.post("/volunteers/invite", { email: "a@b.test" }),
        () => s.post(`/requests/${reqId}/assign`, { assigneeId: who.id }),
        () => s.post(`/requests/${reqId}/decline`, { reason: "No right to do this" }),
        () => s.post(`/requests/${reqId}/status`, { status: "done" }),
        () => s.post("/ai/assistant/send", { chatId: null, text: "Spend the budget" }),
      ];
      const results = [];
      for (const w of writes) results.push(await w());
      expect(results.map((r) => `${r.status}`), `${who.email}: ${results.map((r) => r.status).join(",")}`).toEqual(results.map(() => "403"));
    }
    const [post] = await dbClient.db.select().from(StudioPosts).where(eq(StudioPosts.id, postId));
    expect(post).toMatchObject({ title: "Probe post", status: "draft" });
  });

  it("the audit trail never shows an oversight change, because none can be made", async () => {
    const rows = await dbClient.db.select().from(AuditEvents).where(and(eq(AuditEvents.module, "studio"), inArray(AuditEvents.actorId, [oversight.id, board.id])));
    expect(rows.map((r) => r.action)).toEqual([]);
  });

  // ─── 4. The suite switcher and clocking in ───────────────────────────────

  it("GET /core/me shows Studio only to people with Studio access (and read-only access to oversight)", async () => {
    const me = async (p: P) => (await request(server).get("/api/v1/core/me").set("Cookie", p.cookie).expect(200)).body.data.apps as Record<string, { access: boolean; roles: string[] }>;
    expect((await me(lead)).studio).toMatchObject({ access: true, roles: [StudioRoles.COMMS_LEAD] });
    expect((await me(hrStaff)).studio.access).toBe(false);
    expect((await me(finStaff)).studio.access).toBe(false);
    expect((await me(member)).studio.access).toBe(false);
    expect((await me(oversight)).studio.access).toBe(true);
    expect((await me(board)).studio.access).toBe(true);
    expect((await me(hrStaff)).people.access).toBe(true);
    expect((await me(finStaff)).finance.access).toBe(true);
  });

  it("Studio staff clock in through the shared HR clock, tagged as Studio", async () => {
    const res = await request(server).post("/api/v1/hr/clock/in").set("Cookie", clerk.cookie).send({ app: "Studio", site: "REMOTE", photo: SELFIE, device: "Test phone" }).expect(201);
    expect(res.body.data).toMatchObject({ app: "STUDIO", site: "REMOTE" });
    const today = (await request(server).get("/api/v1/hr/clock/me").set("Cookie", clerk.cookie).expect(200)).body.data;
    expect(today.today).toMatchObject({ app: "STUDIO", out: null });
    await request(server).post("/api/v1/hr/clock/out").set("Cookie", clerk.cookie).send({ photo: SELFIE, device: "Test phone" }).expect(200);
    await request(server).post("/api/v1/hr/clock/in").set("Cookie", member.cookie).send({ app: "Studio", site: "REMOTE", photo: SELFIE }).expect(403);
  });
});
