/** Shared bits of the Work routers. */
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { CoreRoles, getAuthState, getRequestSubject, isActive, type Subject } from "@/modules/core/public";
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

/** Read-only oversight: the board and the UMS super admin watch the media team's work, they don't commission it. */
const OVERSIGHT_ROLES: string[] = [CoreRoles.BOARD_MEMBER, CoreRoles.OVERSIGHT_ADMIN];
/** Roles a UMS super admin holds only because of that legacy role (see LEGACY_ROLE_BRIDGE in core), not as staff work. */
const SUPER_ADMIN_BRIDGE: string[] = [CoreRoles.SECURITY_ADMIN, CoreRoles.AUDIT_VIEWER, CoreRoles.OVERSIGHT_ADMIN, "pulse.lead"];

/**
 * After requireStaff: refuses someone whose only roles are oversight roles. They can raise a request once they
 * also hold an ordinary staff role (any other active role, or a regular admin account).
 */
export async function blockOversightOnly(req: Request, _res: Response, next: NextFunction) {
  try {
    const user = req.User;
    if (!user) return next(new ApiError("You are not logged in.", 401));
    const now = new Date();
    const grants = (await getRequestSubject(req)).grants.filter((g) => isActive(g, now));
    if (!grants.some((g) => OVERSIGHT_ROLES.includes(g.role))) return next();
    if (user.roles.includes("ADMIN.REGULAR_ADMIN")) return next();
    const ignored = user.roles.includes("ADMIN.SUPER_ADMIN") ? [...OVERSIGHT_ROLES, ...SUPER_ADMIN_BRIDGE] : OVERSIGHT_ROLES;
    if (grants.some((g) => !ignored.includes(g.role))) return next();
    next(new ApiError("Board and oversight roles are read-only, so they can't send requests to the media team. Ask a member of staff to raise it, or request a staff role.", 403, "OVERSIGHT_READ_ONLY"));
  } catch (err) {
    next(err);
  }
}
