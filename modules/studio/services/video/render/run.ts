/**
 * Renders an edit document to an MP4 with FFmpeg, inside the caller's private work folder.
 * Everything FFmpeg is told comes from numbers we format ourselves and file names we generate;
 * text, subtitles and pictures from the document are drawn to PNGs first (see raster.ts).
 */
import { stat } from "fs/promises";
import { ApiError } from "@/shared/types";
import type { VideoDocT } from "../../creative/validate";
import { videoConfig } from "../config";
import { runFfmpegWithProgress } from "../exec";
import { n } from "../ffutil";
import { probe, type Probe } from "../probe";
import { materialiseAssets, type SourceFile } from "../project";
import { totalLength } from "../timeline";
import type { WorkDir } from "../workdir";
import { buildSound } from "./audio";
import { buildCards } from "./cards";
import { buildPicture } from "./clips";
import { FPS, SIZES, type Aspect, type Quality, type RenderCtx } from "./context";
import { buildOverlays } from "./overlays";
import { buildSubtitles } from "./subtitles";

export const MAX_RENDER_CLIPS = 100;
/** Library files are capped at 150 MB (services/blobs.ts), and a render ends up in the library. */
export const OUTPUT_CAP_MB = 150;
const MAX_GRAPH_CHARS = 110_000;

/** Checks a document can be rendered at all; throws the message the person should read. */
export function assertRenderable(doc: VideoDocT): number {
  if (!doc.clips.length) throw new ApiError("There are no clips to render.", 422, "NO_CLIPS");
  if (doc.clips.length > MAX_RENDER_CLIPS) throw new ApiError(`A render can have up to ${MAX_RENDER_CLIPS} clips.`, 422, "TOO_MANY_CLIPS");
  const total = totalLength(doc.clips);
  if (total > videoConfig.renderMaxS()) throw new ApiError(`Server renders can be up to ${Math.round(videoConfig.renderMaxS() / 60)} minutes. This video is ${Math.ceil(total / 60)} minutes.`, 422, "TOO_LONG");
  return total;
}

export interface Rendered {
  path: string;
  durationS: number;
  notes: string[];
  aiVoice: boolean;
  sources: SourceFile[];
}

export async function renderDocument(work: WorkDir, doc: VideoDocT, aspect: Aspect, quality: Quality, hooks: { onProgress: (percent: number) => void; isCancelled?: () => Promise<boolean> }): Promise<Rendered> {
  const total = assertRenderable(doc);
  const [W, H] = SIZES[aspect][quality];
  const sources = await materialiseAssets(work, doc.clips.map((c) => c.assetId));
  const probes = new Map<string, Probe>();
  for (const s of sources.values()) if (s.kind === "video") probes.set(s.assetId, await probe(s.path));
  const ctx: RenderCtx = { W, H, total, doc, work, sources, probes, inputs: [], notes: new Set(), aiVoice: false, files: 0 };

  const picture = buildPicture(ctx);
  const sound = await buildSound(ctx, picture.clipInputs);
  const overlays = await buildOverlays(ctx, picture.label);
  const subs = await buildSubtitles(ctx, overlays.label);
  const cards = await buildCards(ctx, subs.label);
  const graph = [...picture.filters, ...sound.filters, ...overlays.filters, ...subs.filters, ...cards.filters, `[${cards.label}]format=yuv420p[vout]`].join(";");
  if (graph.length > MAX_GRAPH_CHARS) throw new ApiError("This edit has too many pieces for a server render. Try fewer clips or layers.", 422, "TOO_COMPLEX");

  const out = work.file("out.mp4");
  const cap = Math.min(videoConfig.renderMaxMb(), OUTPUT_CAP_MB) * 1024 * 1024;
  const args = [
    "-y",
    ...ctx.inputs.flat(),
    "-filter_complex", graph,
    "-map", "[vout]", "-map", `[${sound.label}]`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-r", String(FPS), "-g", String(FPS * 2),
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart", "-threads", String(videoConfig.renderThreads()),
    "-t", n(total), "-fs", String(cap),
    out,
  ];
  await runFfmpegWithProgress(args, { timeoutMs: videoConfig.renderTimeoutMs(), cwd: work.dir, isCancelled: hooks.isCancelled, onProgress: (s) => hooks.onProgress(Math.min(99, Math.round((s / total) * 100))) });
  const size = (await stat(out)).size;
  if (size >= cap) throw new ApiError(`The finished video would be bigger than ${Math.min(videoConfig.renderMaxMb(), OUTPUT_CAP_MB)} MB. Try a shorter video or 720p.`, 422, "TOO_LARGE");
  return { path: out, durationS: total, notes: [...ctx.notes], aiVoice: ctx.aiVoice, sources: [...sources.values()] };
}
