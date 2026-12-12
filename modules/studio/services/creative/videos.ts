/**
 * Video projects: the edit document (clips, overlays, audio, subtitles, styles) stored as validated
 * JSON, and reusable video templates. This area edits and stores; it does not transcribe, cut or
 * render (those need a speech-to-text provider and an FFmpeg worker, see the hand-over note).
 * The in-browser export keeps working because it needs only the saved document.
 *
 * The AI labels on a video are worked out from what is in it (an AI voice, AI clean-up) every time
 * it is saved, so they can't be dropped by editing.
 */
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent } from "@/modules/core/public";
import { StudioVideoProjects, StudioVideoTemplates } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import type { Caller } from "./access";
import { announceEdit, assetsInScope, isInLivePost } from "./hooks";
import { hashOf } from "./json";
import { parseBody, parseDoc, VideoDoc, VideoTemplateDoc, type VideoDocT } from "./validate";

type Row = typeof StudioVideoProjects.$inferSelect;
export interface VideoDto extends Omit<VideoDocT, "markers"> {
  id: string;
  title: string;
  markers: VideoDocT["markers"];
  campaign: string | null;
  requestId: string | null;
  renders: never[];
  ownerId: string;
  updatedAt: string;
  aiUsed: string[];
}

const toDto = (r: Row): VideoDto => ({ ...(r.doc as unknown as VideoDocT), id: r.id, title: r.title, campaign: r.campaign, requestId: r.requestId, renders: [], ownerId: r.ownerId, updatedAt: r.updatedAt.toISOString(), aiUsed: r.aiUsed });

/** Labels for AI that is part of the edit itself. */
function aiLabelsOf(doc: VideoDocT): string[] {
  const out: string[] = [];
  if (doc.audio.some((a) => a.kind === "tts")) out.push("studio.tts");
  if (doc.clips.some((c) => c.stabilise === true || c.denoise === true)) out.push("studio.cleanup");
  return out;
}

export const videoVersionHash = (v: { title: string; doc: unknown }): string => hashOf({ title: v.title, doc: v.doc });
const clipAssets = (doc: VideoDocT) => [...new Set(doc.clips.map((c) => c.assetId))];

export async function videoVisibleTo(c: Caller, r: Row): Promise<boolean> {
  if (!c.scoped || r.ownerId === c.userId) return true;
  const ids = clipAssets(r.doc as unknown as VideoDocT);
  return ids.length > 0 && (await assetsInScope(c.userId, ids));
}

async function load(id: string): Promise<Row> {
  const [r] = await dbClient.db.select().from(StudioVideoProjects).where(eq(StudioVideoProjects.id, id));
  if (!r) throw new ApiError("Not found", 404);
  return r;
}

export async function listVideos(c: Caller): Promise<VideoDto[]> {
  c.need(P.LIBRARY_READ);
  const rows = await dbClient.db.select().from(StudioVideoProjects).orderBy(desc(StudioVideoProjects.updatedAt));
  const out: VideoDto[] = [];
  for (const r of rows) if (await videoVisibleTo(c, r)) out.push(toDto(r));
  return out;
}

export async function getVideo(c: Caller, id: string): Promise<VideoDto> {
  c.need(P.LIBRARY_READ);
  const r = await load(id);
  if (!(await videoVisibleTo(c, r))) throw new ApiError("Not found", 404);
  return toDto(r);
}

const Create = z.object({ title: z.string().trim().max(120).default(""), doc: z.unknown(), requestId: z.uuid().nullable().optional(), campaign: z.string().trim().max(120).nullable().optional() });

