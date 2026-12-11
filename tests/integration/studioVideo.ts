/**
 * YPF Studio video pipeline: subtitles from speech (a fake whisper command), silence and highlight
 * suggestions, server renders (FFmpeg on a clip made inside the test), limits, permissions, scope and audit.
 * FFmpeg tests are skipped when FFmpeg isn't installed.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { randomUUID } from "crypto";
import { and, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { assignRole, type Actor } from "@/modules/core/public";
import { AuditEvents, RoleAssignments } from "@/modules/core/db/schema";
import schema from "@/db/schema";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioAssets, StudioBlobs, StudioRenderJobs, StudioTranscripts, StudioVideoProjects } from "@/modules/studio/db/schema";
import { insertAsset } from "@/modules/studio/services/library/ingest";
import { prepareMedia } from "@/modules/studio/services/library/media";
import { readBlob } from "@/modules/studio/services/blobs";
import { processRender } from "@/modules/studio/services/video/renderJob";
import { parseSrt, parseWhisperJson } from "@/modules/studio/services/video/transcribe/parse";
import { subtitleLines } from "@/modules/studio/services/video/subtitleLines";
import { cutTimeline, complement } from "@/modules/studio/services/video/timeline";
import { cutsFromSilences, DEFAULT_SILENCE, parseSilence } from "@/modules/studio/services/video/silence";
import { pickSegments } from "@/modules/studio/services/video/highlights";
import { probe } from "@/modules/studio/services/video/probe";
import { makeKit, photo, type TestPerson } from "../studioHelpers";

const ffmpegOk = spawnSync("ffmpeg", ["-version"]).status === 0;
const { made, person, api } = makeKit("svid", "Vd");
type P = TestPerson;

const WHISPER_JSON = JSON.stringify({
  transcription: [
    { offsets: { from: 0, to: 900 }, text: " Hello everyone.", tokens: [{ text: "[_BEG_]", offsets: { from: 0, to: 0 } }, { text: " Hello", offsets: { from: 0, to: 400 } }, { text: " every", offsets: { from: 400, to: 650 } }, { text: "one", offsets: { from: 650, to: 850 } }, { text: ".", offsets: { from: 850, to: 900 } }] },
    { offsets: { from: 2100, to: 2900 }, text: " Thank you all.", tokens: [{ text: " Thank", offsets: { from: 2100, to: 2400 } }, { text: " you", offsets: { from: 2400, to: 2600 } }, { text: " all", offsets: { from: 2600, to: 2850 } }, { text: ".", offsets: { from: 2850, to: 2900 } }] },
  ],
});

describe("YPF Studio video pipeline", () => {
  let admin: Actor;
  let designer: P, designer2: P, volunteer: P, member: P;
  let tmp = "";
  let videoAsset = "";
  let photoAsset = "";
  const assetIds: string[] = [];
  const videoIds: string[] = [];

  const doc = (clips: object[], over: Record<string, unknown> = {}) => ({
    clips, subtitles: [], subtitleLanguage: "en", burnSubtitles: true, intro: false, outro: false, lowerThird: null, music: null,
    reframe: { "9:16": true, "1:1": false }, aspect: "16:9", overlays: [], audio: [],
    subtitleStyle: { preset: "classic", size: 3.4, color: "#ffffff", bg: "rgba(0,0,0,0.7)", position: "bottom", uppercase: false }, canvasBg: "#000000", markers: [], ...over,
  });
  const newVideo = async (p: P, clips: object[], over: Record<string, unknown> = {}) => {
    const v = (await api(p).post("/videos", { title: "Pipeline test", doc: doc(clips, over) }).expect(201)).body.data;
    videoIds.push(v.id);
    return v;
  };
  const clipOf = (assetId: string, over: object = {}) => ({ id: `c${Math.random().toString(36).slice(2, 6)}`, assetId, in: 0, out: 3, speed: 1, volume: 1, ...over });
  const audit = async (action: string, videoId?: string) => (await dbClient.db.select().from(AuditEvents).where(and(eq(AuditEvents.module, "studio"), eq(AuditEvents.action, action)))).filter((e) => !videoId || e.resourceId === videoId);

  /** A fake whisper.cpp: writes canned output next to the `-of` prefix it is given. */
  const fakeWhisper = (name: string, body: string) => {
    const f = path.join(tmp, name);
    writeFileSync(f, `#!/bin/sh\nOUT=""\nwhile [ $# -gt 0 ]; do case "$1" in -of) OUT="$2"; shift;; esac; shift; done\n${body.replace(/\$OUT/g, '"$OUT"')}\n`);
    chmodSync(f, 0o755);
    return f;
  };

  async function seed(buffer: Buffer, title: string, hints = {}) {
    const media = await prepareMedia(buffer, null, hints);
    const row = await dbClient.db.transaction((tx) => insertAsset(tx, media, { title, takenAt: new Date(), credit: "", uploadedBy: designer.id, event: null, chapterId: null, projectId: null }));
    assetIds.push(row.id);
    return row.id;
  }

  beforeAll(async () => {
    const [a] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Vd", lastName: "Admin", email: `svid-admin-${randomUUID().slice(0, 8)}@ypf.test` }).returning();
    made.push(a.id);
    admin = { type: "USER", constituentId: a.id, email: a.email ?? undefined, legacyRoles: ["ADMIN.SUPER_ADMIN"] };
    [designer, designer2, volunteer, member] = await Promise.all(["designer", "designer2", "volunteer", "member"].map((l) => person(l)));
    await assignRole({ constituentId: designer.id, role: StudioRoles.DESIGNER }, admin);
    await assignRole({ constituentId: designer2.id, role: StudioRoles.DESIGNER }, admin);
    await assignRole({ constituentId: volunteer.id, role: StudioRoles.VOLUNTEER, scope: { type: "chapter", id: randomUUID() } }, admin);
    tmp = mkdtempSync(path.join(tmpdir(), "svid-test-"));
    for (const k of ["WHISPER_BIN", "WHISPER_MODEL", "WHISPER_MODEL_TW", "FFMPEG_PATH", "STUDIO_RENDER_MAX_SECONDS", "STUDIO_RENDER_PER_USER"]) delete process.env[k];
    if (ffmpegOk) {
      // 3 seconds: a tone, one second of silence in the middle, a tone.
      const clip = path.join(tmp, "clip.mp4");
      execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=3", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=3", "-af", "volume=0:enable='between(t,1,2)'", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
      videoAsset = await seed(readFileSync(clip), "Pipeline clip", { width: 320, height: 240, durationS: 3 });
      photoAsset = await seed(await photo(160, 120), "Pipeline photo");
    }
  }, 60_000);

  afterAll(async () => {
    delete process.env.WHISPER_BIN;
    delete process.env.WHISPER_MODEL;
    delete process.env.WHISPER_MODEL_TW;
    delete process.env.FFMPEG_PATH;
    delete process.env.STUDIO_RENDER_MAX_SECONDS;
    delete process.env.STUDIO_RENDER_PER_USER;
    const db = dbClient.db;
    const outputs = videoIds.length ? (await db.select({ a: StudioRenderJobs.outputAssetId }).from(StudioRenderJobs).where(inArray(StudioRenderJobs.videoId, videoIds))).map((r) => r.a).filter((x): x is string => !!x) : [];
    if (videoIds.length) await db.delete(StudioVideoProjects).where(inArray(StudioVideoProjects.id, videoIds));
    const all = [...new Set([...assetIds, ...outputs])];
    if (all.length) {
      const rows = await db.select().from(StudioAssets).where(inArray(StudioAssets.id, all));
      await db.delete(StudioAssets).where(inArray(StudioAssets.id, all));
      const blobs = rows.flatMap((r) => [r.blobOriginal, r.blobPoster]).filter((x): x is string => !!x);
      if (blobs.length) await db.delete(StudioBlobs).where(inArray(StudioBlobs.id, blobs));
    }
    await db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
    rmSync(tmp, { recursive: true, force: true });
  });

  // ─── Pure pieces (no FFmpeg needed) ───────────────────────────────────────

  it("reads whisper.cpp JSON into segments and words, and falls back to SRT", () => {
    const j = parseWhisperJson(WHISPER_JSON);
    expect(j.segments.map((s) => s.text)).toEqual(["Hello everyone.", "Thank you all."]);
    expect(j.words.map((w) => w.text)).toEqual(["Hello", "everyone.", "Thank", "you", "all."]);
    expect(j.words[1]).toMatchObject({ start: 0.4, end: 0.9 });
    const s = parseSrt("1\n00:00:00,500 --> 00:00:02,000\nAkwaaba, everyone\n\n2\n00:00:03,000 --> 00:00:04,500\nThank you\n");
    expect(s.segments).toEqual([{ start: 0.5, end: 2, text: "Akwaaba, everyone" }, { start: 3, end: 4.5, text: "Thank you" }]);
    expect(s.words).toHaveLength(4);
    expect(() => parseWhisperJson("{}")).toThrow();
    const lines = subtitleLines(j.words, j.segments, 3);
    expect(lines.map((l) => l.text)).toEqual(["Hello everyone.", "Thank you all."]);
    expect(lines[0]).toMatchObject({ id: "s1", start: 0, end: 0.9 });
  });

  it("cuts the timeline and keeps subtitles, overlays and markers in step", () => {
    const base = {
      clips: [{ id: "a", assetId: "x", in: 0, out: 10, speed: 1 }, { id: "b", assetId: "y", in: 5, out: 9, speed: 2, transition: "fade" }] as never[],
      subtitles: [{ id: "s1", start: 1, end: 3, text: "keep" }, { id: "s2", start: 4.2, end: 4.8, text: "gone" }, { id: "s3", start: 11, end: 11.9, text: "later" }],
      overlays: [{ id: "o", kind: "text" as const, start: 6, end: 9, x: 0, y: 0, w: 10, h: 10, text: "t" }],
      markers: [{ id: "m", t: 8, label: "m", color: "red" }],
      audio: [{ id: "au", name: "n", src: "", kind: "music" as const, start: 7, in: 0, out: 5, duration: 5, volume: 1, licensed: true }],
      lowerThird: null,
    };
    // Remove 4 s to 6 s of the 12 s timeline.
    const out = cutTimeline(base, complement([[4, 6]], 12));
    expect(out.total).toBe(10);
    expect(out.clips.map((c) => [c.id, c.in, c.out])).toEqual([["a", 0, 4], ["a-p2", 6, 10], ["b", 5, 9]]);
    expect(out.clips[2].transition).toBe("fade");
    expect(out.clips[1].transition).toBe("none");
    expect(out.subtitles.map((s) => [s.id, s.start, s.end])).toEqual([["s1", 1, 3], ["s3", 9, 9.9]]);
    expect(out.overlays[0]).toMatchObject({ start: 4, end: 7 });
    expect(out.markers[0].t).toBe(6);
    expect(out.audio[0].start).toBe(5);
  });

  it("works out silence cuts and highlight windows", () => {
    const log = "[silencedetect] silence_start: 1\n[silencedetect] silence_end: 2.1 | silence_duration: 1.1\n[silencedetect] silence_start: 8.5";
    expect(parseSilence(log, 10)).toEqual([[1, 2.1], [8.5, 10]]);
    // The first quiet stretch sits on footage with sound; the second is a photo (no sound of its own): it is never cut.
    expect(cutsFromSilences([[1, 2.1], [8.5, 10]], [[0, 8]], 10, DEFAULT_SILENCE)).toEqual([[1.15, 1.95]]);
    const score = [0.1, 0.1, 0.9, 0.95, 0.9, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1];
    const segs = pickSegments(score, score, score.map(() => 0), 12, 3, []);
    expect(segs).toHaveLength(1);
    expect(segs[0].start).toBeGreaterThanOrEqual(1.5);
    expect(segs[0].end).toBeLessThanOrEqual(5.5);
  });

  // ─── Permissions, scope, validation ───────────────────────────────────────

  it("needs the editing permission, and volunteers only reach footage in their own chapter", async () => {
    const v = await newVideo(designer, [clipOf(randomUUID())]);
    for (const [method, url] of [["post", `/videos/${v.id}/transcribe`], ["post", `/videos/${v.id}/silence`], ["post", `/videos/${v.id}/highlights`], ["post", `/videos/${v.id}/render`], ["get", `/videos/${v.id}/renders`], ["get", "/video-tools/status"]] as const) {
      await api(member)[method](url, method === "post" ? { seconds: 3, aspects: ["16:9"] } : undefined).expect(403);
    }
    await api(designer).post(`/videos/${randomUUID()}/silence`, {}).expect(404);
    await api(designer).post(`/videos/not-an-id/silence`, {}).expect(400);
    // A volunteer's own video whose footage is outside their chapter is out of reach for the pipeline.
    const mine = (await api(volunteer).post("/videos", { title: "Vol", doc: doc([clipOf(randomUUID())]) }).expect(201)).body.data;
    videoIds.push(mine.id);
    await api(volunteer).post(`/videos/${mine.id}/silence`, {}).expect(404);
    await api(volunteer).post(`/videos/${mine.id}/render`, { aspects: ["16:9"] }).expect(404);
    await api(volunteer).get(`/videos/${mine.id}/renders`).expect(404);
    const st = (await api(designer).get("/video-tools/status").expect(200)).body.data;
    expect(st.transcription).toMatchObject({ configured: false, twi: false });
  });

  it("validates bodies", async () => {
    const v = await newVideo(designer, [clipOf(randomUUID())]);
    await api(designer).post(`/videos/${v.id}/transcribe`, { language: "fr" }).expect(422);
    await api(designer).post(`/videos/${v.id}/highlights`, { seconds: 1 }).expect(422);
    await api(designer).post(`/videos/${v.id}/highlights`, {}).expect(422);
    await api(designer).post(`/videos/${v.id}/silence`, { noiseDb: 5 }).expect(422);
    await api(designer).post(`/videos/${v.id}/render`, { aspects: [] }).expect(422);
    await api(designer).post(`/videos/${v.id}/render`, { aspects: ["4:3"] }).expect(422);
  });

  // ─── Transcription ────────────────────────────────────────────────────────

  it("says transcription isn't set up (503) instead of inventing text", async () => {
    const v = await newVideo(designer, [clipOf(randomUUID())]);
    const r = await api(designer).post(`/videos/${v.id}/transcribe`, { language: "en" }).expect(503);
    expect(r.body.code).toBe("TRANSCRIPTION_NOT_SET_UP");
    expect(r.body.message).toMatch(/aren't set up/i);
    expect(await dbClient.db.select().from(StudioTranscripts).where(eq(StudioTranscripts.videoId, v.id))).toHaveLength(0);
  });

  it("is honest that Twi isn't supported without a Twi model", async () => {
    process.env.WHISPER_BIN = fakeWhisper("noop.sh", ":");
    process.env.WHISPER_MODEL = path.join(tmp, "model.bin");
    writeFileSync(process.env.WHISPER_MODEL, "x");
    const v = await newVideo(designer, [clipOf(randomUUID())]);
    const r = await api(designer).post(`/videos/${v.id}/transcribe`, { language: "tw" }).expect(422);
    expect(r.body.code).toBe("LANGUAGE_NOT_SUPPORTED");
    expect(r.body.message).toMatch(/Twi/);
    expect((await api(designer).get("/video-tools/status")).body.data.transcription).toMatchObject({ configured: true, english: true, twi: false });
    delete process.env.WHISPER_BIN;
    delete process.env.WHISPER_MODEL;
  });

  it.skipIf(!ffmpegOk)("transcribes through the configured CLI: timeline times, stored transcript, AI label, audit", async () => {
    process.env.WHISPER_MODEL = path.join(tmp, "model.bin");
    writeFileSync(process.env.WHISPER_MODEL, "x");
    process.env.WHISPER_BIN = fakeWhisper("whisper-json.sh", `cat > $OUT.json <<'JSON'\n${WHISPER_JSON}\nJSON`);
    const v = await newVideo(designer, [clipOf(videoAsset), clipOf(videoAsset, { in: 0, out: 2 })]);
    const r = (await api(designer).post(`/videos/${v.id}/transcribe`, { language: "en" }).expect(200)).body.data;
    expect(r).toMatchObject({ language: "en", engine: "whisper.cpp", reviewNeeded: false, durationS: 5 });
    expect(r.subtitles.map((s: { text: string }) => s.text)).toEqual(["Hello everyone.", "Thank you all."]);
    const [row] = await dbClient.db.select().from(StudioTranscripts).where(eq(StudioTranscripts.videoId, v.id));
    expect(row.words).toHaveLength(5);
    expect((await api(designer).get(`/videos/${v.id}/transcript`)).body.data.text).toBe("Hello everyone. Thank you all.");
    expect((await api(designer).get(`/videos/${v.id}`)).body.data.aiUsed).toContain("studio.transcribe");
    const ev = (await audit("video.transcribed", v.id))[0];
    expect(ev.metadata).toMatchObject({ language: "en", lines: 2 });
    expect(JSON.stringify(ev.metadata)).not.toContain("Hello"); // what was said stays out of the audit log

    // SRT only (an older whisper.cpp): still read.
    process.env.WHISPER_BIN = fakeWhisper("whisper-srt.sh", `printf '1\\n00:00:00,200 --> 00:00:01,800\\nOnly subtitles here\\n\\n' > $OUT.srt`);
    const s = (await api(designer).post(`/videos/${v.id}/transcribe`, { language: "en" }).expect(200)).body.data;
    expect(s.subtitles[0]).toMatchObject({ text: "Only subtitles here", start: 0.2, end: 1.8 });

    // Twi with a Twi model: allowed, and always "review needed".
    process.env.WHISPER_MODEL_TW = process.env.WHISPER_MODEL;
    const tw = (await api(designer).post(`/videos/${v.id}/transcribe`, { language: "tw" }).expect(200)).body.data;
    expect(tw.reviewNeeded).toBe(true);

    // A broken CLI is a clear failure, not empty subtitles.
    process.env.WHISPER_BIN = fakeWhisper("whisper-broken.sh", "exit 3");
    const bad = await api(designer).post(`/videos/${v.id}/transcribe`, { language: "en" }).expect(422);
    expect(bad.body.code).toBe("TRANSCRIPTION_FAILED");
    // Nothing to hear (a photo only).
    process.env.WHISPER_BIN = fakeWhisper("whisper-empty.sh", `echo '{"transcription":[]}' > $OUT.json`);
    const photoOnly = await newVideo(designer, [clipOf(photoAsset, { out: 2 })]);
    expect((await api(designer).post(`/videos/${photoOnly.id}/transcribe`, { language: "en" }).expect(422)).body.code).toBe("NO_SPEECH");
    delete process.env.WHISPER_BIN;
    delete process.env.WHISPER_MODEL;
    delete process.env.WHISPER_MODEL_TW;
  }, 60_000);

  // ─── Silence and highlights ───────────────────────────────────────────────

  it.skipIf(!ffmpegOk)("suggests silence cuts without changing the project", async () => {
    const v = await newVideo(designer, [clipOf(videoAsset), clipOf(photoAsset, { out: 2 })], { subtitles: [{ id: "s1", start: 0.2, end: 0.9, text: "early" }, { id: "s2", start: 2.2, end: 2.8, text: "late" }] });
    const r = (await api(designer).post(`/videos/${v.id}/silence`, {}).expect(200)).body.data;
    expect(r.cuts).toHaveLength(1);
    expect(r.cuts[0].start).toBeGreaterThan(1.0);
    expect(r.cuts[0].start).toBeLessThan(1.3);
    expect(r.cuts[0].end).toBeGreaterThan(1.7);
    expect(r.cuts[0].end).toBeLessThan(2.1);
    expect(r.savedSeconds).toBeCloseTo(r.cuts[0].seconds, 2);
    expect(r.totalSeconds).toBe(5);
    expect(r.notes[0]).toMatch(/no sound of its own/);
    // The proposal splits the clip and moves the later subtitle; the photo is untouched.
    expect(r.proposal.clips).toHaveLength(3);
    expect(r.proposal.clips[2].assetId).toBe(photoAsset);
    expect(r.proposal.subtitles.find((s: { id: string }) => s.id === "s2").start).toBeLessThan(2.2);
    // Advisory: the saved video is exactly as it was.
    const after = (await api(designer).get(`/videos/${v.id}`)).body.data;
    expect(after.clips).toHaveLength(2);
    expect(after.subtitles).toHaveLength(2);
    expect((await audit("video.silence_checked", v.id)).length).toBe(1);
    // Only stretches this long count: nothing to cut.
    const tight = (await api(designer).post(`/videos/${v.id}/silence`, { minSeconds: 5 }).expect(200)).body.data;
    expect(tight.cuts).toHaveLength(0);
    expect(tight.proposal).toBeNull();
  }, 60_000);

  it.skipIf(!ffmpegOk)("suggests highlight moments from sound, within the length asked", async () => {
    const v = await newVideo(designer, [clipOf(videoAsset), clipOf(videoAsset)]);
    const r = (await api(designer).post(`/videos/${v.id}/highlights`, { seconds: 3 }).expect(200)).body.data;
    expect(r.basis).toEqual(["sound"]);
    expect(r.segments.length).toBeGreaterThan(0);
    const len = r.segments.reduce((n: number, s: { start: number; end: number }) => n + (s.end - s.start), 0);
    expect(len).toBeGreaterThan(2.2);
    expect(len).toBeLessThan(3.8);
    expect(r.resultSeconds).toBeCloseTo(len, 0);
    // Same input, same answer.
    const again = (await api(designer).post(`/videos/${v.id}/highlights`, { seconds: 3 }).expect(200)).body.data;
    expect(again.segments).toEqual(r.segments);
    // Never the quiet gap on its own: the picks have sound.
    for (const s of r.segments) expect(s.start > 1.1 && s.end < 1.9).toBe(false);
    expect((await api(designer).post(`/videos/${v.id}/highlights`, { seconds: 60 }).expect(422)).body.code).toBe("TOO_SHORT");
    expect((await api(designer).get(`/videos/${v.id}`)).body.data.clips).toHaveLength(2);
    expect((await audit("video.highlights_checked", v.id)).length).toBe(2);
  }, 60_000);

  // ─── Render ───────────────────────────────────────────────────────────────

  it.skipIf(!ffmpegOk)("renders each shape: queue, one at a time per video, output in the library, audit", async () => {
    const stored = [{ id: "s1", start: 0.3, end: 1.4, text: "Hello Akwaaba" }, { id: "s2", start: 1.6, end: 2.8, text: "Thank you all" }];
    const overlays = [{ id: "t1", kind: "text", start: 0.2, end: 2.5, x: 10, y: 10, w: 80, h: 15, text: "EVENT NAME", size: 8, color: "#ffffff", weight: 700, align: "center", bg: "#4c1f78", animIn: "fade" }, { id: "sh", kind: "shape", start: 0, end: 1, x: 0, y: 90, w: 100, h: 10, fill: "#ff7f0b" }];
    const v = await newVideo(designer, [clipOf(videoAsset), clipOf(photoAsset, { out: 2, kenBurns: true, transition: "slide" })], { subtitles: stored, overlays, intro: true, outro: true, subtitleStyle: { preset: "karaoke", size: 4.4, color: "#ffffff", bg: null, position: "bottom", uppercase: true, active: "#ff7f0b" } });
    const queued = (await api(designer).post(`/videos/${v.id}/render`, { aspects: ["9:16", "16:9"] }).expect(202)).body.data;
    expect(queued.map((r: { aspect: string; status: string }) => [r.aspect, r.status])).toEqual([["9:16", "queued"], ["16:9", "queued"]]);
    // One render of a video at a time.
    expect((await api(designer).post(`/videos/${v.id}/render`, { aspects: ["1:1"] }).expect(409)).body.code).toBe("RENDER_IN_PROGRESS");
    expect((await audit("video.render_requested", v.id)).length).toBe(1);
    // Editing the video while it waits doesn't change what gets rendered.
    await api(designer).patch(`/videos/${v.id}`, { overlays: [] }).expect(200);

    for (const r of queued) expect(await processRender(r.id)).toBe(true);
    expect(await processRender(queued[0].id)).toBe(false); // already done

    for (const r of queued) {
      const done = (await api(designer).get(`/video-renders/${r.id}`).expect(200)).body.data;
      expect(done).toMatchObject({ status: "done", progress: 100, error: null });
      expect(done.outputAssetId).toBeTruthy();
      assetIds.push(done.outputAssetId);
      const [asset] = await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.id, done.outputAssetId));
      expect(asset).toMatchObject({ kind: "video", mime: "video/mp4", aiTouched: false, consentStatus: "needs_consent" });
      const file = path.join(tmp, `out-${r.aspect.replace(":", "x")}.mp4`);
      writeFileSync(file, (await readBlob(asset.blobOriginal))!.data);
      const p = await probe(file);
      expect(p.hasAudio).toBe(true);
      expect([p.width, p.height]).toEqual(r.aspect === "9:16" ? [720, 1280] : [1280, 720]);
      expect(p.durationS).toBeGreaterThan(4.6);
      expect(p.durationS).toBeLessThan(5.6);
      expect(asset.blobPoster).toBeTruthy();
    }
    const list = (await api(designer).get(`/videos/${v.id}/renders`).expect(200)).body.data;
    expect(list).toHaveLength(2);
    expect((await api(designer).get("/video-renders").expect(200)).body.data.length).toBeGreaterThanOrEqual(2);
    expect((await audit("video.rendered", v.id)).length).toBe(2);
    // A volunteer outside this footage can't see them; the same team member can ask again now.
    await api(volunteer).get(`/video-renders/${queued[0].id}`).expect(404);
    expect((await api(designer2).post(`/videos/${v.id}/render`, { aspects: ["1:1"] }).expect(202)).body.data[0].status).toBe("queued");
  }, 180_000);

  it.skipIf(!ffmpegOk)("cancels a waiting render, and enforces the per-person and length limits", async () => {
    const v = await newVideo(designer2, [clipOf(videoAsset)]);
    const [r] = (await api(designer2).post(`/videos/${v.id}/render`, { aspects: ["1:1"] }).expect(202)).body.data;
    await api(designer).post(`/video-renders/${r.id}/cancel`).expect(403);
    expect((await api(designer2).post(`/video-renders/${r.id}/cancel`).expect(200)).body.data.status).toBe("cancelled");
    expect(await processRender(r.id)).toBe(false);
    await api(designer2).post(`/video-renders/${r.id}/cancel`).expect(409);
    expect((await audit("video.render_cancelled", v.id)).length).toBe(1);

    // designer2 already has one render waiting from the previous test.
    process.env.STUDIO_RENDER_PER_USER = "2";
    const w = await newVideo(designer2, [clipOf(videoAsset)]);
    const other = await newVideo(designer2, [clipOf(videoAsset)]);
    await api(designer2).post(`/videos/${w.id}/render`, { aspects: ["1:1"] }).expect(202);
    expect((await api(designer2).post(`/videos/${other.id}/render`, { aspects: ["1:1"] }).expect(429)).body.code).toBe("RENDER_QUEUE_FULL");
    delete process.env.STUDIO_RENDER_PER_USER;

    process.env.STUDIO_RENDER_MAX_SECONDS = "5";
    const fresh = await newVideo(designer, [clipOf(videoAsset), clipOf(videoAsset)]);
    expect((await api(designer).post(`/videos/${fresh.id}/render`, { aspects: ["16:9"] }).expect(422)).body.code).toBe("TOO_LONG");
    delete process.env.STUDIO_RENDER_MAX_SECONDS;
    // Nothing queued by a refused request.
    expect(await dbClient.db.select().from(StudioRenderJobs).where(eq(StudioRenderJobs.videoId, fresh.id))).toHaveLength(0);
  }, 60_000);

  it("says plainly when FFmpeg isn't installed (503) and doesn't queue anything", async () => {
    process.env.FFMPEG_PATH = path.join(tmp, "no-such-ffmpeg");
    const v = await newVideo(designer, [clipOf(randomUUID())]);
    for (const [url, body] of [[`/videos/${v.id}/silence`, {}], [`/videos/${v.id}/highlights`, { seconds: 3 }], [`/videos/${v.id}/render`, { aspects: ["16:9"] }]] as const) {
      expect((await api(designer).post(url, body).expect(503)).body.code).toBe("FFMPEG_NOT_SET_UP");
    }
    expect((await api(designer).get("/video-tools/status")).body.data.ffmpeg).toBe(false);
    expect(await dbClient.db.select().from(StudioRenderJobs).where(eq(StudioRenderJobs.videoId, v.id))).toHaveLength(0);
    delete process.env.FFMPEG_PATH;
  });
});
