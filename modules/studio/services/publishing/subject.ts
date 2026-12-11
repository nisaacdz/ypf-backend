/**
 * What a post is made of: a design, a video or a photo, read from the owning areas' tables
 * (read-only). Gives the hash a reviewer approves, the library assets inside it (for the consent
 * gate), the picture to preview and which AI labels apply.
 */
import { createHash } from "crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { StudioAssets, StudioAssetVersions, StudioDesigns, StudioFaceRegions, StudioVideoProjects } from "../../db/schema";

export type SubjectKind = "design" | "video" | "photo";

export interface SubjectFacts {
  kind: SubjectKind;
  id: string;
  title: string;
  /** What reviewers approve. Designs and videos use the content hash Creative keeps; a photo uses its exact version. */
  hash: string;
  assetIds: string[];
  /** Design id, or the photo version being published. */
  preview: string;
  /** For photos: the version (immutable once approved). */
  versionIds: string[];
  /** Faces blurred in the published version (by asset). */
  blurred: Record<string, string[]>;
  aiLabels: string[];
  requestId: string | null;
  ownerId: string | null;
}

const sha = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

function sceneAssets(variants: unknown): string[] {
  const ids = new Set<string>();
  const walk = (el: unknown) => {
    if (el && typeof el === "object" && typeof (el as { assetId?: unknown }).assetId === "string" && (el as { assetId: string }).assetId) ids.add((el as { assetId: string }).assetId);
  };
  if (Array.isArray(variants)) {
    for (const v of variants as { scene?: unknown[]; pages?: unknown[][] }[]) {
      (v.scene ?? []).forEach(walk);
      (v.pages ?? []).flat().forEach(walk);
    }
  }
  return [...ids];
}

function videoAssets(doc: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  for (const c of (doc.clips as { assetId?: string }[] | undefined) ?? []) if (c.assetId) ids.add(c.assetId);
  for (const o of (doc.overlays as { assetId?: string | null }[] | undefined) ?? []) if (o.assetId) ids.add(o.assetId);
  return [...ids];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads the subject now. Throws 404 when it is gone. */
export async function readSubject(kind: SubjectKind, id: string, db: DbOrTx = dbClient.db): Promise<SubjectFacts> {
  if (kind === "design") {
    const [d] = await db.select().from(StudioDesigns).where(eq(StudioDesigns.id, id));
    if (!d) throw new ApiError("Design not found", 404);
    const assetIds = sceneAssets(d.variants).filter((a) => UUID.test(a));
    const touched = d.aiTouched || (assetIds.length > 0 && (await db.select({ ai: StudioAssets.aiTouched }).from(StudioAssets).where(inArray(StudioAssets.id, assetIds))).some((a) => a.ai));
    return { kind, id, title: d.title, hash: d.contentHash, assetIds, preview: d.id, versionIds: [], blurred: {}, aiLabels: touched ? ["Edited with AI"] : [], requestId: d.requestId, ownerId: d.ownerId };
  }
  if (kind === "video") {
    const [v] = await db.select().from(StudioVideoProjects).where(eq(StudioVideoProjects.id, id));
    if (!v) throw new ApiError("Video not found", 404);
    const assetIds = videoAssets(v.doc).filter((a) => UUID.test(a));
    return { kind, id, title: v.title, hash: v.contentHash, assetIds, preview: "", versionIds: [], blurred: {}, aiLabels: v.aiTouched ? ["Edited with AI"] : [], requestId: v.requestId, ownerId: v.ownerId };
  }
  const [a] = await db.select().from(StudioAssets).where(eq(StudioAssets.id, id));
  if (!a) throw new ApiError("Photo not found", 404);
  const [ver] = await db.select().from(StudioAssetVersions).where(eq(StudioAssetVersions.assetId, id)).orderBy(desc(StudioAssetVersions.seq)).limit(1);
  const ops = (ver?.opStack ?? []) as { type?: string; faceIds?: string[] }[];
  const blur = ops.flatMap((o) => (o.type === "blur" && Array.isArray(o.faceIds) ? o.faceIds : []));
  const aiOps = (ver?.ai ?? []).filter((f) => f !== "studio.faces");
  return {
    kind,
    id,
    title: a.title,
    hash: sha({ version: ver?.id ?? null, ops: ver?.opStack ?? [], blob: ver?.blobId ?? null }),
    assetIds: [id],
    preview: ver?.id ?? "",
    versionIds: ver ? [ver.id] : [],
    blurred: blur.length ? { [id]: blur } : {},
    aiLabels: aiOps.length || a.aiTouched ? ["Edited with AI"] : [],
    requestId: null,
    ownerId: a.uploadedBy,
  };
}

/** The hash of the subject as it is now, or null if it no longer exists. */
export async function currentHash(kind: SubjectKind, id: string, db: DbOrTx = dbClient.db): Promise<string | null> {
  try {
    return (await readSubject(kind, id, db)).hash;
  } catch {
    return null;
  }
}

/** Faces that might be under 18 and are not marked "not identifiable" in these assets: the post is then sensitive ("children"). */
export async function hasPossibleMinors(assetIds: string[], db: DbOrTx = dbClient.db): Promise<boolean> {
  if (!assetIds.length) return false;
  const rows = await db
    .select({ d: StudioFaceRegions.decision })
    .from(StudioFaceRegions)
    .where(and(inArray(StudioFaceRegions.assetId, assetIds), eq(StudioFaceRegions.possibleMinor, true)));
  return rows.some((r) => r.d !== "not_identifiable");
}