export async function createVideo(c: Caller, input: unknown, madeWith?: { ai: string[]; source: string }): Promise<VideoDto> {
  c.need(P.EDIT);
  const b = parseBody(Create, input);
  const doc = parseDoc(VideoDoc, b.doc, "The video");
  if (!doc.clips.length) throw new ApiError("Choose at least one clip", 422);
  const title = b.title || "Untitled video";
  const labels = [...new Set([...aiLabelsOf(doc), ...(madeWith?.ai ?? [])])];
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(StudioVideoProjects)
      .values({ title, doc, campaign: b.campaign ?? null, requestId: b.requestId ?? null, aiUsed: labels, aiTouched: labels.length > 0, contentHash: videoVersionHash({ title, doc }), ownerId: c.userId })
      .returning();
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "video.created", resource: { type: "video", id: row.id }, after: { title, hash: row.contentHash }, metadata: madeWith ? { source: madeWith.source, aiTouched: true } : undefined, request: c.request });
    return toDto(row);
  });
}

const Patch = z.object({ title: z.string().trim().min(1).max(120).optional(), campaign: z.string().trim().max(120).nullable().optional() }).catchall(z.unknown());

export async function saveVideo(c: Caller, id: string, input: unknown): Promise<void> {
  c.need(P.EDIT);
  const { title: newTitle, campaign, ...fields } = parseBody(Patch, input);
  const edited = await dbClient.db.transaction(async (tx) => {
    const [cur] = await tx.select().from(StudioVideoProjects).where(eq(StudioVideoProjects.id, id)).for("update");
    if (!cur) throw new ApiError("Not found", 404);
    if (!(await videoVisibleTo(c, cur))) throw new ApiError("Not found", 404);
    const doc = parseDoc(VideoDoc, { ...(cur.doc as object), ...fields }, "The video");
    const title = newTitle ?? cur.title;
    const labels = [...new Set([...cur.aiUsed.filter((l) => l !== "studio.tts" && l !== "studio.cleanup"), ...aiLabelsOf(doc)])];
    const hash = videoVersionHash({ title, doc });
    await tx
      .update(StudioVideoProjects)
      .set({ title, doc, campaign: campaign === undefined ? cur.campaign : campaign, aiUsed: labels, aiTouched: labels.length > 0, contentHash: hash, updatedAt: new Date() })
      .where(eq(StudioVideoProjects.id, id));
    if (hash === cur.contentHash) return null;
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "video.edited", resource: { type: "video", id }, before: { hash: cur.contentHash }, after: { hash }, metadata: { aiTouched: labels.length > 0 }, request: c.request });
    return { kind: "video" as const, id, hash, previousHash: cur.contentHash, by: c.userId, title };
  });
  if (edited) await announceEdit(edited);
}

export async function duplicateVideo(c: Caller, id: string): Promise<VideoDto> {
  c.need(P.EDIT);
  const src = await load(id);
  if (!(await videoVisibleTo(c, src))) throw new ApiError("Not found", 404);
  const title = `${src.title} (copy)`.slice(0, 120);
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(StudioVideoProjects)
      .values({ title, doc: src.doc, campaign: src.campaign, aiUsed: src.aiUsed, aiTouched: src.aiTouched, contentHash: videoVersionHash({ title, doc: src.doc }), ownerId: c.userId })
      .returning();
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "video.duplicated", resource: { type: "video", id: row.id }, metadata: { from: id }, request: c.request });
    return toDto(row);
  });
}

export async function deleteVideo(c: Caller, id: string): Promise<void> {
  c.need(P.EDIT);
  const [v] = await dbClient.db.select().from(StudioVideoProjects).where(eq(StudioVideoProjects.id, id));
  if (!v) return;
  if (v.ownerId !== c.userId && !c.isLead) throw new ApiError("Only the person who made it, or the comms lead, can delete it", 403);
  if (await isInLivePost("video", id)) throw new ApiError("It's scheduled or published; take the post down first", 409, "IN_LIVE_POST");
  await dbClient.db.transaction(async (tx) => {
    await tx.delete(StudioVideoProjects).where(eq(StudioVideoProjects.id, id));
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "video.deleted", resource: { type: "video", id }, before: { title: v.title, hash: v.contentHash }, request: c.request });
  });
}

