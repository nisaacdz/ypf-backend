/** Helpers shared by the library routers: multipart uploads with a JSON `meta` field, and serving stored files (with Range for video). */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import multer from "multer";
import type { z } from "zod";
import { ApiError } from "@/shared/types";

const MAX_UPLOAD = 150 * 1024 * 1024;

/** `file` (required) and `poster` (optional) in memory; the byte checks happen in the services. */
export function mediaUpload(maxBytes = MAX_UPLOAD): RequestHandler {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 2, fields: 10, fieldSize: 64 * 1024 } }).fields([
    { name: "file", maxCount: 1 },
    { name: "poster", maxCount: 1 },
  ]);
  return (req, res, next) =>
    upload(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) return next(new ApiError(err.code === "LIMIT_FILE_SIZE" ? "That file is too large." : "Upload one file in the 'file' field.", err.code === "LIMIT_FILE_SIZE" ? 413 : 400));
      if (err) return next(err);
      if (!uploaded(req).file) return next(new ApiError("Choose a file to upload.", 400));
      next();
    });
}

export function uploaded(req: Request): { file: Buffer | null; poster: Buffer | null; name: string } {
  const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
  return { file: files.file?.[0]?.buffer ?? null, poster: files.poster?.[0]?.buffer ?? null, name: files.file?.[0]?.originalname ?? "" };
}

/** Validates the JSON in the multipart `meta` field and leaves it on req.Body. */
export function meta<T>(schema: z.ZodType<T>): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    let raw: unknown;
    try {
      raw = JSON.parse(typeof req.body?.meta === "string" ? req.body.meta : "{}");
    } catch {
      return next(new ApiError("The upload details couldn't be read.", 400));
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return next(new ApiError(parsed.error.issues[0]?.message ?? "Invalid upload details.", 400));
    req.Body = parsed.data;
    next();
  };
}

export interface ServedBlob {
  mime: string;
  data: Buffer;
}

/** Sends a stored file. Never cached by shared caches; types are never guessed by the browser; Range supported so video can seek. */
export function sendBlob(req: Request, res: Response, blob: ServedBlob, opts: { download?: string; cache?: "private" | "no-store" } = {}): void {
  const size = blob.data.length;
  res.setHeader("Content-Type", blob.mime);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  res.setHeader("Cache-Control", opts.cache === "no-store" ? "no-store" : "private, max-age=300");
  res.setHeader("Content-Disposition", opts.download ? `attachment; filename="${opts.download.replace(/[^\w.\- ]/g, "_")}"` : "inline");
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    end = Math.min(end, size - 1);
    if (start >= size || start > end) {
      res.status(416).setHeader("Content-Range", `bytes */${size}`);
      res.end();
      return;
    }
    start = Math.max(0, start);
    res.status(206).setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    res.setHeader("Content-Length", String(end - start + 1));
    res.end(blob.data.subarray(start, end + 1));
    return;
  }
  res.setHeader("Content-Length", String(size));
  res.end(blob.data);
}
