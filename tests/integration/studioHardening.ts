/**
 * YPF Studio hardening: animated GIFs are re-encoded, fonts and embedded media open only through work the person can
 * see, the public drop link doesn't reveal what the library holds, opening consent evidence is audited, a partner's
 * answer is final for its round, tokens stay out of access logs, oversight roles can't raise requests, and the
 * chapters list.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "crypto";
import { and, eq, inArray } from "drizzle-orm";
import sharp from "sharp";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { Chapters } from "@/db/schema/core";
import { assignRole, CoreRoles, type Actor } from "@/modules/core/public";
import { AuditEvents, RoleAssignments } from "@/modules/core/db/schema";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioAssets, StudioBlobs, StudioCreativeMedia, StudioDesigns, StudioDropLinks, StudioDropUploads, StudioFonts, StudioPartnerApprovals } from "@/modules/studio/db/schema";
import { redactLogUrl } from "@/shared/utils/redactLogUrl";
import { makeKit, animatedGif, withGifComment, woff2, photo, png, IN_2Y, inDays } from "../studioHelpers";
import { publishingWorld } from "../studioPublishingWorld";

const kit = makeKit("shard", "Hd");
const { tag, made, person, api, pub } = kit;
type P = Awaited<ReturnType<typeof person>>;

const audit = (action: string, resourceId?: string) => dbClient.db.select().from(AuditEvents).where(and(eq(AuditEvents.module, "studio"), eq(AuditEvents.action, action), resourceId ? eq(AuditEvents.resourceId, resourceId) : undefined));
const logo = { id: "logo", type: "logo", x: 80, y: 85, w: 12, h: 12, locked: true };
const design = (p: P, scene: object[]) => api(p).post("/designs", { templateId: "blank", title: `Hardening ${tag}`, variants: [{ format: "ig_post", scene: [logo, ...scene] }] });

describe("YPF Studio hardening", () => {
  const pw = publishingWorld();
  let admin: Actor;
  let lead: P, designer: P, volunteer: P, board: P, staff: P, boardAndStaff: P;
  const assetIds: string[] = [];
  const links: string[] = [];
  const chapter = { id: randomUUID(), name: `Hardening Chapter ${tag}` };
  const archived = { id: randomUUID(), name: `Archived Chapter ${tag}`, archivedAt: new Date() };

  beforeAll(async () => {
    const [a] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Hd", lastName: "Admin", email: `shard-admin-${tag}@ypf.test` }).returning();
    made.push(a.id);
    admin = { type: "USER", constituentId: a.id, email: a.email ?? undefined, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
    [lead, designer, volunteer, board, staff, boardAndStaff] = await Promise.all(["lead", "designer", "volunteer", "board", "staff", "both"].map((l) => person(l)));
    await assignRole({ constituentId: lead.id, role: StudioRoles.COMMS_LEAD, reason: "Test" }, admin);
    await assignRole({ constituentId: designer.id, role: StudioRoles.DESIGNER }, admin);
    await assignRole({ constituentId: volunteer.id, role: StudioRoles.VOLUNTEER, scope: { type: "chapter", id: chapter.id }, validUntil: new Date(Date.now() + 30 * 86_400_000) }, admin);
    await assignRole({ constituentId: board.id, role: CoreRoles.BOARD_MEMBER, reason: "Test" }, admin);
    await assignRole({ constituentId: staff.id, role: StudioRoles.CONTRIBUTOR }, admin);
    await assignRole({ constituentId: boardAndStaff.id, role: CoreRoles.BOARD_MEMBER, reason: "Test" }, admin);
    await assignRole({ constituentId: boardAndStaff.id, role: StudioRoles.CONTRIBUTOR }, admin);
    await dbClient.db.insert(Chapters).values([{ id: chapter.id, name: chapter.name, country: "GH" }, { ...archived, country: "GH" }]);
  });

  afterAll(async () => {
    const db = dbClient.db;
    await db.delete(StudioDesigns).where(inArray(StudioDesigns.ownerId, made));
    const fonts = await db.select().from(StudioFonts).where(inArray(StudioFonts.createdBy, made));
    const media = await db.select().from(StudioCreativeMedia).where(inArray(StudioCreativeMedia.uploadedBy, made));
    await db.delete(StudioFonts).where(inArray(StudioFonts.createdBy, made));
    await db.delete(StudioCreativeMedia).where(inArray(StudioCreativeMedia.uploadedBy, made));
    const batches = links.length ? await db.select({ id: StudioDropUploads.id }).from(StudioDropUploads).where(inArray(StudioDropUploads.linkId, links)) : [];
    const mine = await db.select().from(StudioAssets).where(inArray(StudioAssets.id, assetIds));
    const dropped = batches.length ? await db.select().from(StudioAssets).where(inArray(StudioAssets.dropUploadId, batches.map((b) => b.id))) : [];
    const all = [...mine, ...dropped];
    if (all.length) await db.delete(StudioAssets).where(inArray(StudioAssets.id, all.map((x) => x.id)));
    if (links.length) await db.delete(StudioDropLinks).where(inArray(StudioDropLinks.id, links));
    const blobs = [...fonts.map((f) => f.blobId), ...media.map((m) => m.blobId), ...all.flatMap((x) => [x.blobOriginal, x.blobPoster])].filter((b): b is string => !!b);
    if (blobs.length) await db.delete(StudioBlobs).where(inArray(StudioBlobs.id, blobs));
    await db.delete(Chapters).where(inArray(Chapters.id, [chapter.id, archived.id]));
    await db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
  });

  it("re-encodes animated GIFs: frames and timing stay, comments and metadata go", async () => {
    const secret = `SECRET-NOTE-${tag}`;
    const res = await api(designer).up("/library/assets", withGifComment(await animatedGif(3), secret), { title: "Dance", eventId: null }, "dance.gif").expect(201);
    const asset = res.body.data.asset;
    assetIds.push(asset.id);
    const [row] = await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.id, asset.id));
    const [blob] = await dbClient.db.select().from(StudioBlobs).where(eq(StudioBlobs.id, row.blobOriginal));
    expect(blob.mime).toBe("image/gif");
    expect(blob.data.includes(Buffer.from(secret))).toBe(false);
    const meta = await sharp(blob.data, { animated: true }).metadata();
    expect(meta).toMatchObject({ pages: 3, pageHeight: 16, width: 24, delay: [100, 100, 100], loop: 0 });
    expect(row).toMatchObject({ width: 24, height: 16 });
    // Not a real GIF: refused with a message, not stored.
    const bad = await api(designer).up("/library/assets", Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(40, 1)]), { title: "Broken", eventId: null }, "x.gif");
    expect([400]).toContain(bad.status);
  });

  describe("fonts and embedded media", () => {
    let fontId: string, fontName: string, mediaId: string, volMediaId: string;

    it("a font opens for the team; a volunteer needs a design they can see that uses it", async () => {
      fontName = `Hd Font ${tag}`;
      fontId = (await api(lead).form("/fonts", woff2(), "f.woff2", { name: fontName }).expect(201)).body.data.id;
      for (const p of [lead, designer]) await api(p).get(`/fonts/${fontId}/file`).expect(200);
      await api(volunteer).get(`/fonts/${fontId}/file`).expect(404);
      // Someone else's design with the font: still not visible to the volunteer.
      await design(designer, [{ id: "t", type: "text", x: 5, y: 5, w: 50, h: 10, text: "Hi", fontFamily: fontName, color: "#ffffff" }]).expect(201);
      await api(volunteer).get(`/fonts/${fontId}/file`).expect(404);
      // Their own design with it: allowed.
      await design(volunteer, [{ id: "t", type: "text", x: 5, y: 5, w: 50, h: 10, text: "Mine", fontFamily: fontName, color: "#ffffff" }]).expect(201);
      await api(volunteer).get(`/fonts/${fontId}/file`).expect(200);
    });

    it("a picture opens for its uploader or through a design or template they can see", async () => {
      mediaId = (await api(lead).form("/creative-media", await png(), "a.png").expect(201)).body.data.id;
      await api(lead).get(`/creative-media/${mediaId}`).expect(200);
      await api(designer).get(`/creative-media/${mediaId}`).expect(404); // not embedded anywhere yet
      await design(lead, [{ id: "i", type: "image", x: 0, y: 0, w: 100, h: 60, src: `studio-media:${mediaId}`, fit: "cover" }]).expect(201);
      await api(designer).get(`/creative-media/${mediaId}`).expect(200);
      await api(volunteer).get(`/creative-media/${mediaId}`).expect(404);
      volMediaId = (await api(volunteer).form("/creative-media", await png(), "b.png").expect(201)).body.data.id;
      await api(volunteer).get(`/creative-media/${volMediaId}`).expect(200);
      await api(designer).get(`/creative-media/${volMediaId}`).expect(404);
      await api(designer).get(`/creative-media/${randomUUID()}`).expect(404);
    });
  });

  it("the public drop link answers the same for a file the library already holds", async () => {
    const link = (await api(designer).post("/library/drop-links", { eventId: null, label: "Hardening", days: 7 }).expect(201)).body.data.link;
    const [row] = await dbClient.db.select().from(StudioDropLinks).where(eq(StudioDropLinks.createdBy, designer.id));
    links.push(row.id);
    const meta = { name: "Kojo Camera", phone: "", title: "Shot", consent: "none", minors: false, note: "", batchId: null, width: 0, height: 0 };
    const known = await photo();
    const inLibrary = await api(designer).up("/library/assets", known, { title: "Already here", eventId: null }).expect(201);
    assetIds.push(inLibrary.body.data.asset.id);
    const fresh = await pub.up(`/drop/${link.token}`, await photo(), meta).expect(201);
    const same = await pub.up(`/drop/${link.token}`, known, meta).expect(201);
    expect(Object.keys(same.body.data).sort()).toEqual(Object.keys(fresh.body.data).sort());
    expect(same.body.data.received).toBe(fresh.body.data.received);
    expect(JSON.stringify(same.body)).not.toContain(inLibrary.body.data.asset.id);
    const [mine] = await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.id, inLibrary.body.data.asset.id));
    const copies = await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.sha256, mine.sha256));
    expect(copies).toHaveLength(1);
    expect((await audit("drop.duplicate_skipped", inLibrary.body.data.asset.id)).length).toBe(1);
  });

  it("audits every opening of consent evidence, children's included, without content", async () => {
    const ev = async () => (await api(designer).up("/library/evidence", await photo(), {}).expect(201)).body.data.id as string;
    const adult = (await api(designer).post("/library/people", { name: `Adult ${tag}`, scopes: ["social"], method: "signed_form", evidenceId: await ev(), validTo: IN_2Y }).expect(201)).body.data.id;
    const kid = (await api(designer).post("/library/people", { name: `Child ${tag}`, isMinor: true, guardian: "Parent Name", scopes: ["social"], method: "signed_form", evidenceId: await ev(), validTo: IN_2Y }).expect(201)).body.data.id;
    const urlOf = async (who: P, id: string) => (await api(who).get("/library/people").expect(200)).body.data.rows.find((r: { id: string }) => r.id === id)?.consents?.[0]?.evidenceUrl as string | undefined;
    const adultUrl = (await urlOf(designer, adult))!;
    const kidUrl = (await urlOf(lead, kid))!;
    const consentId = (u: string) => u.split("/")[3];
    await api(designer).get(adultUrl).expect(200);
    await api(designer).get(kidUrl).expect(403);
    expect(await audit("consent.evidence_viewed", consentId(kidUrl))).toHaveLength(0); // refused: nothing was opened
    await api(lead).get(kidUrl).expect(200);
    const rows = await audit("consent.evidence_viewed", consentId(kidUrl));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: lead.id });
    expect(JSON.stringify(rows[0].metadata)).toBe(JSON.stringify({ minor: true }));
    expect(await audit("consent.evidence_viewed", consentId(adultUrl))).toHaveLength(1);
  });

  describe("partner approval is final for its round", () => {
    it("a second answer is refused with 409; a new review round asks again", async () => {
      const w = pw.who();
      const d = await pw.newDesign(w.designer, [w.clearAsset]);
      const id = await pw.makePost(w.designer, d.id);
      const token = (await api(w.designer).post(`/posts/${id}/partner-approvals`, { partner: "Partner Org", email: "p@partner.test" }).expect(201)).body.data.token as string;
      await pub.post(`/partner/${token}/decision`, { decision: "approved", note: "", name: "Efua Owusu" }).expect(200);
      const again = await pub.post(`/partner/${token}/decision`, { decision: "changes", note: "Actually, change it", name: "Efua Owusu" }).expect(409);
      expect(again.body.code).toBe("ALREADY_DECIDED");
      const [a] = await dbClient.db.select().from(StudioPartnerApprovals).where(eq(StudioPartnerApprovals.postId, id));
      expect(a.status).toBe("approved");
      // Edited words: back to pending, so they can answer again.
      await api(w.designer).patch(`/posts/${id}`, { title: "Tree planting recap, edited" }).expect(200);
      await pub.post(`/partner/${token}/decision`, { decision: "changes", note: "Please add our logo", name: "Efua Owusu" }).expect(200);
    });
  });

  it("keeps link tokens out of access logs and leaves other URLs alone", () => {
    expect(redactLogUrl("/api/v1/studio-public/drop/dl-secret123?x=1")).toBe("/api/v1/studio-public/drop/[redacted]?x=1");
    expect(redactLogUrl("/api/v1/studio-public/sign/sg-secret123")).toBe("/api/v1/studio-public/sign/[redacted]");
    expect(redactLogUrl("/api/v1/studio-public/partner/pa-secret123/assets/abc/file")).toBe("/api/v1/studio-public/partner/[redacted]/assets/abc/file");
    expect(redactLogUrl("/api/v1/studio/requests/abc")).toBe("/api/v1/studio/requests/abc");
    expect(redactLogUrl(undefined)).toBeUndefined();
  });

  it("board and oversight roles can't raise requests unless they also hold a staff role", async () => {
    const body = { type: "post", title: `Oversight ${tag}`, brief: "Please make a thank-you post for partners.", channels: ["instagram"], deadline: inDays(14), eventId: null };
    const refused = await api(board).post("/requests", body).expect(403);
    expect(refused.body.code).toBe("OVERSIGHT_READ_ONLY");
    await api(staff).post("/requests", body).expect(201);
    await api(boardAndStaff).post("/requests", body).expect(201);
  });

  it("lists the active chapters for any staff, and no one else", async () => {
    const rows = (await api(staff).get("/chapters").expect(200)).body.data as { id: string; name: string }[];
    expect(rows.find((r) => r.id === chapter.id)).toEqual({ id: chapter.id, name: chapter.name });
    expect(rows.find((r) => r.id === archived.id)).toBeUndefined();
    expect(Object.keys(rows[0]).sort()).toEqual(["id", "name"]);
    await api(volunteer).get("/chapters").expect(200);
    const nobody = await person("nobody");
    await api(nobody).get("/chapters").expect(403);
  });
});
