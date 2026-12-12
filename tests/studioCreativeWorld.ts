/**
 * Shared setup for the YPF Studio creative tests (studioCreative*.ts): the team and their roles, the scripted AI
 * provider and the listeners other areas register, the helpers that build designs, and the cleanup.
 */
import { beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, asc, eq, gt, inArray } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { assignRole, setAiProvider, type Actor } from "@/modules/core/public";
import { AuditEvents, RoleAssignments } from "@/modules/core/db/schema";
import { FakeProvider } from "@/modules/core/ai/providers/fake";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioAiUsage, StudioBlobs, StudioBrandKits, StudioBrandProposals, StudioCreativeMedia, StudioDesigns, StudioFonts, StudioTemplates, StudioVideoProjects, StudioVideoTemplates } from "@/modules/studio/db/schema";
import { registerAssetFacts, registerAssetScope, registerEditListener, registerLiveUseGuard } from "@/modules/studio/services/creative";
import type { EditEvent } from "@/modules/studio/services/creative";
import { makeKit, type TestPerson } from "./studioHelpers";

export const PIN = "482913";
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
export const FONT = Buffer.concat([Buffer.from("wOF2"), Buffer.from([0, 1, 0, 0]), Buffer.alloc(64, 7)]);
export const upload = (p: P, path: string, file: Buffer, filename: string, fields: Record<string, string> = {}) => {
  let r = request(server).post(`/api/v1/studio${path}`).set("Cookie", p.cookie);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  return r.attach("file", file, filename);
};
/** Enters the approval PIN: it covers exactly one action. */
export const pin = (p: P) => request(server).post("/api/v1/core/pin/verify").set("Cookie", p.cookie).send({ pin: PIN }).expect(200);

export const logo = { id: "logo", type: "logo", x: 80, y: 85, w: 12, h: 12, locked: true };
export const band = { id: "band", type: "rect", x: 0, y: 66, w: 100, h: 34, fill: "#4c1f78", locked: true };
export const title = (text: string, over: object = {}) => ({ id: "title", type: "text", slot: "title", x: 7, y: 70, w: 80, h: 14, text, font: "display", size: 6, color: "#ffffff", ...over });
export const photo = (assetId: string | null) => ({ id: "photo", type: "image", slot: "photo", x: 0, y: 0, w: 100, h: 66, assetId, fit: "cover" });
export const variantOf = (scene: object[], format = "ig_post") => [{ format, scene }];

const kitOfPeople = makeKit("scr", "Cr");
export const { tag, made, person, api } = kitOfPeople;
export type P = TestPerson;

