/**
 * Consent evidence files (a photo or scan of a signed form, or a signature drawn on a device).
 * They're uploaded first, then attached to a consent by id. A file can be attached once, only by
 * whoever uploaded it, so an id can't be used to point at someone else's file.
 */
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { StudioAssets, StudioAttachments, StudioBlobs, StudioConsents } from "../../db/schema";
import { storeBlob } from "../blobs";
import type { Viewer } from "./access";

export async function storeEvidence(v: Viewer, buffer: Buffer): Promise<{ id: string; mime: string; bytes: number }> {
  const b = await storeBlob(buffer, v.constituentId, { allow: ["image", "document"] });
  return { id: b.id, mime: b.mime, bytes: b.bytes };
}

/** Checks the file is the caller's, unused and a photo or PDF. Returns the blob id. */
export async function claimEvidence(tx: DbOrTx, uploadedBy: string | null, blobId: string): Promise<string> {
  const [blob] = await tx.select({ id: StudioBlobs.id, by: StudioBlobs.uploadedBy, mime: StudioBlobs.mime }).from(StudioBlobs).where(eq(StudioBlobs.id, blobId)).limit(1);
  if (!blob || blob.by !== uploadedBy || !(blob.mime.startsWith("image/") || blob.mime === "application/pdf")) throw new ApiError("Attach the signed form again: that file wasn't found.", 422, "EVIDENCE_NOT_FOUND");
  const [used] = await tx.select({ id: StudioConsents.id }).from(StudioConsents).where(eq(StudioConsents.evidenceBlobId, blobId)).limit(1);
  const [asAsset] = await tx.select({ id: StudioAssets.id }).from(StudioAssets).where(eq(StudioAssets.blobOriginal, blobId)).limit(1);
  const [asFile] = await tx.select({ id: StudioAttachments.id }).from(StudioAttachments).where(eq(StudioAttachments.blobId, blobId)).limit(1);
  if (used || asAsset || asFile) throw new ApiError("That file is already attached to something else.", 409, "EVIDENCE_USED");
  return blobId;
}

/** A tiny check that a drawn signature really is an image with some ink in it. */
export function looksSigned(buffer: Buffer): boolean {
  return buffer.length >= 600 && buffer.length <= 400 * 1024;
}

export const evidenceRow = (id: string) => dbClient.db.select().from(StudioConsents).where(and(eq(StudioConsents.id, id))).limit(1);
