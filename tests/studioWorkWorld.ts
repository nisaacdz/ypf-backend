/**
 * Shared setup for the YPF Studio work tests (studioWork*.ts): the team, chapters and events, the HTTP helpers,
 * and the cleanup of everything the file made.
 */
import { randomUUID } from "crypto";
import { beforeAll, afterAll } from "vitest";
import request from "supertest";
import { eq, inArray, or } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { HrRoles } from "@/modules/hr/public";
import { RoleAssignments, RoleRequests } from "@/modules/core/db/schema";
import { StudioRoles } from "@/modules/studio/policies";
import { registerWorkTarget } from "@/modules/studio/services/work/targets";
import { StudioBlobs, StudioCampaigns, StudioDesignRequests, StudioVolunteerGrants } from "@/modules/studio/db/schema";
import { makeKit, type TestPerson, inDays } from "./studioHelpers";

export const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6300010000000500010d0a2db40000000049454e44ae426082", "hex");
export const get = (w: P, path: string) => request(server).get(`/api/v1/studio${path}`).set("Cookie", w.cookie);
export const post = (w: P, path: string, body: object = {}) => request(server).post(`/api/v1/studio${path}`).set("Cookie", w.cookie).send(body);
export const patch = (w: P, path: string, body: object) => request(server).patch(`/api/v1/studio${path}`).set("Cookie", w.cookie).send(body);
export const put = (w: P, path: string, body: object) => request(server).put(`/api/v1/studio${path}`).set("Cookie", w.cookie).send(body);
export const del = (w: P, path: string) => request(server).delete(`/api/v1/studio${path}`).set("Cookie", w.cookie);
export const brief = (over: object = {}) => ({ type: "post", title: `Thank-you post ${tag}`, brief: "We handed out 300 book packs and want to thank our partners.", channels: ["instagram", "linkedin"], deadline: inDays(14), eventId: null, ...over });

const kit = makeKit("sw", "Work");
export const { tag, made, person } = kit;
export type P = TestPerson;

export function workWorld() {
  let lead: P, lead2: P, designer: P, contributor: P, staff: P, member: P, auditor: P, vol: P, notVol: P, superAdmin: P, target: P;
  let chapterA: { id: string; name: string }, chapterB: { id: string; name: string };
  let eventA: string, eventB: string;

  beforeAll(async () => {
    [lead, lead2, designer, contributor, staff, member, auditor, vol, notVol, target] = await Promise.all([
      person("Lead", { grant: [StudioRoles.COMMS_LEAD] }),
      person("Lead2", { grant: [StudioRoles.COMMS_LEAD] }),
      person("Designer", { grant: [StudioRoles.DESIGNER] }),
      person("Contrib", { grant: [StudioRoles.CONTRIBUTOR] }),
      person("Staff", { grant: [HrRoles.OFFICER] }),
      person("Member"),
      person("Auditor", { grant: [StudioRoles.AUDITOR] }),
      person("Vol"),
      person("NotVol"),
      person("Target"),
    ]);
    superAdmin = await person("Super", { legacy: ["ADMIN.SUPER_ADMIN"] });
    [chapterA, chapterB] = await Promise.all(
      ["Alpha", "Beta"].map(async (n) => {
        const [c] = await dbClient.db.insert(schema.Chapters).values({ name: `${n} Chapter ${tag}`, country: "Ghana" }).returning();
        return { id: c.id, name: c.name };
      }),
    );
    const mk = async (name: string, chapterId: string) => {
      const [e] = await dbClient.db.insert(schema.Events).values({ name, type: "WORKSHOP", scheduledStart: new Date(Date.now() + 20 * 86_400_000), scheduledEnd: new Date(Date.now() + 21 * 86_400_000), location: "Accra", chapterId }).returning();
      return e.id;
    };
    eventA = await mk(`Event A ${tag}`, chapterA.id);
    eventB = await mk(`Event B ${tag}`, chapterB.id);
    await dbClient.db.insert(schema.Volunteers).values({ constituentId: vol.id, startedAt: new Date(Date.now() - 86_400_000) });
  });

  afterAll(async () => {
    // Everything this file made, except the audit rows (they can't be deleted, by design).
    const db = dbClient.db;
    await db.delete(StudioDesignRequests).where(inArray(StudioDesignRequests.requesterId, made));
    await db.delete(StudioVolunteerGrants).where(inArray(StudioVolunteerGrants.personId, made));
    await db.delete(StudioCampaigns).where(or(...[`Back to School ${tag}`].map((n) => eq(StudioCampaigns.name, n))));
    await db.delete(StudioBlobs).where(inArray(StudioBlobs.uploadedBy, made));
    await db.delete(RoleRequests).where(inArray(RoleRequests.constituentId, made));
    await db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
    await db.delete(schema.Events).where(inArray(schema.Events.id, [eventA, eventB]));
    await db.delete(schema.Volunteers).where(inArray(schema.Volunteers.constituentId, made));
    await db.delete(schema.Chapters).where(inArray(schema.Chapters.id, [chapterA.id, chapterB.id]));
    await db.delete(schema.Constituents).where(inArray(schema.Constituents.id, made)).catch(() => undefined);
  });
  return { who: () => ({ lead, lead2, designer, contributor, staff, member, auditor, vol, notVol, superAdmin, target, chapterA, chapterB, eventA, eventB }) };
}

/**
 * The activity the audit trail and the dashboard are read for: requests raised, assigned, moved, declined,
 * cancelled, reopened and linked; a campaign made and deleted; a volunteer invited and revoked. Each file makes
 * its own, so the audit test does not depend on what other files (or earlier runs) happened to leave.
 */
export async function makeWorkTrail(w: { lead: P; designer: P; staff: P; vol: P; chapterA: { name: string } }) {
  const { lead, designer, staff, vol, chapterA } = w;
  const id = (await post(staff, "/requests", brief()).expect(201)).body.data.id;
  await post(lead, `/requests/${id}/assign`, { assigneeId: designer.id }).expect(200);
  await post(designer, `/requests/${id}/status`, { status: "review" }).expect(200);
  const closing = (await post(staff, "/requests", brief({ title: `Closing ${tag}` })).expect(201)).body.data.id;
  await post(lead, `/requests/${closing}/decline`, { reason: "We can't take video this month; try the partner's team." }).expect(200);
  await post(staff, `/requests/${closing}/reopen`).expect(200);
  await post(staff, `/requests/${closing}/cancel`, { reason: "Event postponed" }).expect(200);
  const linked = (await post(staff, "/requests", brief({ title: `Linked ${tag}` })).expect(201)).body.data.id;
  registerWorkTarget("design", { exists: async () => true });
  await post(designer, `/requests/${linked}/links`, { kind: "design", refId: randomUUID(), title: "Poster" }).expect(200);

  const campaign = (await post(lead, "/campaigns", { name: `Trail ${tag}`, start: "2026-10-01", end: "2026-12-20", goal: "Trail", description: "", color: "#ff7f0b" }).expect(201)).body.data.id;
  await del(lead, `/campaigns/${campaign}`).expect(200);
  const grant = (await post(lead, "/volunteers/invite", { name: "Vol", email: vol.email, chapters: [chapterA.name], expiresAt: inDays(90) }).expect(201)).body.data.id;
  await del(lead, `/volunteers/${grant}`).expect(200);
}
