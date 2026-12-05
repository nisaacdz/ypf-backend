/**
 * /api/v1/leadership: who is super admin, admin and president, and changing it.
 *
 *   GET  /leadership           { SUPER_ADMIN, REGULAR_ADMIN, PRESIDENT }: holders of each
 *   POST /leadership/grant     { constituentId, role, reason }
 *   POST /leadership/remove    { constituentId, role, reason }
 *
 * Super admins only, on a session that has passed two-step sign-in. Changes
 * also need a fresh authenticator code (STEP_UP_REQUIRED otherwise). The rules
 * are in shared/services/leadershipService.ts.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { authenticate } from "@/shared/middlewares/auth";
import { validateBody } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, hasFreshStepUp, requestContextFrom } from "@/modules/core/public";
import { getAuthState } from "@/modules/core/identity/sessions";
import { LEADERSHIP_LABELS, LEADERSHIP_ROLES, grantLeadership, listLeadership, removeLeadership, type LeadershipChange } from "@/shared/services/leadershipService";

const leadershipRouter = Router();
leadershipRouter.use(authenticate);

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, message?: string) => res.status(200).json({ success: true, data, message } satisfies ApiResponse<T>);

function superAdminOnly(req: Request, _res: Response, next: NextFunction) {
  if (!req.User?.roles.includes("ADMIN.SUPER_ADMIN")) return next(new ApiError("Only a super admin can manage leadership roles", 403, "FORBIDDEN"));
  if (getAuthState(req).aal < 2) return next(new ApiError("Sign in with two-step verification to manage leadership roles", 403, "MFA_REQUIRED"));
  next();
}
leadershipRouter.use(superAdminOnly);

function requireStepUp(req: Request) {
  if (!hasFreshStepUp(getAuthState(req))) {
    throw new ApiError("For your security, confirm it's you with your authenticator app to continue.", 403, "STEP_UP_REQUIRED");
  }
}

const ChangeBody = z.object({
  constituentId: z.uuid(),
  role: z.enum(LEADERSHIP_ROLES),
  reason: z.string().trim().min(5, "Say why (at least 5 characters)").max(500),
});

leadershipRouter.get(
  "/",
  wrap(async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    ok(res, await listLeadership());
  }),
);

leadershipRouter.post(
  "/grant",
  validateBody(ChangeBody),
  wrap(async (req, res) => {
    requireStepUp(req);
    const body = req.Body as LeadershipChange;
    const r = await grantLeadership(actorFromRequest(req), body, requestContextFrom(req));
    ok(res, r, `${r.name} is now ${LEADERSHIP_LABELS[r.role].toLowerCase()}. It applies when their sign-in next refreshes (within 30 minutes) or when they sign in again.`);
  }),
);

leadershipRouter.post(
  "/remove",
  validateBody(ChangeBody),
  wrap(async (req, res) => {
    requireStepUp(req);
    const body = req.Body as LeadershipChange;
    const r = await removeLeadership(actorFromRequest(req), body, requestContextFrom(req));
    ok(res, r, `${r.name} is no longer ${LEADERSHIP_LABELS[r.role].toLowerCase()}. They have been signed out everywhere.`);
  }),
);

export default leadershipRouter;
