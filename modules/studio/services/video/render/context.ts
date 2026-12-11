/** What every render step shares: the size, the inputs FFmpeg will be given, and the things we couldn't do. */
import { readFile } from "fs/promises";
import path from "path";
import { eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioCreativeMedia } from "../../../db/schema";
import type { VideoDocT } from "../../creative/validate";
import { videoConfig } from "../config";
import type { Probe } from "../probe";
import { blobFile, materialiseAssets, type SourceFile } from "../project";
import type { WorkDir } from "../workdir";

export type Aspect = "9:16" | "1:1" | "16:9";
export type Quality = "720" | "1080";
export const FPS = 30;

export const SIZES: Record<Aspect, Record<Quality, [number, number]>> = {
  "16:9": { "720": [1280, 720], "1080": [1920, 1080] },
  "9:16": { "720": [720, 1280], "1080": [1080, 1920] },
  "1:1": { "720": [720, 720], "1080": [1080, 1080] },
};

export interface RenderCtx {
  W: number;
  H: number;
  total: number;
  doc: VideoDocT;
  work: WorkDir;
  sources: Map<string, SourceFile>;
  probes: Map<string, Probe>;
  /** Argument groups for each `-i`, in order; the index in this list is the input number. */
  inputs: string[][];
  notes: Set<string>;
  /** Set when a track made by an AI voice is in the picture (the output is then labelled). */
  aiVoice: boolean;
  files: number;
}

export function addInput(ctx: RenderCtx, args: string[]): number {
  ctx.inputs.push(args);
  return ctx.inputs.length - 1;
}
export const note = (ctx: RenderCtx, message: string): void => void ctx.notes.add(message);
export const nextName = (ctx: RenderCtx, ext: string): string => `f${ctx.files++}.${ext}`;

const MEDIA = /^studio-media:([0-9a-f-]{36})$/i;

/** Bytes behind a picture reference in the edit document: a library photo, or something uploaded with the design. */
export async function pictureBytes(ctx: RenderCtx, ref: { src?: string; assetId?: string | null }): Promise<Buffer | null> {
  if (ref.assetId && /^[0-9a-f-]{36}$/i.test(ref.assetId)) {
    const m = await materialiseAssets(ctx.work, [ref.assetId], `ov${ctx.files++}-`).catch(() => null);
    const s = m?.get(ref.assetId);
    return s && s.kind !== "video" ? readFile(s.path) : null;
  }
  const id = MEDIA.exec(ref.src ?? "")?.[1];
  if (!id) return null;
  const [row] = await dbClient.db.select().from(StudioCreativeMedia).where(eq(StudioCreativeMedia.id, id));
  if (!row || row.kind !== "image") return null;
  const f = await blobFile(ctx.work, `pic${ctx.files++}`, row.blobId);
  return f ? readFile(f.path) : null;
}

/** A sound file for a track: something uploaded with the video, or one of the licensed music files when STUDIO_MUSIC_DIR is set. */
export async function soundFile(ctx: RenderCtx, src: string): Promise<string | null> {
  const id = MEDIA.exec(src)?.[1];
  if (id) {
    const [row] = await dbClient.db.select().from(StudioCreativeMedia).where(eq(StudioCreativeMedia.id, id));
    if (!row || row.kind !== "audio") return null;
    return (await blobFile(ctx.work, `snd${ctx.files++}`, row.blobId))?.path ?? null;
  }
  const dir = videoConfig.musicDir();
  const m = /^\/media\/music\/([A-Za-z0-9._-]+\.(mp3|m4a|wav))$/.exec(src);
  if (dir && m) {
    const p = path.join(dir, m[1]);
    return readFile(p).then(() => p, () => null);
  }
  return null;
}
