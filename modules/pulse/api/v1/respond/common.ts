/** Shared bits of the respond routers. */
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { getAuthState, getRequestSubject } from "@/modules/core/public";
import { callerOf } from "../../util";
import type { Caller, Viewer } from "../../../services/respond/access";

/** Pulse needs a two-step (AAL2) session even on routes open to every signed-in person. */
export function requireAal2(req: Request, _res: Response, next: NextFunction) {
  const auth = getAuthState(req);
  if (!auth || auth.aal < 2) return next(new ApiError("This needs two-step sign-in. Verify with your authenticator app to continue.", 403, "MFA_REQUIRED"));
  next();
}

export async function viewerOf(req: Request): Promise<Viewer> {
  if (!req.User) throw new ApiError("You are not logged in.", 401);
  return { constituentId: req.User.constituentId, subject: await getRequestSubject(req) };
}

export const callerFor = (req: Request): Caller => {
  const c = callerOf(req);
  return { actor: c.actor, request: c.request, constituentId: c.constituentId };
};

export const IdParams = z.object({ id: z.uuid() });
