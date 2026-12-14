/** Permission helpers for the defence routers: pick the permission from the request, or accept any of several. */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ApiError } from "@/shared/types";
import { checkPermission, requirePermission } from "@/modules/core/public";

/** Runs requirePermission for the permission `pick` chooses for this request. */
export const permFor = (pick: (req: Request) => string): RequestHandler => (req, res, next) => requirePermission(pick(req))(req, res, next);

/** Passes when the caller holds at least one of the permissions; otherwise answers with the first one's denial (PIN, step-up, 403). */
export const anyOf = (...perms: string[]): RequestHandler => async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!req.User) return next(new ApiError("You are not logged in.", 401));
    for (const p of perms) if ((await checkPermission(req, p)).allowed) return next();
    return requirePermission(perms[0])(req, res, next);
  } catch (e) {
    next(e);
  }
};

export const holds = async (req: Request, perm: string): Promise<boolean> => (await checkPermission(req, perm)).allowed;

/** Runs a permission check inside a handler and throws its denial (so the PIN prompt works on a conditional path). */
export const enforce = (req: Request, res: Response, perm: string): Promise<void> =>
  new Promise((resolve, reject) => requirePermission(perm)(req, res, (err?: unknown) => (err ? reject(err) : resolve())));