export function creativeWorld() {
  let admin: Actor;
  let lead: P, lead2: P, designer: P, designer2: P, contributor: P, volunteer: P, reviewer: P, member: P;
  let startVersion: number;
  const live = new Set<string>();
  const edits: EditEvent[] = [];
  const asset = { id: randomUUID(), kid: randomUUID(), outside: randomUUID() };
  const fake = new FakeProvider();

  beforeAll(async () => {
    const [a] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Cr", lastName: "Admin", email: `scr-admin-${tag}@ypf.test` }).returning();
    made.push(a.id);
    admin = { type: "USER", constituentId: a.id, email: a.email ?? undefined, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
    [lead, lead2, designer, designer2, contributor, volunteer, reviewer, member] = await Promise.all(["lead", "lead2", "designer", "designer2", "contributor", "volunteer", "reviewer", "member"].map((l) => person(l)));
    await assignRole({ constituentId: lead.id, role: StudioRoles.COMMS_LEAD, reason: "Test" }, admin);
    await assignRole({ constituentId: lead2.id, role: StudioRoles.COMMS_LEAD, reason: "Test" }, admin);
    await assignRole({ constituentId: lead2.id, role: StudioRoles.DESIGNER }, admin);
    await assignRole({ constituentId: designer.id, role: StudioRoles.DESIGNER }, admin);
    await assignRole({ constituentId: designer2.id, role: StudioRoles.DESIGNER }, admin);
    await assignRole({ constituentId: contributor.id, role: StudioRoles.CONTRIBUTOR }, admin);
    await assignRole({ constituentId: volunteer.id, role: StudioRoles.VOLUNTEER, scope: { type: "chapter", id: randomUUID() } }, admin);
    await assignRole({ constituentId: reviewer.id, role: StudioRoles.REVIEWER }, admin);
    await request(server).post("/api/v1/core/pin").set("Cookie", lead.cookie).send({ pin: PIN }).expect(201);
    await request(server).post("/api/v1/core/pin").set("Cookie", lead2.cookie).send({ pin: PIN }).expect(201);

    startVersion = (await dbClient.db.select().from(StudioBrandKits).where(eq(StudioBrandKits.active, true)))[0].version;
    setAiProvider(fake);
    registerLiveUseGuard(async (_k, id) => live.has(id));
    registerEditListener("test", async (e) => void edits.push(e));
    registerAssetScope(async (_v, ids) => ids.every((i) => i === asset.id));
    registerAssetFacts(async (ids) =>
      ids.map((id) => ({
        id,
        title: id === asset.kid ? "School photo" : "Summit photo",
        kind: "photo" as const,
        consentStatus: id === asset.outside ? "needs_consent" : "clear",
        possibleMinor: id === asset.kid,
        event: id === asset.id ? { name: "Leadership Summit", place: "Accra", programme: "Leadership" } : null,
      })),
    );
  });

  afterAll(async () => {
    setAiProvider(null);
    const db = dbClient.db;
    await db.delete(StudioDesigns).where(inArray(StudioDesigns.ownerId, made));
    await db.delete(StudioVideoProjects).where(inArray(StudioVideoProjects.ownerId, made));
    await db.delete(StudioVideoTemplates).where(inArray(StudioVideoTemplates.createdBy, made));
    await db.delete(StudioTemplates).where(inArray(StudioTemplates.createdBy, made));
    await db.delete(StudioBrandProposals).where(inArray(StudioBrandProposals.proposedBy, made));
    const fonts = await db.select().from(StudioFonts).where(inArray(StudioFonts.createdBy, made));
    const media = await db.select().from(StudioCreativeMedia).where(inArray(StudioCreativeMedia.uploadedBy, made));
    await db.delete(StudioFonts).where(inArray(StudioFonts.createdBy, made));
    await db.delete(StudioCreativeMedia).where(inArray(StudioCreativeMedia.uploadedBy, made));
    const blobs = [...fonts.map((f) => f.blobId), ...media.map((m) => m.blobId)];
    if (blobs.length) await db.delete(StudioBlobs).where(inArray(StudioBlobs.id, blobs));
    // Back to the brand kit this run started with.
    await db.delete(StudioBrandKits).where(and(gt(StudioBrandKits.version, startVersion), inArray(StudioBrandKits.createdBy, made)));
    await db.update(StudioBrandKits).set({ active: true }).where(eq(StudioBrandKits.version, startVersion));
    await db.delete(StudioAiUsage).where(inArray(StudioAiUsage.userId, made));
    await db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
  });

  const audit = async (action: string) => dbClient.db.select().from(AuditEvents).where(and(eq(AuditEvents.module, "studio"), eq(AuditEvents.action, action))).orderBy(asc(AuditEvents.seq));
  const lastRequest = () => fake.requests[fake.requests.length - 1];
  const newDesign = async (p: P, scene: object[], extra: object = {}) =>
    (await api(p).post("/designs", { templateId: "blank", title: "A design", variants: variantOf(scene), ...extra }).expect(201)).body.data;
  return { live, edits, asset, fake, audit, lastRequest, newDesign, who: () => ({ admin, lead, lead2, designer, designer2, contributor, volunteer, reviewer, member, startVersion }) };
}