export async function videosForRequest(requestId: string): Promise<{ kind: "video"; id: string; title: string }[]> {
  return (await dbClient.db.select({ id: StudioVideoProjects.id, title: StudioVideoProjects.title }).from(StudioVideoProjects).where(eq(StudioVideoProjects.requestId, requestId))).map((r) => ({ kind: "video", ...r }));
}

// ── Video templates people add (the built-in ones ship with the app) ────────

export interface VideoTemplateDto extends z.infer<typeof VideoTemplateDoc> {
  id: string;
  name: string;
  description: string;
  source: "custom";
  createdBy: string | null;
  createdAt: string;
}
const toTemplate = (r: typeof StudioVideoTemplates.$inferSelect): VideoTemplateDto => ({ ...(r.doc as z.infer<typeof VideoTemplateDoc>), id: r.id, name: r.name, description: r.description, source: "custom", createdBy: r.createdBy, createdAt: r.createdAt.toISOString() });

export async function listVideoTemplates(c: Caller): Promise<VideoTemplateDto[]> {
  c.need(P.LIBRARY_READ);
  return (await dbClient.db.select().from(StudioVideoTemplates).orderBy(desc(StudioVideoTemplates.createdAt))).map(toTemplate);
}

/** Saves a project's look (text, logo, subtitles, transitions, filter, licensed music) as a reusable template. */
export async function videoTemplateFrom(c: Caller, videoId: string, name: string, description: string): Promise<VideoTemplateDto> {
  c.needAny([P.BRAND_MANAGE, P.BRAND_DRAFT]);
  if (c.scoped) throw new ApiError("The comms team adds templates", 403);
  if (name.trim().length < 3) throw new ApiError("Give the template a name", 422);
  const v = await load(videoId);
  if (!(await videoVisibleTo(c, v))) throw new ApiError("Not found", 404);
  const doc = v.doc as unknown as VideoDocT;
  const total = doc.clips.reduce((n, cl) => n + (cl.out - cl.in) / (cl.speed ?? 1), 0);
  // Overlays near the end stay relative to the end, so they land right on any length.
  const overlays = doc.overlays.filter((o) => o.kind !== "image").map((o) => (o.start > total - 5 && o.end >= total - 0.2 ? { ...o, start: o.start - total, end: 0 } : o));
  const body = parseDoc(
    VideoTemplateDoc,
    { aspect: doc.aspect, overlays, subtitleStyle: doc.subtitleStyle, transition: (doc.clips[1]?.transition as string | undefined) ?? "none", filter: (doc.clips[0]?.filter as string | null | undefined) ?? null, intro: doc.intro, outro: doc.outro, audio: doc.audio.filter((a) => a.licensed) },
    "The template",
  );
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx.insert(StudioVideoTemplates).values({ name: name.trim().slice(0, 80), description: description.trim().slice(0, 300), doc: body, createdBy: c.userId }).returning();
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "video_template.added", resource: { type: "video_template", id: row.id }, after: { name: row.name }, metadata: { fromVideo: videoId }, request: c.request });
    return toTemplate(row);
  });
}

export async function deleteVideoTemplate(c: Caller, id: string): Promise<void> {
  c.need(P.EDIT);
  const [t] = await dbClient.db.select().from(StudioVideoTemplates).where(eq(StudioVideoTemplates.id, id));
  if (!t) throw new ApiError("Built-in templates can't be deleted", 409, "BUILT_IN");
  if (t.createdBy !== c.userId && !c.isLead) throw new ApiError("Only the person who added it, or the comms lead, can remove it", 403);
  await dbClient.db.transaction(async (tx) => {
    await tx.delete(StudioVideoTemplates).where(and(eq(StudioVideoTemplates.id, id)));
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "video_template.removed", resource: { type: "video_template", id }, before: { name: t.name }, request: c.request });
  });
}
