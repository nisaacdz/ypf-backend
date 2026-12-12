/**
 * Designs: a scene (validated JSON) per size, with comments pinned to points, saved versions,
 * and a content hash that Publishing compares with what a reviewer approved.
 *
 * Safeguarding: the AI flag (`aiUsed`) is set only by the server when an AI feature ran on the
 * design; a client can't clear or set it. Every change to what a reviewer sees is audited with the
 * before and after hash and announced to listeners, so a post that uses the design goes back to review.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent } from "@/modules/core/public";
import { StudioBrandChecks, StudioDesignComments, StudioDesigns, StudioDesignVersions, type ChannelCopyJson, type CheckItemJson, type VariantJson } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import type { Caller } from "./access";
import { assetIdsOf, loadDesign, visibleTo, type DesignRow } from "./designAccess";
import { orientationOf, sizeOf } from "./formats";
import { announceEdit, isInLivePost } from "./hooks";
import { hashOf } from "./json";
import { lockedElements, templateUsable } from "./templates";
import { ChannelCopy, parseBody, parseDoc, Variants } from "./validate";

export interface DesignDto {
  id: string;
  title: string;
  templateId: string | null;
  variants: VariantJson[];
  ownerId: string;
  updatedAt: string;
  requestId: string | null;
  copy: ChannelCopyJson[];
  brandCheck: CheckItemJson[] | null;
  aiUsed: string[];
  campaign: string | null;
  history?: { id: string; at: string; by: string; title: string; variants: VariantJson[] }[];
  comments?: DesignCommentDto[];
}
export interface DesignCommentDto { id: string; by: string; text: string; at: string; x: number; y: number; format: string; page: number; resolved: boolean }

/** What a reviewer sees. Publishing stores this hash when it approves a design and compares it before publishing. */
export const designVersionHash = (d: { title: string; variants: unknown }): string => hashOf({ title: d.title, variants: d.variants });

const BUILT_IN = /^tpl-[a-z0-9-]{1,40}$/;

/** Latest brand check for each subject, only if it was run on exactly the current content. */
export async function currentChecks(kind: "design" | "video", rows: { id: string; contentHash: string }[]): Promise<Map<string, CheckItemJson[]>> {
  const out = new Map<string, CheckItemJson[]>();
  if (!rows.length) return out;
  const found = await dbClient.db
    .selectDistinctOn([StudioBrandChecks.subjectId], { id: StudioBrandChecks.subjectId, hash: StudioBrandChecks.subjectHash, results: StudioBrandChecks.results })
    .from(StudioBrandChecks)
    .where(and(eq(StudioBrandChecks.subjectKind, kind), inArray(StudioBrandChecks.subjectId, rows.map((r) => r.id))))
    .orderBy(StudioBrandChecks.subjectId, desc(StudioBrandChecks.checkedAt));
  const hashes = new Map(rows.map((r) => [r.id, r.contentHash]));
  for (const f of found) if (hashes.get(f.id) === f.hash) out.set(f.id, f.results);
  return out;
}

const toDto = (r: DesignRow, check: CheckItemJson[] | null): DesignDto => ({
  id: r.id,
  title: r.title,
  templateId: r.templateRef,
  variants: r.variants,
  ownerId: r.ownerId,
  updatedAt: r.updatedAt.toISOString(),
  requestId: r.requestId,
  copy: r.copy,
  brandCheck: check,
  aiUsed: r.aiUsed,
  campaign: r.campaign,
});
const toComment = (r: typeof StudioDesignComments.$inferSelect): DesignCommentDto => ({ id: r.id, by: r.authorId, text: r.body, at: r.createdAt.toISOString(), x: Number(r.x), y: Number(r.y), format: r.format, page: r.page, resolved: r.resolved });

export async function listDesigns(c: Caller): Promise<DesignDto[]> {
  c.need(P.LIBRARY_READ);
  const rows = await dbClient.db.select().from(StudioDesigns).orderBy(desc(StudioDesigns.updatedAt));
  const seen: DesignRow[] = [];
  for (const r of rows) if (await visibleTo(c, r)) seen.push(r);
  const checks = await currentChecks("design", seen);
  return seen.map((r) => toDto(r, checks.get(r.id) ?? null));
}

export async function getDesign(c: Caller, id: string): Promise<DesignDto> {
  c.need(P.LIBRARY_READ);
  const r = await loadDesign(id);
  if (!(await visibleTo(c, r))) throw new ApiError("Design not found", 404);
  const [checks, versions, comments] = await Promise.all([
    currentChecks("design", [r]),
    dbClient.db.select().from(StudioDesignVersions).where(eq(StudioDesignVersions.designId, id)).orderBy(desc(StudioDesignVersions.at)).limit(15),
    dbClient.db.select().from(StudioDesignComments).where(eq(StudioDesignComments.designId, id)).orderBy(StudioDesignComments.createdAt),
  ]);
  return { ...toDto(r, checks.get(r.id) ?? null), history: versions.map((v) => ({ id: v.id, at: v.at.toISOString(), by: v.savedBy ?? r.ownerId, title: v.title, variants: v.variants })), comments: comments.map(toComment) };
}

