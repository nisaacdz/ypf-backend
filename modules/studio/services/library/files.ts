/**
 * Opening stored files, and generic attachments (a request's reference files).
 *
 *  · A media file opens only through its asset row, so scope rules apply. The original is
 *    served after its metadata was removed at upload, so no GPS leaves the building.
 *  · An attachment opens for whoever uploaded it and for staff who can read the whole library.
 *    The Work area, which attaches them to requests, opens them for people on the request with
 *    `attachmentFor` (no access check: the caller owns that decision).
 */
import { eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { StudioAttachments } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { readBlob, storeBlob } from "../blobs";
import { hasGlobal, type Viewer } from "./access";
import { visibleAsset } from "./assets";
import { auditLib } from "./audit";

export async function assetFile(v: Viewer, id: string, which: "file" | "poster") {
  const { row } = await visibleAsset(v, id);
  const blobId = which === "poster" ? row.blobPoster : row.blobOriginal;
  const blob = blobId ? await readBlob(blobId) : null;
  if (!blob) throw new ApiError("Not found", 404);
  return blob;
}

const MAX_ATTACHMENT = 8 * 1024 * 1024;

export interface Attachment {
  id: string;
  fileName: string;
}

export async function uploadAttachment(v: Viewer, buffer: Buffer, originalName: string): Promise<Attachment> {
  if (v.auth.aal < 2) throw new ApiError("This needs two-step sign-in. Verify with your authenticator app to continue.", 403, "MFA_REQUIRED");
  if (buffer.length > MAX_ATTACHMENT) throw new ApiError("Files can be up to 8 MB.", 413, "FILE_TOO_LARGE");
  const fileName = originalName.replace(/[\\/\r\n\u0000]/g, "_").trim().slice(0, 160) || "file";
  return dbClient.db.transaction(async (tx) => {
    const blob = await storeBlob(buffer, v.constituentId, { allow: ["image", "document"], db: tx });
    const [row] = await tx.insert(StudioAttachments).values({ id: blob.id, blobId: blob.id, fileName, uploadedBy: v.constituentId }).returning();
    await auditLib(tx, v, "attachment.uploaded", { type: "studio_attachment", id: row.id }, { bytes: blob.bytes, mime: blob.mime });
    return { id: row.id, fileName };
  });
}

/** For other Studio areas: the attachment and its bytes, without an access check. */
export async function attachmentFor(id: string) {
  const [row] = await dbClient.db.select().from(StudioAttachments).where(eq(StudioAttachments.id, id)).limit(1);
  const blob = row ? await readBlob(row.blobId) : null;
  return row && blob ? { fileName: row.fileName, uploadedBy: row.uploadedBy, blob } : null;
}

export async function openAttachment(v: Viewer, id: string) {
  const a = await attachmentFor(id);
  if (!a || (a.uploadedBy !== v.constituentId && !hasGlobal(v, P.LIBRARY_READ))) throw new ApiError("Not found", 404);
  return a;
}
