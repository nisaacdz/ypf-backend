/**
 * File storage for YPF Studio: bytes in Postgres (`studio.blobs`), free and backed up with the rest.
 *
 *  · The type is read from the bytes, never from the file name or the browser's claim.
 *  · Photos, video, audio and PDFs only; limits keep a phone upload from filling the database.
 *  · The caller decides who may open a file (through the row that owns it). `readBlob`
 *    never checks access by itself.
 *
 * Swapping to object storage later means changing this file only: callers hold blob ids.
 */
import { createHash } from "crypto";
import { eq } from "drizzle-orm";
import { fileTypeFromBuffer } from "file-type";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { StudioBlobs } from "../db/schema";

export type BlobClass = "image" | "video" | "audio" | "document" | "font";

const TYPES: Record<string, BlobClass> = {
  "image/jpeg": "image",
  "image/png": "image",
  "image/webp": "image",
  "image/gif": "image",
  "video/mp4": "video",
  "video/quicktime": "video",
  "video/webm": "video",
  "audio/mpeg": "audio",
  "audio/mp4": "audio",
  "audio/wav": "audio",
  "audio/x-wav": "audio",
  "application/pdf": "document",
  "font/ttf": "font",
  "font/otf": "font",
  "font/woff": "font",
  "font/woff2": "font",
};
/** Largest file per class, in bytes. */
export const BLOB_LIMITS: Record<BlobClass, number> = {
  image: 25 * 1024 * 1024,
  video: 150 * 1024 * 1024,
  audio: 40 * 1024 * 1024,
  document: 10 * 1024 * 1024,
  font: 5 * 1024 * 1024,
};

export interface StoredBlob {
  id: string;
  sha256: string;
  mime: string;
  bytes: number;
  kind: BlobClass;
}

/** What the bytes really are, or null when it isn't an allowed type. */
export async function sniffBlob(buffer: Buffer, allow: BlobClass[] = ["image", "video", "audio", "document"]): Promise<{ mime: string; kind: BlobClass } | null> {
  const sniffed = await fileTypeFromBuffer(buffer);
  const kind = sniffed ? TYPES[sniffed.mime] : undefined;
  return sniffed && kind && allow.includes(kind) ? { mime: sniffed.mime, kind } : null;
}

export async function storeBlob(
  buffer: Buffer,
  by: string | null,
  opts: { allow?: BlobClass[]; db?: DbOrTx } = {},
): Promise<StoredBlob> {
  if (buffer.length === 0) throw new ApiError("That file is empty", 400, "EMPTY_FILE");
  const type = await sniffBlob(buffer, opts.allow);
  if (!type) throw new ApiError("That file type isn't supported. Use a JPG, PNG, WebP, MP4, MOV, MP3 or PDF.", 400, "UNSUPPORTED_FILE");
  if (buffer.length > BLOB_LIMITS[type.kind]) {
    throw new ApiError(`That file is too large. The limit for this type is ${Math.round(BLOB_LIMITS[type.kind] / 1024 / 1024)} MB.`, 413, "FILE_TOO_LARGE");
  }
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const [row] = await (opts.db ?? dbClient.db)
    .insert(StudioBlobs)
    .values({ sha256, mime: type.mime, bytes: buffer.length, data: buffer, uploadedBy: by })
    .returning({ id: StudioBlobs.id });
  return { id: row.id, sha256, mime: type.mime, bytes: buffer.length, kind: type.kind };
}

export async function readBlob(id: string): Promise<{ id: string; mime: string; bytes: number; sha256: string; data: Buffer } | null> {
  const [row] = await dbClient.db.select().from(StudioBlobs).where(eq(StudioBlobs.id, id)).limit(1);
  return row ? { id: row.id, mime: row.mime, bytes: row.bytes, sha256: row.sha256, data: row.data } : null;
}

export async function deleteBlob(id: string, db: DbOrTx = dbClient.db): Promise<void> {
  await db.delete(StudioBlobs).where(eq(StudioBlobs.id, id));
}