const sameLock = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  ["type", "x", "y", "w", "h", "fill", "src", "color", "locked"].every((k) => a[k] === b[k]) && (a.slot !== undefined || a.text === b.text);

/** Locked parts of a custom template (logo, bands, colours) can't be moved, restyled or removed. */
async function assertLocks(templateRef: string | null, variants: VariantJson[]): Promise<void> {
  for (const v of variants) {
    for (const want of (await lockedElements(templateRef, orientationOf(v.format))) ?? []) {
      const have = v.scene.find((e) => e.id === want.id);
      if (!have || !sameLock(want, have)) throw new ApiError("Locked brand elements (logo, colours, bands) can't be changed", 422, "LOCKED");
    }
  }
}

async function checkTemplate(c: Caller, ref: string | null | undefined): Promise<string | null> {
  if (!ref || ref === "blank") return null;
  if (BUILT_IN.test(ref)) return ref;
  if (z.uuid().safeParse(ref).success && (await templateUsable(c, ref))) return ref;
  throw new ApiError("Choose a template", 422);
}

const idOrNull = z.uuid().nullable().optional();
const Create = z.object({ templateId: z.string().max(60).nullable().optional(), title: z.string().trim().max(120).default(""), variants: z.unknown(), requestId: idOrNull, campaign: z.string().trim().max(120).nullable().optional() });

/** Who wrote the words, when it wasn't the person at the keyboard: the assistant. Sets the AI flag and the audit source. */
export interface MadeWith {
  ai: string[];
  source: string;
}

export async function createDesign(c: Caller, input: unknown, madeWith?: MadeWith): Promise<DesignDto> {
  c.need(P.EDIT);
  const b = parseBody(Create, input);
  const variants = parseDoc(Variants, b.variants, "The design") as VariantJson[];
  const templateRef = await checkTemplate(c, b.templateId);
  await assertLocks(templateRef, variants);
  const title = b.title || "Untitled design";
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(StudioDesigns)
      .values({ templateRef, title, variants, campaign: b.campaign ?? null, requestId: b.requestId ?? null, contentHash: designVersionHash({ title, variants }), ownerId: c.userId, ...(madeWith ? { aiUsed: madeWith.ai, aiTouched: true } : {}) })
      .returning();
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "design.created", resource: { type: "design", id: row.id }, after: { title, templateRef, hash: row.contentHash }, metadata: madeWith ? { source: madeWith.source, aiTouched: true } : undefined, request: c.request });
    return toDto(row, null);
  });
}

const Patch = z.object({ title: z.string().trim().min(1).max(120).optional(), variants: z.unknown().optional(), copy: z.array(ChannelCopy).max(10).optional(), campaign: z.string().trim().max(120).nullable().optional() });

function mayChange(c: Caller, d: DesignRow): void {
  if (d.ownerId !== c.userId && !(c.can(P.BRAND_DRAFT) || c.can(P.BRAND_MANAGE))) throw new ApiError("Only the designer or the comms team can change this", 403);
}

export async function saveDesign(c: Caller, id: string, input: unknown, madeWith?: MadeWith): Promise<void> {
  c.need(P.EDIT);
  const patch = parseBody(Patch, input);
  const variants = patch.variants === undefined ? undefined : (parseDoc(Variants, patch.variants, "The design") as VariantJson[]);
  const edited = await dbClient.db.transaction(async (tx) => {
    const [cur] = await tx.select().from(StudioDesigns).where(eq(StudioDesigns.id, id)).for("update");
    if (!cur) throw new ApiError("Not found", 404);
    if (!(await visibleTo(c, cur))) throw new ApiError("Not found", 404);
    mayChange(c, cur);
    if (variants) await assertLocks(cur.templateRef, variants);
    const title = patch.title ?? cur.title;
    const next = variants ?? cur.variants;
    const hash = designVersionHash({ title, variants: next });
    const changed = hash !== cur.contentHash;
    if (variants && hashOf(variants) !== hashOf(cur.variants)) {
      // Keep earlier versions so people can go back (the last 15).
      await tx.insert(StudioDesignVersions).values({ designId: id, title: cur.title, variants: cur.variants, hash: cur.contentHash, savedBy: c.userId });
      const old = await tx.select({ id: StudioDesignVersions.id }).from(StudioDesignVersions).where(eq(StudioDesignVersions.designId, id)).orderBy(desc(StudioDesignVersions.at)).offset(15);
      if (old.length) await tx.delete(StudioDesignVersions).where(inArray(StudioDesignVersions.id, old.map((o) => o.id)));
    }
    await tx
      .update(StudioDesigns)
      .set({ title, variants: next, copy: patch.copy ?? cur.copy, campaign: patch.campaign === undefined ? cur.campaign : patch.campaign, contentHash: hash, updatedAt: new Date(), ...(madeWith ? { aiUsed: [...new Set([...cur.aiUsed, ...madeWith.ai])], aiTouched: true } : {}) })
      .where(eq(StudioDesigns.id, id));
    if (changed) {
      await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "design.edited", resource: { type: "design", id }, before: { hash: cur.contentHash }, after: { hash }, metadata: { aiTouched: cur.aiTouched || !!madeWith, ...(madeWith ? { source: madeWith.source } : {}) }, request: c.request });
      return { kind: "design" as const, id, hash, previousHash: cur.contentHash, by: c.userId, title };
    }
    return null;
  });
  if (edited) await announceEdit(edited);
}

