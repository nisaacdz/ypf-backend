/** Loading a video project for the pipeline, with the same visibility rules as editing it. */
import { desc, eq, inArray, isNotNull, and } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { StudioAssetVersions, StudioAssets, StudioBlobs, StudioVideoProjects } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import type { Caller } from "../creative/access";
import { assetsInScope } from "../creative/hooks";
import { hashOf } from "../creative/json";
import { VideoDoc, type VideoDocT } from "../creative/validate";
import { readBlob } from "../blobs";
import { extFor, type WorkDir } from "./workdir";

export interface Project {
  id: string;
  title: string;
  doc: VideoDocT;
  ownerId: string;
  contentHash: string;
  aiUsed: string[];
}

/** The project, if this person may edit it. Volunteers also need every photo and clip to be inside their chapter or project. */
export async function loadProject(c: Caller, id: string, read = false): Promise<Project> {
  // Reading (transcript, renders) is open to read-only oversight; anything that changes or starts work needs the edit permission.
  if (!(read && c.oversight)) c.need(P.EDIT);
  const [row] = await dbClient.db.select().from(StudioVideoProjects).where(eq(StudioVideoProjects.id, id));
  if (!row) throw new ApiError("Not found", 404);
  const parsed = VideoDoc.safeParse(row.doc);
  if (!parsed.success) throw new ApiError("This video's saved edit isn't valid. Open it in the editor and save it again.", 422, "INVALID_DOC");
  const doc = parsed.data;
  const ids = [...new Set(doc.clips.map((x) => x.assetId))];
  if (c.scoped) {
    const reach = ids.length > 0 && (await assetsInScope(c.userId, ids));
    if (!reach) throw new ApiError("Not found", 404);
  }
  return { id: row.id, title: row.title, doc, ownerId: row.ownerId, contentHash: row.contentHash, aiUsed: row.aiUsed };
}

/** Hash of the clips and their cuts: a transcript made from different clips is out of date. */
export const timelineHash = (doc: VideoDocT): string => hashOf(doc.clips.map((c) => [c.assetId, c.in, c.out, c.speed ?? 1, c.reverse ?? false, c.freezeAt ?? null]));

export interface SourceFile {
  assetId: string;
  path: string;
  kind: "photo" | "video" | "graphic";
  consentStatus: string;
  chapterId: string | null;
  projectId: string | null;
  title: string;
  aiTouched: boolean;
}

const WORST = ["clear", "needs_blur", "needs_consent", "not_for_publication"];
/** The most restrictive consent status among sources (a render is no more publishable than its parts). */
export const worstStatus = (list: string[]): string => list.reduce((w, s) => (WORST.indexOf(s) > WORST.indexOf(w) ? s : w), "clear");

/**
 * Writes each distinct library clip to the work folder (photos: the latest exported version if there is one,
 * otherwise the original). Returns files keyed by asset id.
 */
export async function materialiseAssets(work: WorkDir, assetIds: string[], prefix = "src"): Promise<Map<string, SourceFile>> {
  const ids = [...new Set(assetIds)];
  const out = new Map<string, SourceFile>();
  if (!ids.length) return out;
  const rows = await dbClient.db.select().from(StudioAssets).where(inArray(StudioAssets.id, ids));
  if (rows.length !== ids.length) throw new ApiError("A clip in this video is no longer in the library.", 422, "ASSET_MISSING");
  let n = 0;
  for (const a of rows) {
    if (a.kind === "graphic") throw new ApiError(`"${a.title}" is a graphic, which can't be a clip.`, 422, "BAD_CLIP");
    let blobId = a.blobOriginal;
    if (a.kind === "photo") {
      const [v] = await dbClient.db
        .select({ blobId: StudioAssetVersions.blobId })
        .from(StudioAssetVersions)
        .where(and(eq(StudioAssetVersions.assetId, a.id), isNotNull(StudioAssetVersions.blobId)))
        .orderBy(desc(StudioAssetVersions.seq))
        .limit(1);
      if (v?.blobId) blobId = v.blobId;
    }
    const blob = await readBlob(blobId);
    if (!blob) throw new ApiError(`The file for "${a.title}" is missing.`, 422, "ASSET_MISSING");
    const path = await work.write(`${prefix}${n++}.${extFor(blob.mime)}`, blob.data);
    out.set(a.id, { assetId: a.id, path, kind: a.kind, consentStatus: a.consentStatus, chapterId: a.chapterId, projectId: a.projectId, title: a.title, aiTouched: a.aiTouched });
  }
  return out;
}

export async function blobFile(work: WorkDir, name: string, blobId: string): Promise<{ path: string; mime: string } | null> {
  const [b] = await dbClient.db.select({ id: StudioBlobs.id }).from(StudioBlobs).where(eq(StudioBlobs.id, blobId));
  if (!b) return null;
  const blob = await readBlob(blobId);
  if (!blob) return null;
  return { path: await work.write(`${name}.${extFor(blob.mime)}`, blob.data), mime: blob.mime };
}
