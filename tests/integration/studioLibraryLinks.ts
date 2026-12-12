/**
 * YPF Studio public links: event upload links and consent sign sheets (no account), reference files, the
 * consent task source, the home-page figures and the facts the creative area asks for.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, isNull } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import { StudioAssets, StudioBlobs, StudioConsents, StudioDropLinks, StudioSignSheets } from "@/modules/studio/db/schema";
import { consentStatusForAssets } from "@/modules/studio/services/consent";
import { collectTasks } from "@/modules/studio/services/sources";
import { assetFactsFor, assetsReachable } from "@/modules/studio/services/library/creativeHooks";
import { type P, api, libraryWorld, links, pub, sheets, tag } from "../studioLibraryWorld";
import { photo, signature } from "../studioHelpers";

describe("YPF Studio library: upload links, sign sheets and the hooks", () => {
  const w = libraryWorld();
  const { chapterA, chapterB, eventA, assetIds, audit } = w;
  let lead: P, safeguarding: P, designer: P, contributor: P, volunteerA: P, member: P;
  beforeAll(() => {
    ({ lead, safeguarding, designer, contributor, volunteerA, member } = w.who());
  });

  // ─── Upload links (public) ────────────────────────────────────────────────

  describe("event upload links", () => {
    let token: string;
    it("staff create a link for an event; volunteers can't", async () => {
      await api(volunteerA).post("/library/drop-links", { eventId: eventA.id, label: "x", days: 7 }).expect(403);
      await api(contributor).post("/library/drop-links", { eventId: randomUUID(), days: 7 }).then((r) => expect(r.status).toBe(404));
      const res = await api(contributor).post("/library/drop-links", { eventId: eventA.id, label: "Clean-up photos", days: 7 }).expect(201);
      token = res.body.data.link.token;
      expect(token).toMatch(/^dl-/);
      expect(res.body.data.link).toMatchObject({ label: "Clean-up photos", eventId: eventA.id, uploads: 0, uploaders: [], revokedAt: null });
      const row = (await dbClient.db.select().from(StudioDropLinks).where(eq(StudioDropLinks.createdBy, contributor.id)))[0];
      links.push(row.id);
      expect(row.tokenHash).not.toBe(token);
      expect(row.tokenEncrypted).not.toContain(token);
      const list = await api(contributor).get("/library/drop-links").expect(200);
      expect(list.body.data.rows.find((l: { token: string }) => l.token === token)).toBeTruthy();
    });

    it("shows the public page only what it needs, and treats a wrong token like an expired one", async () => {
      const info = await pub.get(`/drop/${token}`).expect(200);
      expect(Object.keys(info.body.data).sort()).toEqual(["event", "expiresAt", "label"]);
      expect(info.body.data.event).toMatchObject({ name: `Cape Coast clean-up ${tag}`, place: "Cape Coast" });
      const dead = await pub.get(`/drop/dl-not-a-real-token-xxxxxxxx`).expect(410);
      expect(dead.body.message).toMatch(/expired or been switched off/);
    });

    it("takes photos with no account: flagged unreviewed, no consent recorded, filed under the event's chapter, credited to the photographer", async () => {
      const meta = { name: "Nii Photographer", phone: "0551234567", title: "Group shot", consent: "signed_forms", minors: true, note: "Forms are in my bag", batchId: null, width: 0, height: 0 };
      const first = await pub.up(`/drop/${token}`, await photo(), meta).expect(201);
      const batchId = first.body.data.batchId as string;
      expect(first.body.data.received).toBe(1);
      const bytes = await photo();
      await pub.up(`/drop/${token}`, bytes, { ...meta, title: "Second", batchId }).expect(201);
      const again = await pub.up(`/drop/${token}`, bytes, { ...meta, title: "Second again", batchId }).expect(201);
      expect(again.body.data.received).toBe(1); // the same answer as for a new file (no hash oracle)

      const rows = await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.dropUploadId, batchId));
      expect(rows).toHaveLength(2);
      assetIds.push(...rows.map((r) => r.id));
      expect(rows[0]).toMatchObject({ unreviewed: true, consentStatus: "needs_consent", facesChecked: false, groupConsentPersonId: null, chapterId: chapterA.id, umsEventId: eventA.id, credit: "Nii Photographer", uploadedBy: null });
      const asStaff = (await api(designer).get(`/library/assets/${rows[0].id}`).expect(200)).body.data.asset;
      expect(asStaff.droppedBy).toBe("Nii Photographer · 0551234567");
      expect(asStaff.tags.map((t: { tag: string }) => t.tag)).toEqual(["children", "upload link"]);
      // The photographer's phone number isn't for volunteers.
      expect((await api(volunteerA).get(`/library/assets/${rows[0].id}`).expect(200)).body.data.asset.droppedBy).toBe("Nii Photographer");

      const list = (await api(contributor).get("/library/drop-links").expect(200)).body.data.rows.find((l: { token: string }) => l.token === token);
      expect(list).toMatchObject({ uploads: 2, uploaders: ["Nii Photographer"] });
      // Their claim about consent is a note for staff, not consent.
      expect(await consentStatusForAssets(rows.map((r) => r.id), "social")).toEqual({ [rows[0].id]: "needs_consent", [rows[1].id]: "needs_consent" });
      const notes = await (await import("@/modules/studio/services/sources")).collectNotes({ constituentId: contributor.id, roles: [] }, new Date(Date.now() - 60_000));
      expect(notes.find((n) => n.title === "2 new from Nii Photographer")).toMatchObject({ tone: "warn", body: "Clean-up photos: consent on signed forms (collect them) · includes children" });
      expect(JSON.stringify(await audit("drop.uploaded"))).not.toContain("0551234567");
    });

    it("refuses what isn't a photo or video, bad details, a stranger's batch, and anything once the link is switched off", async () => {
      const meta = { name: "Nii", phone: "", title: "x", consent: "none", minors: false, note: "", batchId: null };
      const text = await pub.up(`/drop/${token}`, Buffer.from("<script>alert(1)</script>"), meta, "photo.jpg").expect(400);
      expect(text.body.code).toBe("UNSUPPORTED_FILE");
      await pub.up(`/drop/${token}`, await photo(), { ...meta, name: "N" }).expect(400);
      await pub.up(`/drop/${token}`, await photo(), { ...meta, batchId: randomUUID() }).expect(410);
      await pub.up(`/drop/dl-wrong-token-1234567890`, await photo(), meta).expect(410);
      await api(designer).post("/library/drop-links/revoke", { token }).expect(200);
      await pub.up(`/drop/${token}`, await photo(), meta).expect(410);
      await pub.get(`/drop/${token}`).expect(410);
      expect((await audit("drop_link.revoked")).length).toBeGreaterThan(0);
      const row = (await dbClient.db.select().from(StudioDropLinks).where(eq(StudioDropLinks.id, links[0])))[0];
      await dbClient.db.update(StudioDropLinks).set({ revokedAt: null, expiresAt: new Date(Date.now() - 1000) }).where(eq(StudioDropLinks.id, row.id));
      await pub.get(`/drop/${token}`).expect(410);
    });
  });

  // ─── Consent sign sheets (public) ─────────────────────────────────────────

  describe("consent sign sheets", () => {
    let token: string;
    it("people sign on their own phone; the register records it as signed-form consent", async () => {
      await api(volunteerA).post("/library/sign-sheets", { eventId: eventA.id, days: 3 }).expect(403);
      const res = await api(designer).post("/library/sign-sheets", { eventId: eventA.id, label: "Sign here", days: 3 }).expect(201);
      token = res.body.data.token;
      expect(token).toMatch(/^cs-/);
      sheets.push((await dbClient.db.select().from(StudioSignSheets).where(eq(StudioSignSheets.createdBy, designer.id)))[0].id);
      const info = await pub.get(`/sign/${token}`).expect(200);
      expect(Object.keys(info.body.data).sort()).toEqual(["event", "expiresAt", "label"]);

      const meta = { name: "Kwame Asante", isMinor: false, guardian: null, guardianRelation: null, scopes: ["internal", "social"], phone: "0200000000" };
      await pub.up(`/sign/${token}`, await signature(), { ...meta, scopes: [] }, "sig.png").expect(400);
      await pub.up(`/sign/${token}`, Buffer.from("tiny"), meta, "sig.png").then((r) => expect(r.status).toBe(422));
      await pub.up(`/sign/${token}`, await signature(), { ...meta, isMinor: true }, "sig.png").then((r) => expect(r.status).toBe(422));
      await pub.up(`/sign/${token}`, await signature(), meta, "sig.png").expect(201);
      await pub.up(`/sign/${token}`, await signature(), { ...meta, name: "Adwoa Child", isMinor: true, guardian: "Kwame Asante", guardianRelation: "Father" }, "sig.png").expect(201);
      const stored = (await dbClient.db.select().from(StudioConsents).where(eq(StudioConsents.signSheetId, sheets[0])));
      expect(stored).toHaveLength(2);
      expect(stored[0]).toMatchObject({ method: "signed_form" });
      expect(stored[0].evidenceNote).toMatch(/own device via event link \(Sign here\)/);
      const list = (await api(designer).get("/library/sign-sheets").expect(200)).body.data.find((s: { token: string }) => s.token === token);
      expect(list.signed).toBe(2);
      const reg = (await api(designer).get("/library/people").expect(200)).body.data.rows.find((p: { name: string }) => p.name === "Kwame Asante");
      expect(reg).toMatchObject({ isMinor: false });

      await api(designer).post("/library/sign-sheets/revoke", { token }).expect(200);
      await pub.up(`/sign/${token}`, await signature(), meta, "sig.png").expect(410);
      await pub.get(`/sign/${token}`).expect(410);
    });
  });

  // ─── Attachments ──────────────────────────────────────────────────────────

  it("uploads a reference file for a request and opens it for its owner and the library team only", async () => {
    const up = await request(server).post("/api/v1/studio/library/files").set("Cookie", contributor.cookie).attach("file", await photo(), { filename: "brief/../logo.jpg" }).expect(201);
    expect(up.body.data.fileName).toBe("logo.jpg");
    const id = up.body.data.id as string;
    const blob = (await dbClient.db.select().from(StudioBlobs).where(eq(StudioBlobs.id, id)))[0];
    expect(blob.uploadedBy).toBe(contributor.id);
    await api(contributor).get(`/library/files/${id}`).expect(200).expect("content-disposition", /attachment; filename="logo.jpg"/);
    await api(lead).get(`/library/files/${id}`).expect(200);
    await api(volunteerA).get(`/library/files/${id}`).expect(404);
    const bad = await request(server).post("/api/v1/studio/library/files").set("Cookie", contributor.cookie).attach("file", Buffer.from("MZ not a document"), { filename: "x.pdf" });
    expect(bad.status).toBe(400);
    await request(server).post("/api/v1/studio/library/files").attach("file", await photo(), { filename: "x.jpg" }).expect(401);
  });

  // ─── Shared inbox, hooks for other areas ──────────────────────────────────

  it("adds consent decisions to the comms lead's and safeguarding lead's task list, and nobody else's", async () => {
    const tasks = await collectTasks({ constituentId: lead.id, roles: [] });
    expect(tasks.find((t) => t.id === "consent")).toMatchObject({ kind: "CONSENT", href: "/library?consent=needs_consent" });
    expect((await collectTasks({ constituentId: safeguarding.id, roles: [] })).some((t) => t.id === "consent")).toBe(true);
    expect((await collectTasks({ constituentId: designer.id, roles: [] })).some((t) => t.id === "consent")).toBe(false);
  });

  it("adds the newest media and the count that can't be published to the home page", async () => {
    const { dashboardPart } = await import("@/modules/studio/services/library/creativeHooks");
    const mine = await dashboardPart({ constituentId: designer.id });
    expect(mine.recent.length).toBeGreaterThan(0);
    expect(mine.recent.length).toBeLessThanOrEqual(8);
    expect(mine.needsConsent).toBeGreaterThan(0);
    expect(await dashboardPart({ constituentId: member.id })).toEqual({ recent: [], needsConsent: 0 });
  });

  it("gives the creative area the facts about a photo and who reaches it", async () => {
    const [a] = (await api(designer).get(`/library/assets?eventId=${eventA.id}&limit=1`).expect(200)).body.data.rows;
    const [facts] = await assetFactsFor([a.id]);
    expect(facts).toMatchObject({ id: a.id, kind: "photo", consentStatus: a.consentStatus, possibleMinor: false, event: { name: `Cape Coast clean-up ${tag}`, place: "Cape Coast" } });
    expect(await assetsReachable(designer.id, [a.id])).toBe(true);
    expect(await assetsReachable(member.id, [a.id])).toBe(false);
    const inB = (await dbClient.db.select().from(StudioAssets).where(and(eq(StudioAssets.chapterId, chapterB.id), isNull(StudioAssets.archivedAt))))[0];
    if (inB) expect(await assetsReachable(volunteerA.id, [inB.id])).toBe(false);
    expect(await assetsReachable(volunteerA.id, [randomUUID()])).toBe(false);
  });
});