export async function duplicateDesign(c: Caller, id: string): Promise<DesignDto> {
  c.need(P.EDIT);
  const src = await loadDesign(id);
  if (!(await visibleTo(c, src))) throw new ApiError("Not found", 404);
  const title = `${src.title} (copy)`.slice(0, 120);
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(StudioDesigns)
      .values({ templateRef: src.templateRef, title, variants: src.variants, copy: src.copy, campaign: src.campaign, aiUsed: src.aiUsed, aiTouched: src.aiTouched, contentHash: designVersionHash({ title, variants: src.variants }), ownerId: c.userId })
      .returning();
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "design.duplicated", resource: { type: "design", id: row.id }, metadata: { from: id }, request: c.request });
    return toDto(row, null);
  });
}

export async function deleteDesign(c: Caller, id: string): Promise<void> {
  c.need(P.EDIT);
  const [d] = await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, id));
  if (!d) return;
  if (d.ownerId !== c.userId && !c.isLead) throw new ApiError("Only the designer or the comms lead can delete this", 403);
  if (await isInLivePost("design", id)) throw new ApiError("It's scheduled or published; take the post down first", 409, "IN_LIVE_POST");
  await dbClient.db.transaction(async (tx) => {
    await tx.delete(StudioBrandChecks).where(and(eq(StudioBrandChecks.subjectKind, "design"), eq(StudioBrandChecks.subjectId, id)));
    await tx.delete(StudioDesigns).where(eq(StudioDesigns.id, id));
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "design.deleted", resource: { type: "design", id }, before: { title: d.title, hash: d.contentHash }, request: c.request });
  });
}

// ── Comments pinned to a point ──────────────────────────────────────────────

const CommentBody = z.object({
  text: z.string().trim().min(2, "Write a comment").max(2000),
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
  format: z.string().max(40).refine((f) => sizeOf(f) !== null, "Unknown size"),
  page: z.number().int().min(0).max(30),
});

export async function commentDesign(c: Caller, id: string, input: unknown): Promise<DesignCommentDto[]> {
  c.need(P.LIBRARY_READ);
  c.refuseReadOnly();
  const b = parseBody(CommentBody, input);
  const d = await loadDesign(id);
  if (!(await visibleTo(c, d))) throw new ApiError("Not found", 404);
  await dbClient.db.transaction(async (tx) => {
    const [row] = await tx.insert(StudioDesignComments).values({ designId: id, authorId: c.userId, body: b.text, x: String(b.x), y: String(b.y), format: b.format, page: b.page }).returning();
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "design.commented", resource: { type: "design", id }, metadata: { commentId: row.id }, request: c.request });
  });
  return designComments(id);
}

export async function designComments(id: string): Promise<DesignCommentDto[]> {
  return (await dbClient.db.select().from(StudioDesignComments).where(eq(StudioDesignComments.designId, id)).orderBy(StudioDesignComments.createdAt)).map(toComment);
}

export async function resolveDesignComment(c: Caller, id: string, commentId: string, resolved: boolean): Promise<void> {
  c.need(P.LIBRARY_READ);
  c.refuseReadOnly();
  const d = await loadDesign(id);
  if (!(await visibleTo(c, d))) throw new ApiError("Not found", 404);
  const done = await dbClient.db
    .update(StudioDesignComments)
    .set({ resolved, resolvedBy: resolved ? c.userId : null, resolvedAt: resolved ? new Date() : null })
    .where(and(eq(StudioDesignComments.id, commentId), eq(StudioDesignComments.designId, id)))
    .returning({ id: StudioDesignComments.id });
  if (!done.length) throw new ApiError("Not found", 404);
}

/** What the Work area shows under a request: every design and video made for it. */
export async function designsForRequest(requestId: string): Promise<{ kind: "design"; id: string; title: string }[]> {
  return (await dbClient.db.select({ id: StudioDesigns.id, title: StudioDesigns.title }).from(StudioDesigns).where(eq(StudioDesigns.requestId, requestId))).map((r) => ({ kind: "design", ...r }));
}

export { assetIdsOf };
