/** Small helpers shared by the Studio routers. */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import multer from "multer";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, requestContextFrom, type Actor } from "@/modules/core/public";

type Handler = (req: Request, res: Response) => Promise<unknown>;
/** Runs an async handler and passes failures to the error middleware. */
export const wrap = (fn: Handler): RequestHandler => (req, res, next: NextFunction) => {
  fn(req, res).catch(next);
};
export const ok = <T>(res: Response, data: T, status = 200, message?: string) =>
  res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);

/** Who is calling, for the audit log. */
export function callerOf(req: Request): { actor: Actor & { type: "USER" }; request: ReturnType<typeof requestContextFrom>; constituentId: string } {
  if (!req.User) throw new ApiError("You are not logged in.", 401);
  return { actor: actorFromRequest(req) as Actor & { type: "USER" }, request: requestContextFrom(req), constituentId: req.User.constituentId };
}

/** One uploaded file in the `file` field, kept in memory (limits are checked again from the bytes in services/blobs.ts). */
export function singleFile(maxBytes: number): RequestHandler {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1 } }).single("file");
  return (req, res, next) => {
    upload(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        return next(new ApiError(err.code === "LIMIT_FILE_SIZE" ? "That file is too large." : "Upload one file in the 'file' field.", err.code === "LIMIT_FILE_SIZE" ? 413 : 400));
      }
      if (err) return next(err);
      if (!req.file) return next(new ApiError("Choose a file to upload.", 400));
      next();
    });
  };
}
