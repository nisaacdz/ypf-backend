/**
 * YPF Studio campaigns (unique names, tagging, deleting keeps the work) and volunteer designers (end date within
 * a year, chapter scope that ends by itself, revoke, and the database refusing a longer grant).
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import { and, eq, isNull } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { RoleAssignments } from "@/modules/core/db/schema";
import { StudioRoles } from "@/modules/studio/policies";
import { registerWorkTarget } from "@/modules/studio/services/work/targets";
import { StudioVolunteerGrants } from "@/modules/studio/db/schema";
import { type P, brief, del, get, patch, person, post, put, tag, workWorld } from "../studioWorkWorld";
import { inDays } from "../studioHelpers";

describe("YPF Studio work: campaigns and volunteer designers", () => {
  const w = workWorld();
  let lead: P, designer: P, contributor: P, staff: P, member: P, auditor: P, vol: P, notVol: P, superAdmin: P, chapterA: { id: string; name: string }, chapterB: { id: string; name: string }, eventA: string, eventB: string, requestId: string;
  beforeAll(() => {
    ({ lead, designer, contributor, staff, member, auditor, vol, notVol, superAdmin, chapterA, chapterB, eventA, eventB } = w.who());
  });

  describe("campaigns", () => {
    let campaign: string;
    it("is managed by the comms team, with unique names", async () => {
      const body = { name: `Back to School ${tag}`, start: "2026-10-01", end: "2026-12-20", goal: "Book packs", description: "", color: "#ff7f0b" };
      await post(contributor, "/campaigns", body).expect(403);
      await post(designer, "/campaigns", { ...body, end: "2026-09-01" }).expect(422);
      await post(designer, "/campaigns", { ...body, color: "orange" }).expect(400);
      campaign = (await post(designer, "/campaigns", body).expect(201)).body.data.id;
      await post(lead, "/campaigns", { ...body, name: body.name.toUpperCase() }).expect(409);
      await patch(designer, `/campaigns/${campaign}`, { ...body, goal: "Book packs for 1,000 pupils" }).expect(200);
      const one = (await get(contributor, `/campaigns/${campaign}`).expect(200)).body.data.campaign;
      expect(one).toMatchObject({ name: body.name, goal: "Book packs for 1,000 pupils", requests: [], posts: [], designs: [], videos: [] });
      await get(contributor, `/campaigns/${randomUUID()}`).expect(404);
    });

    it("tags requests, designs, videos and posts, and lists them", async () => {
      const name = `Back to School ${tag}`;
      requestId = (await post(staff, "/requests", brief()).expect(201)).body.data.id;
      await put(staff, "/campaign-tags", { kind: "request", id: requestId, campaign: name }).expect(200);
      await put(member, "/campaign-tags", { kind: "request", id: requestId, campaign: null }).expect(404);
      await put(contributor, "/campaign-tags", { kind: "request", id: requestId, campaign: "Nope" }).expect(422);
      expect((await get(staff, `/requests/${requestId}`)).body.data.request.campaign).toBe(name);

      registerWorkTarget("design", {});
      const design = randomUUID();
      await put(staff, "/campaign-tags", { kind: "design", id: design, campaign: name }).expect(403);
      await put(designer, "/campaign-tags", { kind: "design", id: design, campaign: name }).expect(200);
      const loaded: string[][] = [];
      registerWorkTarget("design", { load: async (ids) => { loaded.push(ids); return ids.map((id) => ({ id, title: "Poster" })); } });
      const one = (await get(designer, `/campaigns/${(await get(designer, "/campaigns")).body.data.find((c: { name: string }) => c.name === name).id}`)).body.data.campaign;
      expect(one.designs).toEqual([{ id: design, title: "Poster" }]);
      expect(one.requests.map((r: { id: string }) => r.id)).toEqual([requestId]);
      const listed = (await get(designer, "/campaigns")).body.data.find((c: { name: string }) => c.name === name);
      expect(listed).toMatchObject({ designs: 1, posts: 0, videos: 0, requests: 1 });
      await put(designer, "/campaign-tags", { kind: "design", id: design, campaign: null }).expect(200);
      expect((await get(designer, "/campaigns")).body.data.find((c: { name: string }) => c.name === name).designs).toBe(0);
      await put(designer, "/campaign-tags", { kind: "design", id: design, campaign: name }).expect(200);
    });

    it("deleting a campaign untags the work and keeps it", async () => {
      await del(designer, `/campaigns/${campaign}`).expect(403);
      await del(lead, `/campaigns/${campaign}`).expect(200);
      expect((await get(staff, `/requests/${requestId}`)).body.data.request.campaign).toBeNull();
      expect((await get(designer, "/campaigns")).body.data.some((c: { id: string }) => c.id === campaign)).toBe(false);
    });
  });

  describe("volunteer designers", () => {
    const invite = (over: object = {}) => ({ name: "Vol", email: `sw-vol-${tag}@ypf.test`, chapters: [`Alpha Chapter ${tag}`], expiresAt: inDays(90), ...over });
    let grantId: string;

    it("is for the comms lead, with a required end date within a year, an active UMS volunteer and real chapters", async () => {
      await post(designer, "/volunteers/invite", invite()).expect(403);
      await post(lead, "/volunteers/invite", invite({ expiresAt: undefined })).expect(400);
      await post(lead, "/volunteers/invite", invite({ expiresAt: inDays(-1) })).expect(422);
      await post(lead, "/volunteers/invite", invite({ expiresAt: inDays(0) })).expect(422);
      const far = await post(lead, "/volunteers/invite", invite({ expiresAt: inDays(400) })).expect(422);
      expect(far.body.code).toBe("BAD_END_DATE");
      await post(lead, "/volunteers/invite", invite({ chapters: [], projects: [] })).expect(422);
      await post(lead, "/volunteers/invite", invite({ email: "nobody-here@ypf.test" })).expect(404);
      const notVolunteer = await post(lead, "/volunteers/invite", invite({ email: notVol.email })).expect(422);
      expect(notVolunteer.body.code).toBe("NOT_A_VOLUNTEER");
      await post(lead, "/volunteers/invite", invite({ chapters: ["Atlantis"] })).expect(422);
    });

    it("grants chapter-scoped access that ends by itself", async () => {
      const res = await post(lead, "/volunteers/invite", invite({ chapters: [chapterA.name, `Beta Chapter ${tag}`] })).expect(201);
      grantId = res.body.data.id;
      const rows = await dbClient.db.select().from(RoleAssignments).where(and(eq(RoleAssignments.constituentId, vol.id), eq(RoleAssignments.role, StudioRoles.VOLUNTEER), isNull(RoleAssignments.revokedAt)));
      expect(rows.map((r) => r.scopeType)).toEqual(["chapter", "chapter"]);
      expect(rows.map((r) => r.scopeId).sort()).toEqual([chapterA.id, chapterB.id].sort());
      for (const r of rows) expect(r.validUntil!.toISOString().slice(0, 10)).toBe(inDays(91));
      const [g] = await dbClient.db.select().from(StudioVolunteerGrants).where(eq(StudioVolunteerGrants.id, grantId));
      expect(g).toMatchObject({ personId: vol.id, expiresAt: inDays(90), grantedBy: lead.id, revokedAt: null });
      expect([...g.assignmentIds].sort()).toEqual(rows.map((r) => r.id).sort());
      await post(lead, "/volunteers/invite", invite()).expect(409);

      const list = (await get(lead, "/volunteers").expect(200)).body.data;
      expect(list.rows.find((x: { id: string }) => x.id === grantId)).toMatchObject({ constituentId: vol.id, chapters: expect.arrayContaining([chapterA.name]), expiresAt: inDays(90), revokedAt: null, grantedBy: lead.id });
      expect((await get(auditor, "/volunteers").expect(200)).body.data.rows.length).toBeGreaterThan(0);
      await get(designer, "/volunteers").expect(403);
    });

    it("limits what they see to their chapters, and shows who they are", async () => {
      expect((await get(vol, "/me").expect(200)).body.data).toEqual({ roles: [StudioRoles.VOLUNTEER], chapters: expect.arrayContaining([chapterA.name, chapterB.name]) });
      expect((await get(lead, "/me")).body.data).toEqual({ roles: [StudioRoles.COMMS_LEAD], chapters: null });
      expect((await get(superAdmin, "/me")).body.data.roles).toContain("core.oversight_admin");
      expect((await get(member, "/me")).body.data).toEqual({ roles: [], chapters: null });

      const inA = (await post(staff, "/requests", brief({ title: `Chapter A ${tag}`, eventId: eventA })).expect(201)).body.data.id;
      const inB = (await post(staff, "/requests", brief({ title: `Chapter B ${tag}`, eventId: eventB })).expect(201)).body.data.id;
      // Restrict a second volunteer to chapter A only, to test scope against a different chapter.
      const volA = await person("VolA");
      await dbClient.db.insert(schema.Volunteers).values({ constituentId: volA.id, startedAt: new Date(Date.now() - 86_400_000) });
      await post(lead, "/volunteers/invite", { email: volA.email, chapters: [chapterA.name], expiresAt: inDays(30) }).expect(201);
      const seen = (await get(volA, "/requests").expect(200)).body.data.rows.map((r: { id: string }) => r.id);
      expect(seen).toContain(inA);
      expect(seen).not.toContain(inB);
      expect(seen).not.toContain(randomUUID());
      await get(volA, `/requests/${inB}`).expect(404);
      await get(volA, `/requests/${inA}`).expect(200);
      // Their grants are not global: they can't open the audit or other people's volunteers.
      await get(volA, "/audit").expect(403);
      await get(volA, "/volunteers").expect(403);
      expect((await get(volA, "/me")).body.data.chapters).toEqual([chapterA.name]);

      // Assigning respects scope: volA can be given chapter A's request, not B's.
      const noScope = await post(lead, `/requests/${inB}/assign`, { assigneeId: volA.id }).expect(422);
      expect(noScope.body.code).toBe("OUT_OF_SCOPE");
      await post(lead, `/requests/${inA}/assign`, { assigneeId: volA.id }).expect(200);
      const makers = (await get(designer, "/makers").expect(200)).body.data as { id: string; chapters: string[] | null }[];
      expect(makers.find((m) => m.id === volA.id)?.chapters).toEqual([chapterA.name]);
      expect(makers.find((m) => m.id === designer.id)?.chapters).toBeNull();
      expect(makers.some((m) => m.id === contributor.id)).toBe(false);
      await get(member, "/makers").expect(403);
      // Having been assigned, the volunteer sees it even outside any chapter filter.
      expect((await get(volA, "/tasks")).body.data.some((t: { title: string }) => t.title === `Chapter A ${tag}`)).toBe(true);
    });

    it("lists volunteers in the team with their end date", async () => {
      const t = (await get(designer, "/team").expect(200)).body.data as { id: string; roles: string[]; kind: string; until: string | null; chapters: string[] | null }[];
      const v = t.find((m) => m.id === vol.id)!;
      expect(v).toMatchObject({ roles: [StudioRoles.VOLUNTEER], kind: "volunteer", until: inDays(90) });
      expect(v.chapters).toEqual(expect.arrayContaining([chapterA.name, chapterB.name]));
      expect(t.find((m) => m.id === lead.id)).toMatchObject({ kind: "staff", chapters: null, until: null });
      expect(t.some((m) => m.id === member.id)).toBe(false);
    });

    it("drops scope when the end date passes, and on revoke", async () => {
      // Time passes: the grant's end moves into the past.
      await dbClient.db.update(RoleAssignments).set({ validFrom: new Date(Date.now() - 5 * 86_400_000), validUntil: new Date(Date.now() - 1000) }).where(and(eq(RoleAssignments.constituentId, vol.id), eq(RoleAssignments.role, StudioRoles.VOLUNTEER)));
      expect((await get(vol, "/me").expect(200)).body.data).toEqual({ roles: [], chapters: null });
      expect((await get(vol, "/requests")).body.data.rows).toEqual([]);

      await del(designer, `/volunteers/${grantId}`).expect(403);
      await del(lead, `/volunteers/${randomUUID()}`).expect(404);
      await del(lead, `/volunteers/${grantId}`).expect(200);
      await del(lead, `/volunteers/${grantId}`).expect(409);
      const live = await dbClient.db.select().from(RoleAssignments).where(and(eq(RoleAssignments.constituentId, vol.id), eq(RoleAssignments.role, StudioRoles.VOLUNTEER), isNull(RoleAssignments.revokedAt)));
      expect(live).toEqual([]);
      expect((await get(lead, "/volunteers")).body.data.rows.find((x: { id: string }) => x.id === grantId).revokedAt).toBeTruthy();
      // A new grant is possible again after removal.
      await post(lead, "/volunteers/invite", invite({ chapters: [chapterB.name] })).expect(201);
    });

    it("can never be longer than a year, whatever calls the database", async () => {
      const [g] = await dbClient.db.select().from(StudioVolunteerGrants).where(eq(StudioVolunteerGrants.personId, vol.id)).limit(1);
      await expect(dbClient.db.update(StudioVolunteerGrants).set({ expiresAt: inDays(800) }).where(eq(StudioVolunteerGrants.id, g.id))).rejects.toThrow();
    });
  });
});
