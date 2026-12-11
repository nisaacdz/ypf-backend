/**
 * Runs one queued render: claims it, renders in a private temp folder, stores the MP4 as a blob and a
 * library video (marked AI-touched only if an AI voice is in it; consent status is the most restrictive of
 * the clips'), and records the result. Failures are saved as a plain message; the technical detail goes to the log.
 */
import { readFile } from "fs/promises";
import { createHash } from "crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, systemActor } from "@/modules/core/public";
import { StudioAssets, StudioRenderJobs } from "../../db/schema";
import { VideoDoc } from "../creative/validate";
import { existingBySha, insertAsset } from "../library/ingest";
import { videoConfig } from "./config";
import { ToolError, run } from "./exec";
import { probe } from "./probe";
import { worstStatus, type SourceFile } from "./project";
import { renderDocument } from "./render/run";
import { withWorkDir, type WorkDir } from "./workdir";

const actor = systemActor("studio-video");

async function poster(work: WorkDir, video: string, at: number): Promise<Buffer | null> {
  const out = work.file("poster.jpg");
  try {
    await run(videoConfig.ffmpeg(), ["-y", "-hide_banner", "-nostdin", "-ss", String(Math.max(0, Math.round(at * 10) / 10)), "-i", video, "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", out], { timeoutMs: 60_000 });
    return await readFile(out);
  } catch {
    return null;
  }
}

/** The chapter or project every clip belongs to, so the render sits where its footage does (global when they differ). */
function placeOf(sources: SourceFile[]): { chapterId: string | null; projectId: string | null } {
  const one = <K extends "chapterId" | "projectId">(k: K) => (sources.length && sources.every((s) => s[k] && s[k] === sources[0][k]) ? sources[0][k] : null);
  return { chapterId: one("chapterId"), projectId: one("projectId") };
}

const plainError = (e: unknown): string => {
  if (e instanceof ApiError) return e.message;
  if (e instanceof ToolError) return e.message.includes("too long") ? "The render took too long and was stopped. Try a shorter video or 720p." : e.message === "Cancelled" ? "Cancelled" : "The video couldn't be made. Check the clips play, then try again.";
  return "The video couldn't be made. Try again, or use the browser export.";
};

/** Claims and runs a queued render. Returns false when there was nothing to do (already taken or cancelled). */
export async function processRender(id: string): Promise<boolean> {
  const [job] = await dbClient.db
    .update(StudioRenderJobs)
    .set({ status: "running", startedAt: new Date(), progress: 1, attempts: sql`${StudioRenderJobs.attempts} + 1` })
    .where(and(eq(StudioRenderJobs.id, id), eq(StudioRenderJobs.status, "queued")))
    .returning();
  if (!job) return false;
  let last = 0;
  const cancelled = async () => (await dbClient.db.select({ s: StudioRenderJobs.status }).from(StudioRenderJobs).where(eq(StudioRenderJobs.id, id)))[0]?.s === "cancelled";
  try {
    const doc = VideoDoc.parse(job.doc);
    await withWorkDir(async (work) => {
      const r = await renderDocument(work, doc, job.aspect, job.quality, {
        isCancelled: cancelled,
        onProgress: (p) => {
          if (p <= last) return;
          last = p;
          void dbClient.db.update(StudioRenderJobs).set({ progress: p }).where(and(eq(StudioRenderJobs.id, id), eq(StudioRenderJobs.status, "running"))).catch(() => undefined);
        },
      });
      const bytes = await readFile(r.path);
      const probed = await probe(r.path);
      const posterJpg = await poster(work, r.path, Math.min(1, r.durationS / 2));
      const sha = createHash("sha256").update(bytes).digest("hex");
      const place = placeOf(r.sources);
      const status = worstStatus(r.sources.map((s) => s.consentStatus));
      await dbClient.db.transaction(async (tx) => {
        const [still] = await tx.select({ s: StudioRenderJobs.status }).from(StudioRenderJobs).where(eq(StudioRenderJobs.id, id)).for("update");
        if (still?.s !== "running") return; // cancelled while finishing
        const dup = await existingBySha(sha);
        const asset =
          dup ??
          (await insertAsset(
            tx,
            { kind: "video", stored: bytes, poster: posterJpg, sha256: sha, width: probed.width, height: probed.height, durationMs: Math.round((probed.durationS || r.durationS) * 1000) },
            { title: `${job.title} (${job.aspect})`.slice(0, 200), takenAt: new Date(), credit: "", uploadedBy: job.requestedBy, event: null, chapterId: place.chapterId, projectId: place.projectId },
          ));
        if (!dup) await tx.update(StudioAssets).set({ consentStatus: status as "clear", aiTouched: r.aiVoice, facesChecked: false }).where(eq(StudioAssets.id, asset.id));
        await tx.update(StudioRenderJobs).set({ status: "done", progress: 100, outputAssetId: asset.id, outputBytes: bytes.length, durationS: r.durationS.toFixed(2), notes: r.notes, aiVoice: r.aiVoice, finishedAt: new Date(), error: null }).where(eq(StudioRenderJobs.id, id));
        await recordAuditEvent(tx, { actor, module: "studio", action: "video.rendered", resource: { type: "video", id: job.videoId }, metadata: { renderId: id, aspect: job.aspect, quality: job.quality, assetId: asset.id, bytes: bytes.length, aiVoice: r.aiVoice, notes: r.notes.length, requestedBy: job.requestedBy } });
      });
    });
  } catch (err) {
    const message = plainError(err);
    if (message !== "Cancelled") logger.error({ err, renderId: id }, "Studio render failed");
    await dbClient.db.transaction(async (tx) => {
      const [row] = await tx.update(StudioRenderJobs).set({ status: message === "Cancelled" ? "cancelled" : "failed", error: message, finishedAt: new Date() }).where(and(eq(StudioRenderJobs.id, id), eq(StudioRenderJobs.status, "running"))).returning();
      if (row && message !== "Cancelled") await recordAuditEvent(tx, { actor, module: "studio", action: "video.render_failed", resource: { type: "video", id: job.videoId }, metadata: { renderId: id, aspect: job.aspect, reason: message } });
    });
  }
  return true;
}

/** Starts anything left waiting (a missed queue message) and fails renders that were running when the server stopped. Returns how many it started. */
export async function sweepRenders(): Promise<number> {
  const stale = new Date(Date.now() - videoConfig.renderTimeoutMs() - 5 * 60_000);
  await dbClient.db.update(StudioRenderJobs).set({ status: "failed", error: "The server restarted while this was being made. Try again.", finishedAt: new Date() }).where(and(eq(StudioRenderJobs.status, "running"), lt(StudioRenderJobs.startedAt, stale)));
  const waiting = await dbClient.db.select({ id: StudioRenderJobs.id }).from(StudioRenderJobs).where(and(eq(StudioRenderJobs.status, "queued"), lt(StudioRenderJobs.createdAt, new Date(Date.now() - 60_000)))).limit(5);
  for (const w of waiting) await processRender(w.id);
  return waiting.length;
}
