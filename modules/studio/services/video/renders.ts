/**
 * Asking for server renders and following them. One render row per shape (9:16, 1:1, 16:9). The row keeps
 * a snapshot of the edit document, so editing the video afterwards doesn't change a render that is waiting.
 * Limits: one render of a project at a time, a few per person, and the per-render limits in config.ts.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import jobDispatcher from "@/configs/jobs/dispatcher";
import { ApiError } from "@/shared/types";
import { recordAuditEvent } from "@/modules/core/public";
import { StudioAssets, StudioRenderJobs, StudioVideoProjects } from "../../db/schema";
import type { Caller } from "../creative/access";
import { parseBody } from "../creative/validate";
import { videoConfig } from "./config";
import { requireFfmpeg } from "./exec";
import { loadProject } from "./project";
import { assertRenderable } from "./render/run";
import { RENDER_QUEUE } from "./queues";

type Row = typeof StudioRenderJobs.$inferSelect;
export interface RenderDto {
  id: string;
  videoId: string;
  aspect: "9:16" | "1:1" | "16:9";
  quality: "720" | "1080";
  status: Row["status"];
  progress: number;
  error: string | null;
  notes: string[];
  outputAssetId: string | null;
  durationS: number | null;
  at: string;
}
const toDto = (r: Row): RenderDto => ({ id: r.id, videoId: r.videoId, aspect: r.aspect, quality: r.quality, status: r.status, progress: r.progress, error: r.error, notes: r.notes, outputAssetId: r.outputAssetId, durationS: r.durationS == null ? null : Number(r.durationS), at: r.createdAt.toISOString() });

const Body = z.object({
  aspects: z.array(z.enum(["9:16", "1:1", "16:9"])).min(1, "Choose at least one shape").max(3),
  quality: z.enum(["720", "1080"]).default("720"),
});

/** Hands a render to the job queue. The sweeper (jobs.ts) picks up any row this misses, so a queue hiccup never loses a render. */
export async function dispatchRender(id: string): Promise<void> {
  try {
    await jobDispatcher.client.send(RENDER_QUEUE, { renderId: id }, { singletonKey: id, retryLimit: 0, expireInSeconds: Math.ceil(videoConfig.renderTimeoutMs() / 1000) + 300 });
  } catch (err) {
    logger.warn({ err, renderId: id }, "Studio render not queued yet; the sweeper will start it");
  }
}

export async function requestRenders(c: Caller, videoId: string, input: unknown): Promise<RenderDto[]> {
  const { aspects: asked, quality } = parseBody(Body, input);
  const aspects = [...new Set(asked)];
  const project = await loadProject(c, videoId);
  const total = assertRenderable(project.doc);
  await requireFfmpeg();
  const ids = [...new Set(project.doc.clips.map((x) => x.assetId))];
  const found = await dbClient.db.select({ id: StudioAssets.id }).from(StudioAssets).where(inArray(StudioAssets.id, ids));
  if (found.length !== ids.length) throw new ApiError("A clip in this video is no longer in the library.", 422, "ASSET_MISSING");

  const rows = await dbClient.db.transaction(async (tx) => {
    // Serialise requests for the same video.
    await tx.select({ id: StudioVideoProjects.id }).from(StudioVideoProjects).where(eq(StudioVideoProjects.id, videoId)).for("update");
    const active = await tx.select({ id: StudioRenderJobs.id }).from(StudioRenderJobs).where(and(eq(StudioRenderJobs.videoId, videoId), inArray(StudioRenderJobs.status, ["queued", "running"])));
    if (active.length) throw new ApiError("This video is already being rendered. Wait for it to finish (or cancel it).", 409, "RENDER_IN_PROGRESS");
    const [{ mine }] = await tx.select({ mine: sql<number>`count(*)::int` }).from(StudioRenderJobs).where(and(eq(StudioRenderJobs.requestedBy, c.userId), inArray(StudioRenderJobs.status, ["queued", "running"])));
    if (mine + aspects.length > videoConfig.renderPerUser()) throw new ApiError(`You can have up to ${videoConfig.renderPerUser()} renders waiting at once. Wait for some to finish.`, 429, "RENDER_QUEUE_FULL");
    const created = await tx
      .insert(StudioRenderJobs)
      .values(aspects.map((aspect) => ({ videoId, aspect, quality, title: project.title, doc: project.doc as unknown as Record<string, unknown>, contentHash: project.contentHash, requestedBy: c.userId })))
      .returning();
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "video.render_requested", resource: { type: "video", id: videoId }, metadata: { aspects, quality, seconds: Math.round(total), renderIds: created.map((r) => r.id) }, request: c.request });
    return created;
  });
  for (const r of rows) await dispatchRender(r.id);
  return rows.map(toDto);
}

export async function rendersOf(c: Caller, videoId: string): Promise<RenderDto[]> {
  await loadProject(c, videoId, true);
  return (await dbClient.db.select().from(StudioRenderJobs).where(eq(StudioRenderJobs.videoId, videoId)).orderBy(desc(StudioRenderJobs.createdAt)).limit(50)).map(toDto);
}

/** Recent renders across videos: everyone's for the team, only their own for volunteers. */
export async function recentRenders(c: Caller): Promise<RenderDto[]> {
  c.need("studio.library.read");
  const where = c.scoped ? eq(StudioRenderJobs.requestedBy, c.userId) : undefined;
  return (await dbClient.db.select().from(StudioRenderJobs).where(where).orderBy(desc(StudioRenderJobs.createdAt)).limit(200)).map(toDto);
}

async function ownRow(c: Caller, id: string, read = false): Promise<Row> {
  const [r] = await dbClient.db.select().from(StudioRenderJobs).where(eq(StudioRenderJobs.id, id));
  if (!r) throw new ApiError("Not found", 404);
  await loadProject(c, r.videoId, read);
  return r;
}

export async function getRender(c: Caller, id: string): Promise<RenderDto> {
  return toDto(await ownRow(c, id, true));
}

export async function cancelRender(c: Caller, id: string): Promise<RenderDto> {
  const r = await ownRow(c, id);
  if (r.requestedBy !== c.userId && !c.isLead) throw new ApiError("Only the person who asked for it, or the comms lead, can cancel it", 403);
  if (r.status !== "queued" && r.status !== "running") throw new ApiError("That render has already finished.", 409, "NOT_ACTIVE");
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx.update(StudioRenderJobs).set({ status: "cancelled", error: "Cancelled", finishedAt: new Date() }).where(and(eq(StudioRenderJobs.id, id), inArray(StudioRenderJobs.status, ["queued", "running"]))).returning();
    if (!row) throw new ApiError("That render has already finished.", 409, "NOT_ACTIVE");
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "video.render_cancelled", resource: { type: "video", id: r.videoId }, metadata: { renderId: id }, request: c.request });
    return toDto(row);
  });
}
