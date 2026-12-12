/**
 * YPF Studio video projects: validated edit documents, AI labels, blocked AI operations, scope, duplicates,
 * deletion rules, request links, and video templates.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioVideoProjects } from "@/modules/studio/db/schema";
import { type P, api, creativeWorld } from "../studioCreativeWorld";

describe("YPF Studio creative: videos", () => {
  const w = creativeWorld();
  const { live, edits, asset, audit } = w;
  let lead: P, designer: P, designer2: P, contributor: P, volunteer: P, reviewer: P, member: P;
  beforeAll(() => {
    ({ lead, designer, designer2, contributor, volunteer, reviewer, member } = w.who());
  });

  // ─── Videos ───────────────────────────────────────────────────────────────

  const doc = (over: Record<string, unknown> = {}) => ({
    clips: [{ id: "cl1", assetId: asset.id, in: 0, out: 12, speed: 1, volume: 1 }, { id: "cl2", assetId: randomUUID(), in: 0, out: 3, transition: "fade", filter: "YPF warm" }],
    subtitles: [], subtitleLanguage: "en", burnSubtitles: true, intro: true, outro: true, lowerThird: null, music: null,
    reframe: { "9:16": true, "1:1": false }, aspect: "9:16", overlays: [{ id: "t1", kind: "text", start: 0.5, end: 4, x: 6, y: 14, w: 88, h: 16, text: "EVENT" }, { id: "t3", kind: "text", start: 13, end: 15, x: 6, y: 80, w: 80, h: 8, text: "Join us" }],
    audio: [{ id: "a1", name: "Rise", src: "/media/music/rise-together.mp3", kind: "music", start: 0, in: 0, out: 15, duration: 40, volume: 0.5, fadeIn: 0, fadeOut: 1, licensed: true }],
    subtitleStyle: { preset: "bold", size: 4.6, color: "#ffffff", bg: null, position: "middle", uppercase: true }, canvasBg: "#000000", markers: [], ...over,
  });
  const newVideo = async (p: P, over: Record<string, unknown> = {}, title = "Recap") => (await api(p).post("/videos", { title, doc: doc(over) }).expect(201)).body.data;

  it("video projects store a validated edit document and label AI that is part of the edit", async () => {
    await api(member).post("/videos", { title: "x", doc: doc() }).expect(403);
    await api(designer).post("/videos", { title: "x", doc: doc({ clips: [] }) }).expect(422);
    await api(designer).post("/videos", { title: "x", doc: doc({ aspect: "4:3" }) }).expect(422);
    await api(designer).post("/videos", { title: "x", doc: { ...doc(), audio: [{ id: "a", name: "v", src: `data:audio/mp3;base64,${"A".repeat(30_000)}`, kind: "voice", start: 0, in: 0, out: 3, duration: 3, volume: 1, licensed: true }] } }).expect(422);

    const v = await newVideo(designer, {}, "  Summit recap ");
    expect(v).toMatchObject({ title: "Summit recap", ownerId: designer.id, aspect: "9:16", renders: [], aiUsed: [], campaign: null });
    expect(v.clips).toHaveLength(2);

    // An AI voice is labelled automatically; a client can't hide or fake the label.
    const tts = { id: "a2", name: "Narration", src: "", kind: "tts", start: 0, in: 0, out: 5, duration: 5, volume: 1, fadeIn: 0, fadeOut: 0, licensed: true, text: "Thank you", voice: "warm-female", rate: 1 };
    await api(designer).patch(`/videos/${v.id}`, { audio: [...v.audio, tts], aiUsed: [] }).expect(200);
    expect((await api(designer).get(`/videos/${v.id}`)).body.data.aiUsed).toEqual(["studio.tts"]);
    await api(designer).patch(`/videos/${v.id}`, { audio: v.audio }).expect(200);
    expect((await api(designer).get(`/videos/${v.id}`)).body.data.aiUsed).toEqual([]);
    await api(designer).patch(`/videos/${v.id}`, { clips: [{ ...v.clips[0], stabilise: true }, v.clips[1]] }).expect(200);
    expect((await api(designer).get(`/videos/${v.id}`)).body.data.aiUsed).toEqual(["studio.cleanup"]);
    expect((await dbClient.db.select().from(StudioVideoProjects).where(eq(StudioVideoProjects.id, v.id)))[0].aiTouched).toBe(true);
  });

  it("blocked AI operations are refused when saving a video, and edits are audited with hashes", async () => {
    const v = await newVideo(designer, {}, "Guarded");
    const clone = await api(designer).patch(`/videos/${v.id}`, { audio: [{ id: "a9", name: "Voice", src: "", kind: "tts", start: 0, in: 0, out: 3, duration: 3, volume: 1, licensed: true, text: "Hi", voice: "clone-of-the-director" }] }).expect(422);
    expect(clone.body.code).toBe("AI_BLOCKED");
    const lip = await api(designer).patch(`/videos/${v.id}`, { overlays: [{ id: "o", kind: "video", start: 0, end: 3, x: 0, y: 0, w: 10, h: 10, lipSync: true }] }).expect(422);
    expect(lip.body.code).toBe("AI_BLOCKED");
    await api(designer).patch(`/videos/${v.id}`, { aspect: "bad" }).expect(422);

    edits.length = 0;
    await api(designer).patch(`/videos/${v.id}`, { title: "Guarded and renamed" }).expect(200);
    await api(designer).patch(`/videos/${v.id}`, { title: "Guarded and renamed" }).expect(200);
    expect(edits.filter((e) => e.kind === "video")).toHaveLength(1);
    const ev = (await audit("video.edited")).filter((e) => e.resourceId === v.id);
    expect(ev).toHaveLength(1);
    expect(ev[0].before).toHaveProperty("hash");
    await api(volunteer).patch(`/videos/${v.id}`, { title: "Nope" }).expect(404);
  });

  it("videos: volunteers see their own, duplicates get a new owner, delete rules, request links", async () => {
    const reqId = randomUUID();
    const mine = (await api(volunteer).post("/videos", { title: "Volunteer clip", doc: doc({ clips: [{ id: "c", assetId: asset.id, in: 0, out: 5 }] }), requestId: reqId, campaign: "Back to School" }).expect(201)).body.data;
    const other = await newVideo(designer, { clips: [{ id: "c", assetId: asset.outside, in: 0, out: 5 }] }, "Elsewhere");
    const list = (await api(volunteer).get("/videos").expect(200)).body.data.map((x: { id: string }) => x.id);
    expect(list).toContain(mine.id);
    expect(list).not.toContain(other.id);
    await api(volunteer).get(`/videos/${other.id}`).expect(404);
    expect((await api(reviewer).get("/videos")).body.data.map((x: { id: string }) => x.id)).toContain(other.id);

    const copy = (await api(designer2).post(`/videos/${other.id}/duplicate`).expect(201)).body.data;
    expect(copy).toMatchObject({ title: "Elsewhere (copy)", ownerId: designer2.id, renders: [], requestId: null });
    live.add(other.id);
    await api(designer).del(`/videos/${other.id}`).expect(409);
    live.delete(other.id);
    await api(designer2).del(`/videos/${other.id}`).expect(403);
    await api(designer).del(`/videos/${other.id}`).expect(200);
    await api(lead).del(`/videos/${copy.id}`).expect(200);

    const links = (await api(lead).get(`/creative-links/${reqId}`).expect(200)).body.data;
    expect(links).toEqual([{ kind: "video", id: mine.id, title: "Volunteer clip" }]);
    expect(mine.campaign).toBe("Back to School");
  });

  it("video templates keep the look (not the footage); designers add them, volunteers can't; owners or the lead remove them", async () => {
    const v = await newVideo(designer, { overlays: [{ id: "t1", kind: "text", start: 0.5, end: 4, x: 6, y: 14, w: 88, h: 16, text: "EVENT" }, { id: "p1", kind: "image", start: 1, end: 3, x: 0, y: 0, w: 10, h: 10 }, { id: "t3", kind: "text", start: 13, end: 15, x: 6, y: 80, w: 80, h: 8, text: "Join us" }], audio: [
      { id: "a1", name: "Licensed", src: "/media/music/rise-together.mp3", kind: "music", start: 0, in: 0, out: 15, duration: 40, volume: 0.5, fadeIn: 0, fadeOut: 1, licensed: true },
      { id: "a2", name: "Own upload", src: "/x.mp3", kind: "music", start: 0, in: 0, out: 15, duration: 40, volume: 0.5, fadeIn: 0, fadeOut: 1, licensed: false },
    ] }, "Template source");
    await api(volunteer).post("/video-templates", { videoId: v.id, name: "Volunteer look", description: "" }).expect(403);
    await api(designer).post("/video-templates", { videoId: v.id, name: "ab", description: "" }).expect(422);
    const t = (await api(designer).post("/video-templates", { videoId: v.id, name: "Recap look", description: "Bold title" }).expect(201)).body.data;
    expect(t).toMatchObject({ name: "Recap look", source: "custom", aspect: "9:16", transition: "fade", filter: null, intro: true, outro: true });
    expect(t.overlays.map((o: { id: string }) => o.id)).toEqual(["t1", "t3"]);
    // The end card is kept relative to the end of a 15 s video: -2 s from the end.
    expect(t.overlays[1]).toMatchObject({ start: -2, end: 0 });
    expect(t.audio.map((a: { id: string }) => a.id)).toEqual(["a1"]);
    expect((await api(contributor).get("/video-templates").expect(200)).body.data.map((x: { id: string }) => x.id)).toContain(t.id);
    await api(member).get("/video-templates").expect(403);
    await api(designer2).del(`/video-templates/${t.id}`).expect(403);
    await api(designer).del(`/video-templates/${t.id}`).expect(200);
    await api(designer).del(`/video-templates/${t.id}`).expect(409);
  });
});
