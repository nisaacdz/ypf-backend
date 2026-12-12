/** Shared bits of the Work routers. */
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { getAuthState, getRequestSubject, isActive, type Subject } from "@/modules/core/public";
import { callerOf } from "../../util";
import type { Caller, Viewer } from "../../../services/work/access";

/** Studio needs a two-step (AAL2) session even for routes open to every signed-in person. */
export function requireAal2(req: Request, _res: Response, next: NextFunction) {
  const auth = getAuthState(req);
  if (!auth || auth.aal < 2) return next(new ApiError("This needs two-step sign-in. Verify with your authenticator app to continue.", 403, "MFA_REQUIRED"));
  next();
}

export async function viewerOf(req: Request): Promise<Viewer> {
  if (!req.User) throw new ApiError("You are not logged in.", 401);
  const subject: Subject = await getRequestSubject(req);
  return { constituentId: req.User.constituentId, subject };
}

export const callerFor = (req: Request): Caller => {
  const c = callerOf(req);
  return { actor: c.actor, request: c.request, constituentId: c.constituentId };
};

export const IdParams = z.object({ id: z.uuid() });
export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), "Not a real date");

/**
 * Staff = anyone who works in a YPF app: holds a role in any module, or is a system admin.
 * Members who only use the UMS as members can't ask the media team for work.
 */
export async function requireStaff(req: Request, _res: Response, next: NextFunction) {
  try {
    const user = req.User;
    if (!user) return next(new ApiError("You are not logged in.", 401));
    if (user.profiles.includes("ADMIN") || user.roles.includes("ADMIN.SUPER_ADMIN") || user.roles.includes("ADMIN.REGULAR_ADMIN")) return next();
    const subject = await getRequestSubject(req);
    const now = new Date();
    if (!subject.grants.some((g) => isActive(g, now))) return next(new ApiError("Asking the media team for work is for YPF staff.", 403, "NOT_STAFF"));
    next();
  } catch (err) {
    next(err);
  }
}
