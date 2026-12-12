/**
 * Photo versions: a non-destructive history of edits. The original is never modified. The
 * browser does the pixel work; the server checks the edit list against the responsible-AI rules
 * (domain/photoOps.ts), records which AI features were used (the "AI-edited" label) and charges
 * them to the AI budget. An exported version's pixels can be attached once, after which the
 * version never changes.
 */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { StudioAssetVersions, StudioAssets, StudioFaceRegions } from "../../db/schema";
import { aiFeaturesOf, checkPhotoOps, type PhotoOp } from "../../domain/photoOps";
import { StudioPermissions as P } from "../../policies";
import { guardAiSpend, recordAiSpend } from "../aiSpend";
import { readBlob, storeBlob } from "../blobs";
import type { Viewer } from "./access";
import { visibleAsset } from "./assets";
import { auditLib } from "./audit";
import type { VersionDto } from "./assetDto";

const dto = (x: typeof StudioAssetVersions.$inferSelect): VersionDto => ({ id: x.id, label: x.label, ops: x.opStack, createdAt: x.createdAt.toISOString(), createdBy: x.createdBy ?? "system", ai: x.ai, exported: !!x.blobId });

export async function savePhotoVersion(v: Viewer, assetId: string, rawOps: unknown, label: string): Promise<VersionDto> {
  const { row } = await visibleAsset(v, assetId, P.EDIT);
  if (row.kind === "video") throw new ApiError("Edit video in the video editor.", 422);
  const faces = await dbClient.db.select({ id: StudioFaceRegions.id, box: StudioFaceRegions.box }).from(StudioFaceRegions).where(and(eq(StudioFaceRegions.assetId, assetId), isNull(StudioFaceRegions.versionId)));
  const ops: PhotoOp[] = checkPhotoOps(rawOps, { faces, facesChecked: row.facesChecked });
  const ai = aiFeaturesOf(ops);

  const [latest] = await dbClient.db.select().from(StudioAssetVersions).where(eq(StudioAssetVersions.assetId, assetId)).orderBy(desc(StudioAssetVersions.seq)).limit(1);
  const newAi = ai.filter((f) => !latest?.ai.includes(f));
  for (const feature of newAi) await guardAiSpend({ userId: v.constituentId, featureKey: feature });

  const saved = await dbClient.db.transaction(async (tx) => {
    // Lock the asset row so two saves don't take the same version number.
    await tx.select({ id: StudioAssets.id }).from(StudioAssets).where(eq(StudioAssets.id, assetId)).for("update");
    const [{ next }] = await tx.select({ next: sql<number>`coalesce(max(${StudioAssetVersions.seq}), -1) + 1` }).from(StudioAssetVersions).where(eq(StudioAssetVersions.assetId, assetId));
    const [ver] = await tx
      .insert(StudioAssetVersions)
      .values({ assetId, seq: next, parentVersionId: latest?.id ?? null, label: label.trim().slice(0, 80) || `Edit ${next}`, opStack: ops, ai, createdBy: v.constituentId })
      .returning();
    if (ai.length) await tx.update(StudioAssets).set({ aiTouched: true, updatedAt: new Date() }).where(eq(StudioAssets.id, assetId));
    await auditLib(tx, v, "photo.version_saved", { type: "studio_asset", id: assetId }, { versionId: ver.id, seq: next, ops: ops.map((o) => o.type), ai });
    return ver;
  });
  for (const feature of newAi) await recordAiSpend({ userId: v.constituentId, featureKey: feature, refKind: "studio_asset_version", refId: saved.id });
  return dto(saved);
}

/** Attaches the exported pixels to a version, once. */
export async function attachExport(v: Viewer, assetId: string, versionId: string, buffer: Buffer): Promise<VersionDto> {
  await visibleAsset(v, assetId, P.EDIT);
  const [ver] = await dbClient.db.select().from(StudioAssetVersions).where(and(eq(StudioAssetVersions.id, versionId), eq(StudioAssetVersions.assetId, assetId))).limit(1);
  if (!ver) throw new ApiError("Not found", 404);
  if (ver.seq === 0) throw new ApiError("The original can't be replaced.", 409, "ORIGINAL_IMMUTABLE");
  if (ver.blobId) throw new ApiError("This version already has its export. Save a new version instead.", 409, "VERSION_IMMUTABLE");
  return dbClient.db.transaction(async (tx) => {
    const blob = await storeBlob(buffer, v.constituentId, { allow: ["image"], db: tx });
    const [done] = await tx.update(StudioAssetVersions).set({ blobId: blob.id }).where(and(eq(StudioAssetVersions.id, versionId), isNull(StudioAssetVersions.blobId))).returning();
    if (!done) throw new ApiError("This version already has its export.", 409, "VERSION_IMMUTABLE");
    await auditLib(tx, v, "photo.version_exported", { type: "studio_asset", id: assetId }, { versionId, bytes: blob.bytes });
    return dto(done);
  });
}

export async function versionFile(v: Viewer, assetId: string, versionId: string) {
  await visibleAsset(v, assetId);
  const [ver] = await dbClient.db.select({ blobId: StudioAssetVersions.blobId }).from(StudioAssetVersions).where(and(eq(StudioAssetVersions.id, versionId), eq(StudioAssetVersions.assetId, assetId))).limit(1);
  if (!ver?.blobId) throw new ApiError("Not found", 404);
  const blob = await readBlob(ver.blobId);
  if (!blob) throw new ApiError("Not found", 404);
  return blob;
}
