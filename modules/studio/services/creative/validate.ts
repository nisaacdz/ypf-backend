/** What the creative area accepts: scenes, edit documents and brand kits. Unknown extra keys are kept (the editors add their own). */
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { assertNoBlockedAi } from "./blocked";
import { assertJsonBudget } from "./json";
import { isHex, sizeOf } from "./formats";

const short = (max: number) => z.string().trim().min(1).max(max);
const num = z.number().finite().min(-1000).max(1000);

export const SceneEl = z.looseObject({
  id: short(80),
  type: z.enum(["rect", "text", "image", "logo", "icon"]),
  x: num,
  y: num,
  w: num,
  h: num,
  locked: z.boolean().optional(),
  slot: z.string().max(60).optional(),
  fill: z.string().max(80).optional(),
  text: z.string().max(5000).optional(),
  color: z.string().max(80).optional(),
  size: z.number().finite().min(0).max(200).optional(),
  assetId: z.string().max(80).nullable().optional(),
  src: z.string().max(4000).optional(),
  fontFamily: z.string().max(120).optional(),
});
export type SceneElT = z.infer<typeof SceneEl>;

const Scene = z.array(SceneEl).max(300);
export const Variant = z.object({
  format: z.string().max(40).refine((f) => sizeOf(f) !== null, "Unknown size"),
  scene: Scene,
  pages: z.array(Scene).max(30).optional(),
});
export const Variants = z.array(Variant).min(1).max(12).refine((v) => new Set(v.map((x) => x.format)).size === v.length, "Each size can appear once");

export const ChannelCopy = z.object({
  platform: z.enum(["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "whatsapp"]),
  caption: z.string().max(5000),
  hashtags: z.array(z.string().trim().max(60)).max(30),
  altText: z.string().max(1500),
});

export const BrandKitBody = z.object({
  colors: z.array(z.object({ name: short(60), hex: z.string().refine(isHex, "Every colour needs a hex code like #4c1f78") })).min(2).max(40),
  fonts: z.array(z.object({ role: short(60), family: short(80) })).max(10),
  tone: short(2000),
  banned: z.array(z.string().trim().max(80)).max(200),
});
export type BrandKitT = z.infer<typeof BrandKitBody>;

// ── Video ───────────────────────────────────────────────────────────────
const t = z.number().finite().min(-100000).max(100000);
const Clip = z.looseObject({ id: short(80), assetId: short(80), in: t, out: t, speed: z.number().min(0.1).max(10).optional(), volume: z.number().min(0).max(2).optional() });
const Overlay = z.looseObject({ id: short(80), kind: z.enum(["text", "image", "video", "shape", "logo", "sticker"]), start: t, end: t, x: num, y: num, w: num, h: num, text: z.string().max(5000).optional(), src: z.string().max(4000).optional() });
const AudioTrack = z.looseObject({
  id: short(80),
  name: z.string().max(200),
  src: z.string().max(4000),
  kind: z.enum(["music", "voice", "sfx", "tts"]),
  start: t,
  in: t,
  out: t,
  duration: t,
  volume: z.number().min(0).max(2),
  licensed: z.boolean(),
  text: z.string().max(3000).optional(),
  voice: z.string().max(80).optional(),
});
const Subtitle = z.object({ id: short(80), start: t, end: t, text: z.string().max(1000) });
const Marker = z.object({ id: short(80), t, label: z.string().max(80), color: z.string().max(20) });
const Aspect = z.enum(["9:16", "1:1", "16:9"]);

/** The edit document of a video project (everything but its title and server-set fields). */
export const VideoDoc = z.object({
  clips: z.array(Clip).max(500),
  subtitles: z.array(Subtitle).max(5000),
  subtitleLanguage: z.enum(["en", "tw"]),
  burnSubtitles: z.boolean(),
  intro: z.boolean(),
  outro: z.boolean(),
  lowerThird: z.object({ name: z.string().max(120), role: z.string().max(120), at: t }).nullable(),
  music: z.string().max(80).nullable(),
  reframe: z.object({ "9:16": z.boolean(), "1:1": z.boolean() }),
  aspect: Aspect,
  overlays: z.array(Overlay).max(500),
  audio: z.array(AudioTrack).max(60),
  subtitleStyle: z.looseObject({ preset: z.enum(["classic", "bold", "box", "highlight", "karaoke"]), size: z.number().min(0).max(30), color: z.string().max(40) }),
  canvasBg: z.string().max(40),
  markers: z.array(Marker).max(300).default([]),
});
export type VideoDocT = z.infer<typeof VideoDoc>;

export const VideoTemplateDoc = z.object({
  aspect: Aspect,
  overlays: z.array(Overlay).max(100),
  subtitleStyle: z.looseObject({ preset: z.enum(["classic", "bold", "box", "highlight", "karaoke"]) }),
  transition: z.string().max(20),
  filter: z.string().max(60).nullable(),
  intro: z.boolean(),
  outro: z.boolean(),
  audio: z.array(AudioTrack).max(20),
});

/** Parses with a friendly message; the whole thing is also size-capped. */
export function parseDoc<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  assertJsonBudget(value, what);
  assertNoBlockedAi(value, what);
  const r = schema.safeParse(value);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new ApiError(`${what} isn't valid${i ? ` (${i.path.join(".") || "root"}: ${i.message})` : ""}.`, 422, "INVALID_DOC");
  }
  return r.data;
}

/** Parses a request body with the first problem as the message (422), so a bad value never becomes a 500. */
export function parseBody<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new ApiError(r.error.issues[0]?.message ?? "That isn't valid.", 422, "INVALID");
  return r.data;
}
