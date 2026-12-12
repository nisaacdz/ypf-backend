/**
 * Shared setup for the YPF Studio publishing tests (studioPublishing*.ts): the team and their roles, the
 * assets, designs and consent a post needs, the helpers that make and read posts, and the cleanup.
 */
import { beforeAll, afterAll } from "vitest";
import { randomBytes, randomUUID } from "crypto";
import { and, eq, inArray, like } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { assignRole, CoreRoles, type Actor } from "@/modules/core/public";
import { AuditEvents, RoleAssignments } from "@/modules/core/db/schema";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioAssetUsage, StudioAssets, StudioBlobs, StudioConsentPeople, StudioConsents, StudioDesigns, StudioFaceRegions, StudioPostChannels, StudioPosts, StudioSocialAccounts } from "@/modules/studio/db/schema";
import { designVersionHash } from "@/modules/studio/services/creative";
import { announceEdit } from "@/modules/studio/services/creative/hooks";
import { registerPublishing } from "@/modules/studio/services/publishing";
import { makeKit, type TestPerson, IN_2Y, LONG_AGO } from "./studioHelpers";



const kit = makeKit("spub", "Pb");
export const { tag, made, person, api, pub } = kit;
export type P = TestPerson;
export const designIds: string[] = [];
export const assetIds: string[] = [];
export const peopleIds: string[] = [];

