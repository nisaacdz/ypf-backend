/**
 * Shared setup for the YPF Studio library tests (studioLibrary*.ts): the people, chapters and events they use,
 * the roles those people hold, the helpers that upload media, and the cleanup of everything the file made.
 */
import { beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { Events } from "@/db/schema/activities";
import { Chapters } from "@/db/schema/core";
import { assignRole, type Actor } from "@/modules/core/public";
import { AuditEvents, RoleAssignments } from "@/modules/core/db/schema";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioAssets, StudioAttachments, StudioBlobs, StudioCollections, StudioConsentPeople, StudioConsents, StudioDropLinks, StudioSignSheets } from "@/modules/studio/db/schema";
import { makeKit, type TestPerson, photo } from "./studioHelpers";



const kit = makeKit("slib", "Lib");
export const { tag, made, person, api, pub } = kit;
export type P = TestPerson;
export const chapters: string[] = [];
export const events: string[] = [];
export const sheets: string[] = [];
export const links: string[] = [];

export function libraryWorld() {
  let admin: Actor;
  let lead: P, safeguarding: P, designer: P, contributor: P, volunteerA: P, auditor: P, member: P, staleLead: P;
  const chapterA = { id: randomUUID(), name: `Cape Coast ${tag}` };
  const chapterB = { id: randomUUID(), name: `Tamale ${tag}` };
  const eventA = { id: randomUUID() };
  const eventB = { id: randomUUID() };
  const assetIds: string[] = [];
  const evidenceIds: string[] = [];

  beforeAll(async () => {
    const [a] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Lib", lastName: "Admin", email: `slib-admin-${tag}@ypf.test` }).returning();
    made.push(a.id);
    admin = { type: "USER", constituentId: a.id, email: a.email ?? undefined, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
    [lead, safeguarding, designer, contributor, volunteerA, auditor, member, staleLead] = await Promise.all(["lead", "safeguarding", "designer", "contributor", "volunteerA", "auditor", "member"].map((l) => person(l)).concat(person("staleLead", { staleMfa: true })));

    await dbClient.db.insert(Chapters).values([
      { id: chapterA.id, name: chapterA.name, country: "GH" },
      { id: chapterB.id, name: chapterB.name, country: "GH" },
    ]);
    chapters.push(chapterA.id, chapterB.id);
    await dbClient.db.insert(Events).values([
      { id: eventA.id, name: `Cape Coast clean-up ${tag}`, type: "WORKSHOP", scheduledStart: new Date(Date.now() - 86_400_000), scheduledEnd: new Date(Date.now() - 80_000_000), location: "Cape Coast", chapterId: chapterA.id },
      { id: eventB.id, name: `Tamale reading day ${tag}`, type: "WORKSHOP", scheduledStart: new Date(Date.now() - 86_400_000), scheduledEnd: new Date(Date.now() - 80_000_000), location: "Tamale", chapterId: chapterB.id },
    ]);
    events.push(eventA.id, eventB.id);

    await assignRole({ constituentId: lead.id, role: StudioRoles.COMMS_LEAD, reason: "Test" }, admin);
    await assignRole({ constituentId: staleLead.id, role: StudioRoles.COMMS_LEAD, reason: "Test" }, admin);
    await assignRole({ constituentId: safeguarding.id, role: StudioRoles.SAFEGUARDING, reason: "Test" }, admin);
    await assignRole({ constituentId: designer.id, role: StudioRoles.DESIGNER }, admin);
    await assignRole({ constituentId: contributor.id, role: StudioRoles.CONTRIBUTOR }, admin);
    await assignRole({ constituentId: volunteerA.id, role: StudioRoles.VOLUNTEER, scope: { type: "chapter", id: chapterA.id }, validUntil: new Date(Date.now() + 30 * 86_400_000) }, admin);
    await assignRole({ constituentId: auditor.id, role: StudioRoles.AUDITOR }, admin);
  });

  afterAll(async () => {
    const db = dbClient.db;
    const mine = await db.select().from(StudioAssets).where(or(inArray(StudioAssets.uploadedBy, made), inArray(StudioAssets.umsEventId, events), inArray(StudioAssets.id, assetIds)));
    const people = await db.select({ id: StudioConsentPeople.id }).from(StudioConsentPeople).where(inArray(StudioConsentPeople.createdBy, made));
    const sheetPeople = sheets.length ? await db.select({ id: StudioConsents.personId }).from(StudioConsents).where(inArray(StudioConsents.signSheetId, sheets)) : [];
    const consents = await db.select().from(StudioConsents).where(inArray(StudioConsents.personId, [...people, ...sheetPeople].map((p) => p.id)));
    await db.delete(StudioAssets).where(inArray(StudioAssets.id, mine.map((m) => m.id)));
    await db.delete(StudioConsentPeople).where(inArray(StudioConsentPeople.id, [...people, ...sheetPeople].map((p) => p.id)));
    const attachments = await db.select().from(StudioAttachments).where(inArray(StudioAttachments.uploadedBy, made));
    await db.delete(StudioAttachments).where(inArray(StudioAttachments.uploadedBy, made));
    await db.delete(StudioDropLinks).where(inArray(StudioDropLinks.id, links));
    await db.delete(StudioSignSheets).where(inArray(StudioSignSheets.id, sheets));
    await db.delete(StudioCollections).where(inArray(StudioCollections.ownerId, made));
    const blobIds = [...mine.flatMap((m) => [m.blobOriginal, m.blobPoster]), ...consents.map((c) => c.evidenceBlobId), ...attachments.map((x) => x.blobId), ...evidenceIds].filter((b): b is string => !!b);
    const uploaded = await db.select({ id: StudioBlobs.id }).from(StudioBlobs).where(inArray(StudioBlobs.uploadedBy, made));
    const ids = [...new Set([...blobIds, ...uploaded.map((u) => u.id)])];
    if (ids.length) await db.delete(StudioBlobs).where(inArray(StudioBlobs.id, ids));
    await db.delete(Events).where(inArray(Events.id, events));
    await db.delete(Chapters).where(inArray(Chapters.id, chapters));
    await db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
  });

  const audit = async (action: string, resourceId?: string) =>
    dbClient.db.select().from(AuditEvents).where(and(eq(AuditEvents.module, "studio"), eq(AuditEvents.action, action), resourceId ? eq(AuditEvents.resourceId, resourceId) : undefined));

  const consentMeta = (over: object = {}) => ({ method: "none", evidenceId: null, witness: null, names: "", minors: false, guardian: null, scopes: [], ...over });
  const upload = async (who: P, over: Record<string, unknown> = {}, file?: Buffer) => {
    const res = await api(who).up("/library/assets", file ?? (await photo()), { title: "Clean-up day", eventId: eventA.id, ...over });
    if (res.body?.data?.asset?.id) assetIds.push(res.body.data.asset.id);
    return res;
  };
  const evidence = async (who: P) => {
    const res = await api(who).up("/library/evidence", await photo(), {}).expect(201);
    evidenceIds.push(res.body.data.id);
    return res.body.data.id as string;
  };
  return { chapterA, chapterB, eventA, eventB, assetIds, evidenceIds, audit, consentMeta, upload, evidence, who: () => ({ admin, lead, safeguarding, designer, contributor, volunteerA, auditor, member, staleLead }) };
}
