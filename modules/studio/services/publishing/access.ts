/**
 * Who sees which posts, and the small shared helpers for the publishing services.
 *
 *  · The team (anyone holding the library permission globally) sees every post.
 *  · A volunteer or chapter contributor sees their own posts, and posts whose photos are all in their chapter or project.
 *  · Board oversight (audit permission only) sees what went out: published and taken-down posts.
 */
import { inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type DbOrTx, type RequestContext, type Subject } from "@/modules/core/public";
import { StudioAssets, type StudioPosts } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { accessOf, inScope, type Access } from "../library/access";
import { holds, viewerFor, type Viewer } from "../work/access";
import { holdsOversight } from "../oversight";

import type { Caller } from "../creative/access";

export { callerOf, type Caller } from "../creative/access";

export type PostRow = typeof StudioPosts.$inferSelect;

export interface Reader {
  viewer: Viewer;
  level: "all" | "scoped" | "published";
  scope: Access | null;
  /** Read-only oversight: sees every post like the comms lead, but never the partners' private approval links. */
  hideLinks: boolean;
}

export function readerFor(viewer: Viewer): Reader {
  const subject: Subject = viewer.subject;
  const hideLinks = holdsOversight(subject) && !holds(subject, P.PUBLISH);
  if (holdsOversight(subject) || holds(subject, P.LIBRARY_READ)) return { viewer, level: "all", scope: null, hideLinks };
  const scope = accessOf(subject, P.LIBRARY_READ);
  if (scope) return { viewer, level: "scoped", scope, hideLinks };
  if (holds(subject, P.AUDIT_READ)) return { viewer, level: "published", scope: null, hideLinks };
  throw new ApiError("You don't have access to YPF Studio.", 403, "NOT_STUDIO");
}

export async function readerOf(constituentId: string): Promise<Reader> {
  return readerFor(await viewerFor(constituentId));
}

/** The reader for the person making this request, from the grants already loaded for it (includes legacy roles such as ADMIN.SUPER_ADMIN). */
export const readerOfCaller = (c: Caller): Reader => readerFor({ constituentId: c.userId, subject: c.subject });

/** Whether a scoped reader's chapter or project covers every one of these assets (anyone else: always). */
export async function assetsInReach(r: Reader, assetIds: string[]): Promise<boolean> {
  if (r.level !== "scoped") return r.level === "all";
  if (!assetIds.length) return false;
  const assets = await dbClient.db.select({ id: StudioAssets.id, chapterId: StudioAssets.chapterId, projectId: StudioAssets.projectId }).from(StudioAssets).where(inArray(StudioAssets.id, assetIds));
  const ok = new Set(assets.filter((a) => inScope(r.scope!, a)).map((a) => a.id));
  return assetIds.every((id) => ok.has(id));
}

/** The shape Work's campaign functions expect for "who is making this change". */
export const workCaller = (c: Caller) => ({ actor: c.actor as Actor & { type: "USER" }, request: c.request, constituentId: c.userId });

/** Filters posts to the ones this reader may see (one query for the assets of scoped readers). */
export async function visiblePosts(r: Reader, rows: PostRow[]): Promise<PostRow[]> {
  if (r.level === "all") return rows;
  if (r.level === "published") return rows.filter((p) => p.status === "published" || p.status === "taken_down");
  const ids = [...new Set(rows.filter((p) => p.authorId !== r.viewer.constituentId).flatMap((p) => p.assetIds))];
  const assets = ids.length ? await dbClient.db.select({ id: StudioAssets.id, chapterId: StudioAssets.chapterId, projectId: StudioAssets.projectId }).from(StudioAssets).where(inArray(StudioAssets.id, ids)) : [];
  const ok = new Set(assets.filter((a) => inScope(r.scope!, a)).map((a) => a.id));
  return rows.filter((p) => p.authorId === r.viewer.constituentId || (p.assetIds.length > 0 && p.assetIds.every((id) => ok.has(id))));
}

export async function mustSee(r: Reader, row: PostRow | undefined): Promise<PostRow> {
  if (!row || (await visiblePosts(r, [row])).length === 0) throw new ApiError("Post not found", 404);
  return row;
}

/** Who edits and sends a post: its author, or the comms lead. */
export const isOwnerOrLead = (userId: string, post: { authorId: string }, isLead: boolean): boolean => post.authorId === userId || isLead;

/** One audit row in module "studio". Never put a person's consent details or a child's name in `metadata`. */
export function auditPost(db: DbOrTx, who: { actor: Actor; request?: RequestContext }, action: string, postId: string, metadata?: Record<string, unknown>, reason?: string) {
  return recordAuditEvent(db, { actor: who.actor, module: "studio", action, resource: { type: "post", id: postId }, metadata, reason, request: who.request });
}

export const notFound = (what = "Post") => new ApiError(`${what} not found`, 404);
