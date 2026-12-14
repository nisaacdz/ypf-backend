/** Small helpers shared by the Pulse routers. */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ZodError } from "zod";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, requestContextFrom, type Actor } from "@/modules/core/public";

type Handler = (req: Request, res: Response) => Promise<unknown>;
/** Runs an async handler and passes failures to the error middleware. */
export const wrap = (fn: Handler): RequestHandler => (req, res, next: NextFunction) => {
  fn(req, res).catch((err: unknown) => {
    // A body, query or param that fails its zod check is the caller's mistake (400), not ours.
    if (err instanceof ZodError) return next(new ApiError(err.issues[0] ? `${err.issues[0].path.join(".") || "request"}: ${err.issues[0].message}` : "Invalid request", 400));
    next(err);
  });
};
export const ok = <T>(res: Response, data: T, status = 200, message?: string) =>
  res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);

/** Who is calling, for the audit log. */
export function callerOf(req: Request): { actor: Actor & { type: "USER" }; request: ReturnType<typeof requestContextFrom>; constituentId: string } {
  if (!req.User) throw new ApiError("You are not logged in.", 401);
  return { actor: actorFromRequest(req) as Actor & { type: "USER" }, request: requestContextFrom(req), constituentId: req.User.constituentId };
}
