/**
 * Turning an uploaded file into something safe to keep: the type is read from the bytes, photos are
 * decoded and re-encoded (animated GIFs too, frame by frame; this removes EXIF, GPS included, and anything hidden in a polyglot file),
 * oversized pixel counts are refused, and a poster is made for video. Used by signed-in uploads and
 * by the public upload link.
 */
import { createHash } from "crypto";
import sharp from "sharp";
import { ApiError } from "@/shared/types";
import { BLOB_LIMITS, sniffBlob } from "../blobs";

export interface PreparedMedia {
  kind: "photo" | "video";
  stored: Buffer;
  poster: Buffer | null;
  sha256: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
}

/** 100 megapixels: far past any camera, well short of a decompression bomb. */
const MAX_PIXELS = 100_000_000;

export interface MediaHints {
  width?: number | null;
  height?: number | null;
  durationS?: number | null;
}

const clamp = (n: number | null | undefined, max: number, whole = true): number | null => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.min(whole ? Math.round(n) : n, max) : null);

export async function prepareMedia(buffer: Buffer, posterBuffer: Buffer | null, hints: MediaHints = {}): Promise<PreparedMedia> {
  const type = await sniffBlob(buffer, ["image", "video"]);
  if (!type) throw new ApiError("That file type isn't supported. Use a JPG, PNG, WebP, MP4 or MOV.", 400, "UNSUPPORTED_FILE");
  if (buffer.length > BLOB_LIMITS[type.kind]) throw new ApiError(`That file is too large. The limit is ${Math.round(BLOB_LIMITS[type.kind] / 1024 / 1024)} MB.`, 413, "FILE_TOO_LARGE");
  const sha256 = createHash("sha256").update(buffer).digest("hex");

  if (type.kind === "image") {
    try {
      const gif = type.mime === "image/gif";
      const base = sharp(buffer, { limitInputPixels: MAX_PIXELS, failOn: "error", animated: gif });
      if (gif) {
        // Re-encoded like every other image (comments, application blocks and anything appended after the last frame
        // are dropped); the frames, their timing and the loop count are kept. The pixel limit covers all frames together.
        const { data, info } = await base.gif().toBuffer({ resolveWithObject: true });
        if (data.length > BLOB_LIMITS.image) throw new ApiError(`That file is too large. The limit is ${Math.round(BLOB_LIMITS.image / 1024 / 1024)} MB.`, 413, "FILE_TOO_LARGE");
        return { kind: "photo", stored: data, poster: null, sha256, width: info.width, height: info.pageHeight ?? info.height, durationMs: null };
      }
      const oriented = base.rotate();
      const encoded = type.mime === "image/png" ? oriented.png({ compressionLevel: 9 }) : type.mime === "image/webp" ? oriented.webp({ quality: 92 }) : oriented.jpeg({ quality: 92 });
      const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
      return { kind: "photo", stored: data, poster: null, sha256, width: info.width, height: info.height, durationMs: null };
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError("That image couldn't be read. Try saving it again as a JPG or PNG.", 400, "UNREADABLE_IMAGE");
    }
  }

  let poster: Buffer | null = null;
  if (posterBuffer) {
    if (!(await sniffBlob(posterBuffer, ["image"]))) throw new ApiError("The preview picture isn't an image.", 400, "UNSUPPORTED_FILE");
    try {
      poster = await sharp(posterBuffer, { limitInputPixels: MAX_PIXELS }).rotate().resize({ width: 640, height: 640, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    } catch {
      poster = null;
    }
  }
  const seconds = clamp(hints.durationS, 6 * 3600, false);
  return { kind: "video", stored: buffer, poster, sha256, width: clamp(hints.width, 16384), height: clamp(hints.height, 16384), durationMs: seconds == null ? null : Math.round(seconds * 1000) };
}

/** Postgres unique violation, however the driver wrapped it. */
export function isUniqueViolation(e: unknown, constraint?: string): boolean {
  const err = e as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown };
  if (err?.code === "23505") return !constraint || err.constraint_name === constraint || err.constraint === constraint;
  return err?.cause ? isUniqueViolation(err.cause, constraint) : false;
}

export function cleanTitle(raw: string, fallback = "Untitled"): string {
  const t = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  return t || fallback;
}

/** A taken-at the browser reported, accepted only when it's plausible. */
export function plausibleDate(ms: number | null | undefined): Date {
  const now = Date.now();
  return typeof ms === "number" && Number.isFinite(ms) && ms > Date.UTC(1990, 0, 1) && ms < now + 86_400_000 ? new Date(ms) : new Date(now);
}
