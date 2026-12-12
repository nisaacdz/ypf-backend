/**
 * Subtitles from speech. The sound of the timeline is cut from the video's clips, read by the
 * configured engine (whisper.cpp), and stored as a transcript. Times are timeline seconds, so the
 * lines drop straight onto the subtitle track. Nothing is invented: no engine, no text (503).
 * The person's screen saves the lines into the project, which is what makes them part of the video.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent } from "@/modules/core/public";
import { StudioTranscripts, StudioVideoProjects } from "../../db/schema";
import type { Caller } from "../creative/access";
import { parseBody } from "../creative/validate";
import { videoConfig } from "./config";
import { requireFfmpeg } from "./exec";
import { materialiseAssets, loadProject, timelineHash } from "./project";
import { subtitleLines, type SubtitleLine } from "./subtitleLines";
import { buildTimelineAudio } from "./timelineAudio";
import { totalLength } from "./timeline";
import { transcriber } from "./transcribe";
import { withWorkDir } from "./workdir";

const Body = z.object({ language: z.enum(["en", "tw"]).default("en") });

export interface TranscriptResult {
  transcriptId: string;
  language: "en" | "tw";
  engine: string;
  model: string;
  reviewNeeded: boolean;
  durationS: number;
  subtitles: SubtitleLine[];
}

/** One speech job at a time on this server (it keeps the CPU for people editing), and one per video. */
const running = new Set<string>();
const GLOBAL = "*";

export async function transcribeVideo(c: Caller, id: string, input: unknown): Promise<TranscriptResult> {
  const { language } = parseBody(Body, input);
  const project = await loadProject(c, id);
  const engine = transcriber();
  const supported = engine.supports(language);
  if (!supported.ok) throw new ApiError(supported.reason, 422, "LANGUAGE_NOT_SUPPORTED");
  await requireFfmpeg();
  const total = totalLength(project.doc.clips);
  if (!project.doc.clips.length) throw new ApiError("There are no clips yet.", 422, "NO_CLIPS");
  if (total > videoConfig.transcribeMaxS()) throw new ApiError(`Subtitles can be made for up to ${Math.round(videoConfig.transcribeMaxS() / 60)} minutes at a time. This video is ${Math.ceil(total / 60)} minutes.`, 422, "TOO_LONG");
  if (running.has(GLOBAL) || running.has(id)) throw new ApiError("Another video is having its speech read right now. Try again in a minute.", 429, "BUSY");
  running.add(GLOBAL);
  running.add(id);
  try {
    const out = await withWorkDir(async (work) => {
      const sources = await materialiseAssets(work, project.doc.clips.map((x) => x.assetId));
      const audio = await buildTimelineAudio(work, project.doc.clips, sources);
      return engine.transcribe({ wavPath: audio.path, language, workDir: work.dir, durationS: total });
    });
    const clip = (n: number) => Math.min(total, Math.max(0, n));
    const words = out.words.map((w) => ({ ...w, start: clip(w.start), end: clip(w.end) }));
    const segments = out.segments.map((s) => ({ ...s, start: clip(s.start), end: clip(s.end) }));
    const subtitles = subtitleLines(words, segments, total);
    if (!subtitles.length) throw new ApiError("No speech was found in this video. If people do speak, check the sound is on in the clips.", 422, "NO_SPEECH");
    return await dbClient.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(StudioTranscripts)
        .values({ videoId: id, language, engine: engine.name, model: out.model, durationS: total.toFixed(2), text: segments.map((s) => s.text).join(" "), segments, words, reviewNeeded: supported.reviewNeeded, timelineHash: timelineHash(project.doc), createdBy: c.userId })
        .returning();
      await tx
        .update(StudioVideoProjects)
        .set({ aiUsed: sql`(SELECT array_agg(DISTINCT x) FROM unnest(${StudioVideoProjects.aiUsed} || ARRAY['studio.transcribe']::text[]) AS x)`, aiTouched: true })
        .where(eq(StudioVideoProjects.id, id));
      await recordAuditEvent(tx, {
        actor: c.actor,
        module: "studio",
        action: "video.transcribed",
        resource: { type: "video", id },
        metadata: { transcriptId: row.id, language, engine: engine.name, model: out.model, seconds: Math.round(total), lines: subtitles.length, reviewNeeded: supported.reviewNeeded },
        request: c.request,
      });
      return { transcriptId: row.id, language, engine: engine.name, model: out.model, reviewNeeded: supported.reviewNeeded, durationS: Math.round(total * 100) / 100, subtitles };
    });
  } finally {
    running.delete(GLOBAL);
    running.delete(id);
  }
}

/** The newest transcript of a video (words included), if any. */
export async function latestTranscript(c: Caller, id: string) {
  await loadProject(c, id, true);
  const [row] = await dbClient.db.select().from(StudioTranscripts).where(eq(StudioTranscripts.videoId, id)).orderBy(desc(StudioTranscripts.createdAt)).limit(1);
  return row ? { id: row.id, language: row.language, engine: row.engine, model: row.model, reviewNeeded: row.reviewNeeded, timelineHash: row.timelineHash, text: row.text, segments: row.segments, createdAt: row.createdAt.toISOString() } : null;
}

/** Word times from the newest transcript made from the same clips, or null. */
export async function wordsForTimeline(id: string, hash: string): Promise<{ start: number; end: number }[] | null> {
  const [row] = await dbClient.db.select({ words: StudioTranscripts.words }).from(StudioTranscripts).where(and(eq(StudioTranscripts.videoId, id), eq(StudioTranscripts.timelineHash, hash))).orderBy(desc(StudioTranscripts.createdAt)).limit(1);
  return row?.words ?? null;
}
