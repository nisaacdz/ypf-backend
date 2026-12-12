/**
 * YPF Studio library against a real database: who may read and write, uploads (type sniffing, EXIF removal,
 * duplicates, video and poster), consent collected with an upload, volunteer scope, edits and search, and
 * the non-destructive photo versions with the blocked AI operations.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes, randomUUID } from "crypto";
import request from "supertest";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import { StudioAssets, StudioConsents, StudioAssetUsage } from "@/modules/studio/db/schema";
import { type P, api, libraryWorld, tag } from "../studioLibraryWorld";
import { IN_2Y, mp4, photo, png } from "../studioHelpers";

describe("YPF Studio library: access, uploads, scope, edits and photo versions", () => {
  const w = libraryWorld();
  const { chapterA, chapterB, eventA, eventB, assetIds, audit, consentMeta, upload, evidence } = w;
  let designer: P, contributor: P, volunteerA: P, auditor: P, member: P;
  beforeAll(() => {
    ({ designer, contributor, volunteerA, auditor, member } = w.who());
  });

  // ─── Access ───────────────────────────────────────────────────────────────

  it("needs sign-in, two-step, and a Studio role to read the library; the auditor reads but never writes", async () => {
    await request(server).get("/api/v1/studio/library/assets").expect(401);
    await api(member).get("/library/assets").expect(403);
    await api(member).get("/library/events").expect(403);
    await api(auditor).get("/library/assets").expect(200);
    await api(auditor).get("/library/people").expect(403);
    await upload(auditor).then((r) => expect(r.status).toBe(403));
    await api(auditor).post("/library/assets/bulk", { ids: [randomUUID()], op: { archived: true } }).expect(403);
  });

  it("lists UMS events read-only, newest first, for the whole team; volunteers see their chapter's", async () => {
    const all = await api(designer).get("/library/events").expect(200);
    const mineA = all.body.data.find((e: { id: string }) => e.id === eventA.id);
    expect(mineA).toMatchObject({ name: `Cape Coast clean-up ${tag}`, place: "Cape Coast", chapter: chapterA.name });
    expect(all.body.data.some((e: { id: string }) => e.id === eventB.id)).toBe(true);
    const vol = await api(volunteerA).get("/library/events").expect(200);
    expect(vol.body.data.map((e: { id: string }) => e.id)).toContain(eventA.id);
    expect(vol.body.data.map((e: { id: string }) => e.id)).not.toContain(eventB.id);
  });

  // ─── Upload ───────────────────────────────────────────────────────────────

  it("stores a photo with no EXIF or GPS, an authenticated URL, an Original version, and an audit row", async () => {
    const raw = await sharp(randomBytes(80 * 60 * 3), { raw: { width: 80, height: 60, channels: 3 } })
      .jpeg()
      .withExif({ IFD0: { Copyright: "Secret" }, IFD3: { GPSLatitudeRef: "N", GPSLongitudeRef: "W" } })
      .toBuffer();
    expect((await sharp(raw).metadata()).exif).toBeTruthy();
    const res = await upload(contributor, { title: "  Morning\u0000 briefing  ", width: 1, height: 1, takenAt: Date.now() - 3_600_000 }, raw);
    expect(res.status).toBe(201);
    const a = res.body.data.asset;
    expect(a).toMatchObject({ kind: "photo", title: "Morning briefing", width: 80, height: 60, eventId: eventA.id, chapter: chapterA.name, place: "Cape Coast", consentStatus: "needs_consent", facesChecked: false, archived: false, droppedBy: null });
    expect(a.src).toBe(`/library/assets/${a.id}/file`);
    expect(a.versions).toHaveLength(1);
    expect(a.versions[0]).toMatchObject({ label: "Original", ops: [], ai: [] });
    expect(JSON.stringify(a).toLowerCase()).not.toMatch(/gps|latitude|longitude/);

    const file = await api(contributor).get(`/library/assets/${a.id}/file`).buffer().expect(200);
    expect(file.headers["content-type"]).toBe("image/jpeg");
    expect(file.headers["x-content-type-options"]).toBe("nosniff");
    const meta = await sharp(file.body).metadata();
    expect(meta.exif).toBeUndefined();
    expect(file.body.includes(Buffer.from("Secret"))).toBe(false);
    await request(server).get(`/api/v1/studio/library/assets/${a.id}/file`).expect(401);
    expect((await audit("asset.uploaded", a.id)).length).toBe(1);
  });

  it("recognises the same file again instead of storing it twice", async () => {
    const bytes = await photo();
    const first = await upload(designer, {}, bytes);
    const again = await upload(designer, {}, bytes);
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ duplicate: true });
    expect(again.body.data.asset.id).toBe(first.body.data.asset.id);
    expect((await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.sha256, (await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.id, first.body.data.asset.id)))[0].sha256))).length).toBe(1);
  });

  it("refuses files that aren't photos or video, whatever the name says, and broken images", async () => {
    const fake = await api(designer).up("/library/assets", Buffer.from("MZ\x90\x00 not a picture, just a program"), { title: "x" }, "holiday.jpg");
    expect(fake.status).toBe(400);
    expect(fake.body.code).toBe("UNSUPPORTED_FILE");
    const broken = await api(designer).up("/library/assets", Buffer.concat([(await photo()).subarray(0, 40)]), { title: "x" });
    expect(broken.status).toBe(400);
    await api(designer).post("/library/assets", { title: "no file" }).expect(400);
    await api(designer).up("/library/assets", await photo(), { title: "" }).expect(400);
    await api(designer).up("/library/assets", await photo(), { title: "x", eventId: "nope" }).expect(400);
    await api(designer).up("/library/assets", await photo(), { title: "x", eventId: randomUUID() }).then((r) => expect(r.status).toBe(404));
  });

  it("stores a video with the browser's poster and size; the poster opens from its own URL; Range works", async () => {
    const res = await api(contributor).up("/library/assets", mp4(), { title: "Opening", eventId: eventA.id, width: 1920, height: 1080, durationS: 12.34 }, "clip.mp4", await photo(200, 100));
    expect(res.status).toBe(201);
    assetIds.push(res.body.data.asset.id);
    const a = res.body.data.asset;
    expect(a).toMatchObject({ kind: "video", width: 1920, height: 1080, durationS: 12.3 });
    expect(a.poster).toBe(`/library/assets/${a.id}/poster`);
    await api(contributor).get(a.poster).expect(200).expect("content-type", "image/jpeg");
    const part = await api(contributor).get(a.src).set("Range", "bytes=0-9").buffer().expect(206);
    expect(part.body.length).toBe(10);
    expect(part.headers["content-range"]).toMatch(/^bytes 0-9\//);
  });

  it("records consent with an upload: a group sheet clears adults in group photos for the uses it covers", async () => {
    const first = await upload(contributor, { consent: consentMeta({ method: "signed_form", evidenceId: await evidence(contributor), scopes: ["internal", "social"] }) });
    expect(first.status).toBe(201);
    const { asset, consentPersonId } = first.body.data;
    expect(consentPersonId).toBeTruthy();
    expect(asset).toMatchObject({ facesChecked: true, consentStatus: "clear" });
    const detail = await api(contributor).get(`/library/assets/${asset.id}`).expect(200);
    expect(detail.body.data.asset.groupConsentId).toBe(consentPersonId);
    expect(detail.body.data.asset.statusByScope).toEqual({ internal: "clear", social: "clear", website: "not_for_publication", print: "not_for_publication", press: "not_for_publication" });
    expect(detail.body.data.asset.people[0]).toMatchObject({ isGroupSheet: true, isMinor: false });

    // The rest of the batch reuses the same record: one consent, not one per file.
    const second = await upload(contributor, { consent: consentMeta({ method: "signed_form", scopes: ["internal", "social"] }), consentPersonId });
    expect(second.body.data.asset.groupConsentId).toBe(consentPersonId);
    expect((await dbClient.db.select().from(StudioConsents).where(eq(StudioConsents.personId, consentPersonId))).length).toBe(1);
    // Someone else can't hang their upload on that record.
    await upload(designer, { consent: consentMeta({ method: "signed_form", scopes: ["social"] }), consentPersonId }).then((r) => expect(r.status).toBe(422));
  });

  it("checks what an upload says about consent", async () => {
    const ev = await evidence(contributor);
    for (const [consent, msg] of [
      [consentMeta({ method: "verbal_witnessed", scopes: ["social"] }), /witness/],
      [consentMeta({ method: "signed_form", scopes: ["social"] }), /signed form/],
      [consentMeta({ method: "signed_form", evidenceId: ev, scopes: [], names: "Ama" }), /agreed to/],
      [consentMeta({ method: "signed_form", evidenceId: ev, scopes: ["social"], names: "Kofi", minors: true }), /guardian/],
      [consentMeta({ method: "signed_form", evidenceId: ev, scopes: ["social"], minors: true, guardian: "Ama" }), /Name the children/],
    ] as [object, RegExp][]) {
      const r = await upload(contributor, { consent });
      expect(r.status).toBe(422);
      expect(r.body.message).toMatch(msg);
    }
    // Someone else's evidence file can't be used.
    const theirs = await evidence(designer);
    const r = await upload(contributor, { consent: consentMeta({ method: "signed_form", evidenceId: theirs, scopes: ["social"], names: "Ama" }) });
    expect(r.status).toBe(422);
  });

  // ─── Scope ────────────────────────────────────────────────────────────────

  it("a volunteer reaches only their own chapter's media and can't upload to another chapter's event", async () => {
    const a = (await upload(designer, { eventId: eventA.id })).body.data.asset;
    const b = (await upload(designer, { eventId: eventB.id })).body.data.asset;
    const list = await api(volunteerA).get("/library/assets").expect(200);
    const ids = list.body.data.rows.map((x: { id: string }) => x.id);
    expect(ids).toContain(a.id);
    expect(ids).not.toContain(b.id);
    await api(volunteerA).get(`/library/assets/${b.id}`).expect(404);
    await api(volunteerA).get(`/library/assets/${b.id}/file`).expect(404);
    await api(volunteerA).patch(`/library/assets/${b.id}`, { title: "mine now" }).expect(404);
    await api(volunteerA).patch(`/library/assets/${a.id}`, { title: "Cape Coast morning" }).expect(200);

    const own = await api(volunteerA).up("/library/assets", await photo(), { title: "Volunteer shot", eventId: eventA.id });
    expect(own.status).toBe(201);
    assetIds.push(own.body.data.asset.id);
    const other = await api(volunteerA).up("/library/assets", await photo(), { title: "x", eventId: eventB.id });
    expect(other.status).toBe(403);
    // Without an event it goes under their own chapter.
    const noEvent = await api(volunteerA).up("/library/assets", await photo(), { title: "Loose photo" });
    assetIds.push(noEvent.body.data.asset.id);
    expect(noEvent.body.data.asset.chapter).toBe(chapterA.name);

    // A volunteer doesn't see the consent register, can't record consent, and bulk edits skip other chapters' media.
    await api(volunteerA).get("/library/people").expect(403);
    await api(volunteerA).post("/library/people", { name: "x y", scopes: ["social"], method: "verbal_witnessed", witness: "w", validTo: IN_2Y }).expect(403);
    await api(volunteerA).post(`/library/assets/${a.id}/faces`, { box: { x: 1, y: 1, w: 5, h: 5 } }).expect(403);
    const bulk = await api(volunteerA).post("/library/assets/bulk", { ids: [a.id, b.id], op: { addTags: ["scoped"] } }).expect(200);
    expect(bulk.body.data).toBe(1);
    const tagged = await api(designer).get(`/library/assets/${b.id}`).expect(200);
    expect(tagged.body.data.asset.tags.map((t: { tag: string }) => t.tag)).not.toContain("scoped");
  });

  // ─── Organising ───────────────────────────────────────────────────────────

  it("edits titles, tags, event, albums and archive; bulk changes; lists and filters; deletion is for the comms team and never for used media", async () => {
    const a = (await upload(designer)).body.data.asset;
    await api(designer).patch(`/library/assets/${a.id}`, { title: "Planting trees", tags: ["Trees ", "community", "trees"], collections: ["Best of 2026"], eventId: eventB.id }).expect(200);
    const got = (await api(designer).get(`/library/assets/${a.id}`).expect(200)).body.data.asset;
    expect(got).toMatchObject({ title: "Planting trees", eventId: eventB.id, chapter: chapterB.name, collections: ["Best of 2026"] });
    expect(got.tags.map((t: { tag: string }) => t.tag)).toEqual(["community", "trees"]);
    expect(got.tags.every((t: { source: string }) => t.source === "person")).toBe(true);
    expect((await api(designer).get("/library/collections").expect(200)).body.data).toContain("Best of 2026");

    const found = await api(designer).get("/library/assets?q=planting&kind=photo&eventId=" + eventB.id).expect(200);
    expect(found.body.data.rows.map((x: { id: string }) => x.id)).toEqual([a.id]);
    expect((await api(designer).get("/library/assets?collection=best%20of%202026").expect(200)).body.data.rows.length).toBe(1);
    expect((await api(designer).get("/library/assets?q=%25").expect(200)).body.data.rows.length).toBe(0);

    const b = (await upload(contributor)).body.data.asset;
    const n = await api(designer).post("/library/assets/bulk", { ids: [a.id, b.id], op: { addTags: ["Summer"], removeTags: ["trees"], collection: "Annual report", archived: true } }).expect(200);
    expect(n.body.data).toBe(2);
    const arch = await api(designer).get("/library/assets?archived=true").expect(200);
    expect(arch.body.data.rows.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([a.id, b.id]));
    expect((await api(designer).get("/library/assets").expect(200)).body.data.rows.map((x: { id: string }) => x.id)).not.toContain(a.id);

    await api(contributor).del(`/library/assets/${b.id}`).expect(403);
    await dbClient.db.insert(StudioAssetUsage).values({ assetId: b.id, usedInKind: "post", usedInId: "post-1", title: "Planting day" });
    const used = await api(designer).del(`/library/assets/${b.id}`).expect(409);
    expect(used.body.message).toMatch(/Archive it instead/);
    expect((await api(designer).get(`/library/assets/${b.id}`).expect(200)).body.data.asset.usedIn).toEqual([{ kind: "post", id: "post-1", title: "Planting day" }]);
    await dbClient.db.delete(StudioAssetUsage).where(eq(StudioAssetUsage.assetId, b.id));
    await api(designer).del(`/library/assets/${b.id}`).expect(200);
    await api(designer).get(`/library/assets/${b.id}`).expect(404);
    expect((await audit("asset.deleted", b.id)).length).toBe(1);
    await api(designer).patch(`/library/assets/${a.id}`, { eventId: randomUUID() }).then((r) => expect(r.status).toBe(404));
  });

  it("turns a sentence into filters without calling anything", async () => {
    const r = await api(designer).post("/library/search/interpret", { q: `vertical photos from the Cape clean-up ${tag} we can post` }).expect(200);
    expect(r.body.data).toMatchObject({ kind: "photo", consent: "clear", orientation: "portrait", eventId: eventA.id });
    const v = await api(designer).post("/library/search/interpret", { q: "videos of tamale" }).expect(200);
    expect(v.body.data).toMatchObject({ kind: "video", consent: null });
    await api(designer).post("/library/search/interpret", { q: "" }).expect(400);
  });

  // ─── Photo versions and the responsible-AI rules ──────────────────────────

  describe("photo versions", () => {
    let id: string;
    let faceId: string;
    it("saves a non-destructive version, labels AI use, keeps the original, and refuses blocked operations", async () => {
      id = (await upload(designer, { title: "To edit" })).body.data.asset.id;
      const base = (await api(designer).post(`/library/assets/${id}/versions`, { ops: [{ type: "crop", format: "ig_post" }, { type: "adjust", exposure: 10, contrast: 0, saturation: 5, warmth: 0 }], label: "Instagram crop" }).expect(201)).body.data;
      expect(base.version).toMatchObject({ label: "Instagram crop", ai: [], exported: false });
      expect((await api(designer).get(`/library/assets/${id}`).expect(200)).body.data.asset.aiTouched).toBe(false);

      const ai = await api(designer).post(`/library/assets/${id}/versions`, { ops: [{ type: "remove_bg" }, { type: "upscale", factor: 2 }], label: "Cut-out" }).expect(201);
      expect(ai.body.data.version.ai).toEqual(["studio.remove_bg", "studio.upscale"]);
      const got = (await api(designer).get(`/library/assets/${id}`).expect(200)).body.data.asset;
      expect(got.aiTouched).toBe(true);
      expect(got.versions.map((v: { label: string }) => v.label)).toEqual(["Original", "Instagram crop", "Cut-out"]);
      expect((await audit("photo.version_saved", id)).length).toBe(2);

      const blocked = await api(designer).post(`/library/assets/${id}/versions`, { ops: [{ type: "swap_face" }] }).expect(422);
      expect(blocked.body.code).toBe("AI_OPERATION_BLOCKED");
      expect((await api(designer).get(`/library/assets/${id}`).expect(200)).body.data.asset.versions).toHaveLength(3);
      const elsewhere = (await upload(designer, { title: "Tamale", eventId: eventB.id })).body.data.asset.id;
      await api(volunteerA).post(`/library/assets/${elsewhere}/versions`, { ops: [{ type: "enhance" }] }).then((r) => expect(r.status).toBe(404));
      await api(volunteerA).post(`/library/assets/${id}/versions`, { ops: [{ type: "crop", format: "story" }] }).expect(201);
      await api(auditor).post(`/library/assets/${id}/versions`, { ops: [{ type: "enhance" }] }).expect(403);
    });

    it("masks over faces block AI tools; blur is how someone is hidden", async () => {
      const erase = { type: "erase", box: { x: 30, y: 30, w: 5, h: 5 } };
      expect((await api(designer).post(`/library/assets/${id}/versions`, { ops: [erase] }).expect(422)).body.message).toMatch(/Mark the faces/);
      faceId = (await api(designer).post(`/library/assets/${id}/faces`, { box: { x: 28, y: 28, w: 10, h: 10 } }).expect(201)).body.data.id;
      await api(designer).post(`/library/assets/${id}/faces/check`).expect(200);
      expect((await api(designer).post(`/library/assets/${id}/versions`, { ops: [erase] }).expect(422)).body.code).toBe("AI_FACE_BLOCKED");
      await api(designer).post(`/library/assets/${id}/versions`, { ops: [{ type: "erase", box: { x: 70, y: 70, w: 8, h: 8 } }], label: "Remove bin" }).expect(201);
      await api(designer).post(`/library/assets/${id}/versions`, { ops: [{ type: "blur", faceIds: [faceId] }], label: "Blurred" }).expect(201);
      await api(designer).post(`/library/assets/${id}/versions`, { ops: [{ type: "blur", faceIds: [randomUUID()] }] }).expect(422);
    });

    it("an export is attached once; the original can't be replaced", async () => {
      const versions = (await api(designer).get(`/library/assets/${id}`).expect(200)).body.data.asset.versions;
      const v1 = versions[1].id as string;
      const done = await api(designer).up(`/library/assets/${id}/versions/${v1}/export`, await png(), {}, "export.png").expect(200);
      expect(done.body.data.exported).toBe(true);
      await api(designer).get(`/library/assets/${id}/versions/${v1}/file`).expect(200).expect("content-type", "image/png");
      expect((await api(designer).up(`/library/assets/${id}/versions/${v1}/export`, await png(), {}).expect(409)).body.code).toBe("VERSION_IMMUTABLE");
      expect((await api(designer).up(`/library/assets/${id}/versions/${versions[0].id}/export`, await png(), {}).expect(409)).body.code).toBe("ORIGINAL_IMMUTABLE");
      await api(designer).get(`/library/assets/${id}/versions/${versions[2].id}/file`).expect(404);
    });
  });

  // ─── Upload links (public) ────────────────────────────────────────────────
});