export function publishingWorld() {
  let admin: Actor;
  let lead: P, staleLead: P, reviewer: P, designer: P, designer2: P, contributor: P, volunteer: P, safeguarding: P, auditor: P, member: P, board: P;
  let clearAsset: string, kidAsset: string, unclearAsset: string, kidPerson: string;
  const channel = (platform = "instagram") => ({ platform, caption: "Our volunteers did it again.", altText: "Volunteers planting trees together" });

  async function blob() {
    const data = Buffer.from(randomBytes(32));
    const [b] = await dbClient.db.insert(StudioBlobs).values({ sha256: data.toString("hex"), mime: "image/png", bytes: data.length, data }).returning();
    return b.id;
  }
  async function newAsset(over: Partial<typeof StudioAssets.$inferInsert> = {}) {
    const [a] = await dbClient.db.insert(StudioAssets).values({ kind: "photo", title: "Planting day", blobOriginal: await blob(), mime: "image/png", bytes: 32, sha256: randomBytes(16).toString("hex"), facesChecked: true, consentStatus: "clear", uploadedBy: designer.id, ...over }).returning();
    assetIds.push(a.id);
    return a.id;
  }
  /** A design that shows the given photos. */
  async function newDesign(owner: P, photos: string[], title = "Planting day") {
    const variants = [{ format: "ig_post", scene: photos.map((assetId, i) => ({ id: `p${i}`, type: "image", x: 0, y: 0, w: 100, h: 66, assetId })) }];
    const [d] = await dbClient.db.insert(StudioDesigns).values({ title, variants, contentHash: designVersionHash({ title, variants }), ownerId: owner.id }).returning();
    designIds.push(d.id);
    return d;
  }
  async function editDesign(id: string, text: string) {
    const [d] = await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, id));
    const title = `${d.title} ${text}`;
    const hash = designVersionHash({ title, variants: d.variants });
    await dbClient.db.update(StudioDesigns).set({ title, contentHash: hash }).where(eq(StudioDesigns.id, id));
    await announceEdit({ kind: "design", id, hash, previousHash: d.contentHash, by: designer.id, title });
  }
  async function makePost(by: P, designId: string, over: Record<string, unknown> = {}) {
    const res = await api(by).post("/posts", { title: "Tree planting recap", subject: { kind: "design", id: designId }, channels: [channel()], ...over }).expect(201);
    return res.body.data.id as string;
  }
  const getPost = async (who: P, id: string) => (await api(who).get(`/posts/${id}`).expect(200)).body.data.post;
  const submit = (who: P, id: string, proposedAt: string | null = null) => api(who).post(`/posts/${id}/submit`, { proposedAt });
  async function approved(owner: P, designId: string, over: Record<string, unknown> = {}) {
    const id = await makePost(owner, designId, over);
    await submit(owner, id).expect(200);
    await api(reviewer).post(`/posts/${id}/review`, { decision: "approve", note: "" }).expect(200);
    return id;
  }
  const audit = async (action: string, resourceId?: string) =>
    dbClient.db.select().from(AuditEvents).where(and(eq(AuditEvents.module, "studio"), eq(AuditEvents.action, action), resourceId ? eq(AuditEvents.resourceId, resourceId) : undefined));
  const channelsOf = (id: string) => dbClient.db.select().from(StudioPostChannels).where(eq(StudioPostChannels.postId, id));

  beforeAll(async () => {
    registerPublishing();
    // A crashed earlier run may have left its accounts (one per platform) in this private database.
    const old = await dbClient.db.select({ id: schema.Constituents.id }).from(schema.Constituents).where(like(schema.Constituents.email, "spub-%@ypf.test"));
    if (old.length) await dbClient.db.delete(StudioSocialAccounts).where(inArray(StudioSocialAccounts.createdBy, old.map((o) => o.id)));
    const [a] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Pb", lastName: "Admin", email: `spub-admin-${tag}@ypf.test` }).returning();
    made.push(a.id);
    admin = { type: "USER", constituentId: a.id, email: a.email ?? undefined, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
    [lead, reviewer, designer, designer2, contributor, volunteer, safeguarding, auditor, member, board, staleLead] = await Promise.all(
      ["lead", "reviewer", "designer", "designer2", "contributor", "volunteer", "safeguarding", "auditor", "member", "board"].map((l) => person(l)).concat(person("staleLead", { staleMfa: true })),
    );
    await assignRole({ constituentId: lead.id, role: StudioRoles.COMMS_LEAD, reason: "Test" }, admin);
    await assignRole({ constituentId: staleLead.id, role: StudioRoles.COMMS_LEAD, reason: "Test" }, admin);
    await assignRole({ constituentId: reviewer.id, role: StudioRoles.REVIEWER }, admin);
    await assignRole({ constituentId: designer.id, role: StudioRoles.DESIGNER }, admin);
    await assignRole({ constituentId: designer2.id, role: StudioRoles.DESIGNER }, admin);
    await assignRole({ constituentId: contributor.id, role: StudioRoles.CONTRIBUTOR }, admin);
    await assignRole({ constituentId: volunteer.id, role: StudioRoles.VOLUNTEER, scope: { type: "chapter", id: randomUUID() }, validUntil: new Date(Date.now() + 30 * 86_400_000) }, admin);
    await assignRole({ constituentId: safeguarding.id, role: StudioRoles.SAFEGUARDING, reason: "Test" }, admin);
    await assignRole({ constituentId: auditor.id, role: StudioRoles.AUDITOR }, admin);
    await assignRole({ constituentId: board.id, role: CoreRoles.BOARD_MEMBER, reason: "Test" }, admin);

    clearAsset = await newAsset({ kind: "graphic", title: "Logo band" });
    unclearAsset = await newAsset({ facesChecked: false, consentStatus: "needs_consent", title: "Unchecked crowd" });
    kidAsset = await newAsset({ title: "School visit" });
    const [p] = await dbClient.db.insert(StudioConsentPeople).values({ displayName: "Participant", isMinor: true, guardianName: "A. Parent", createdBy: lead.id }).returning();
    kidPerson = p.id;
    peopleIds.push(p.id);
    await dbClient.db.insert(StudioConsents).values({ personId: p.id, scopes: ["social", "internal"], validFrom: LONG_AGO, validTo: IN_2Y, method: "signed_form", evidenceNote: "form on file", recordedBy: lead.id });
    await dbClient.db
      .insert(StudioFaceRegions)
      .values({ assetId: kidAsset, box: { x: 30, y: 20, w: 20, h: 25 }, possibleMinor: true, decision: "consented", consentPersonId: p.id, decidedBy: lead.id, decidedAt: new Date(), source: "person" });
  });

  afterAll(async () => {
    const db = dbClient.db;
    await db.delete(StudioPosts).where(inArray(StudioPosts.authorId, made));
    await db.delete(StudioSocialAccounts).where(inArray(StudioSocialAccounts.createdBy, made));
    await db.delete(StudioDesigns).where(inArray(StudioDesigns.id, designIds));
    const mine = await db.select().from(StudioAssets).where(inArray(StudioAssets.id, assetIds));
    await db.delete(StudioAssetUsage).where(inArray(StudioAssetUsage.assetId, assetIds));
    await db.delete(StudioAssets).where(inArray(StudioAssets.id, assetIds));
    await db.delete(StudioConsentPeople).where(inArray(StudioConsentPeople.id, peopleIds));
    const blobs = mine.map((m) => m.blobOriginal);
    if (blobs.length) await db.delete(StudioBlobs).where(inArray(StudioBlobs.id, blobs));
    await db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
  });
  return { channel, blob, newAsset, newDesign, editDesign, makePost, getPost, submit, approved, audit, channelsOf, who: () => ({ admin, lead, staleLead, reviewer, designer, designer2, contributor, volunteer, safeguarding, auditor, member, board, clearAsset, kidAsset, unclearAsset, kidPerson }) };
}

/**
 * The social accounts a post needs to be scheduled or published: Instagram and LinkedIn connected (by hand, with a
 * fresh step-up), WhatsApp connected by nature. The accounts test makes them itself; the files that only need them
 * call this.
 */
export async function ensureAccounts(lead: P) {
  const as = api(lead);
  const mine = [
    { platform: "instagram", name: "YPF Africa", handle: "@ypfafrica" },
    { platform: "linkedin", name: "YPF Africa", handle: "ypf-africa" },
    { platform: "whatsapp", name: "YPF broadcast", handle: "+233 20 000 0000" },
  ];
  for (const a of mine) await as.post("/accounts", a).expect(201);
  const list = (await as.get("/accounts").expect(200)).body.data.rows as { id: string; platform: string }[];
  for (const platform of ["instagram", "linkedin"]) await as.post(`/accounts/${list.find((a) => a.platform === platform)!.id}/connect`).expect(200);
}
