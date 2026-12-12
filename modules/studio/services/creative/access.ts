/**
 * Who may do what in the creative area, worked out once per request.
 *
 * Studio permissions need two-step sign-in. Volunteers hold theirs at chapter or
 * project scope, so they never match a global check: they are "scoped" and see
 * only their own work (plus whatever the library says is in their scope).
 * Brand-kit approvals are confirmed with the person's approval PIN, like Finance.
 */
import type { Request } from "express";
import { ApiError } from "@/shared/types";
import {
  actorFromRequest,
  evaluate,
  getAuthState,
  getRequestSubject,
  hasFreshApproval,
  requestContextFrom,
  scopesFor,
  type Actor,
  type PolicyContext,
  type RequestContext,
  type Subject,
} from "@/modules/core/public";
import { StudioPermissions as P } from "../../policies";
import { holdsOversight } from "../oversight";

export type Level = "full" | "scoped";

export interface Caller {
  userId: string;
  actor: Actor;
  request: RequestContext;
  /** "full": allowed everywhere; "scoped": only through a chapter or project grant; null: not allowed. */
  level(permission: string, ctx?: PolicyContext): Level | null;
  can(permission: string, ctx?: PolicyContext): boolean;
  /** Throws the same errors the policy middleware does (MFA_REQUIRED, 403). Returns the level. */
  need(permission: string, ctx?: PolicyContext): Level;
  /** Needs any one of the permissions. */
  needAny(permissions: string[]): Level;
  /** A volunteer: sees only their own work. */
  scoped: boolean;
  /** True for the comms lead (brand management). */
  isLead: boolean;
  /** The caller's grants (core subject), for services that build their own viewer. */
  subject: Subject;
  /** The UMS super admin: reads everything with global scope, changes nothing (no Studio write permission). */
  oversight: boolean;
  /** Throws 403 for someone who holds read-only oversight and no working role. For POST routes that only need LIBRARY_READ. */
  refuseReadOnly(): void;
  /** Throws PIN_REQUIRED unless the approval PIN was just entered for this action. */
  confirmWithPin(): void;
}

const MESSAGES: Record<string, string> = {
  MFA_REQUIRED: "This needs two-step sign-in. Verify with your authenticator app to continue.",
  STEP_UP_REQUIRED: "For your security, confirm it's you with your authenticator app to continue.",
  PIN_REQUIRED: "Enter your approval PIN to continue.",
};

function levelOf(subject: Subject, permission: string, auth: ReturnType<typeof getAuthState>, ctx: PolicyContext): { level: Level | null; reason: string | null } {
  const base = { ...ctx, auth };
  const global = evaluate(subject, permission, base);
  if (global.allowed) return { level: "full", reason: null };
  let reason = global.reason;
  for (const scope of scopesFor(subject, permission)) {
    if (scope.type === "global") continue;
    const d = evaluate(subject, permission, { ...base, scope });
    if (d.allowed) return { level: scope.type === "entity" ? "full" : "scoped", reason: null };
    reason = d.reason ?? reason;
  }
  return { level: null, reason };
}

export async function callerOf(req: Request): Promise<Caller> {
  if (!req.User) throw new ApiError("You are not logged in.", 401);
  const subject = await getRequestSubject(req);
  const auth = getAuthState(req);
  const userId = req.User.constituentId;
  const level = (permission: string, ctx: PolicyContext = {}) => levelOf(subject, permission, auth, ctx).level;
  const need = (permission: string, ctx: PolicyContext = {}): Level => {
    const r = levelOf(subject, permission, auth, ctx);
    if (r.level) return r.level;
    const reason = r.reason ?? "DENIED";
    const known = MESSAGES[reason];
    throw known ? new ApiError(known, 403, reason) : new ApiError(`You don't have permission to do this (${reason}).`, 403, reason);
  };
  const can = (permission: string, ctx?: PolicyContext) => level(permission, ctx) !== null;
  return {
    userId,
    actor: actorFromRequest(req),
    request: requestContextFrom(req),
    level,
    can,
    need,
    needAny(permissions) {
      let last: unknown = null;
      for (const p of permissions) {
        try {
          return need(p);
        } catch (err) {
          last = err;
        }
      }
      throw last;
    },
    // A volunteer can edit but holds none of the team permissions.
    scoped: level(P.EDIT) === "scoped" && !can(P.CONSENT_EDIT) && !can(P.BRAND_DRAFT) && !can(P.BRAND_MANAGE) && !can(P.APPROVE) && !can(P.AUDIT_READ),
    isLead: can(P.BRAND_MANAGE),
    subject,
    oversight: holdsOversight(subject),
    refuseReadOnly() {
      if (holdsOversight(subject) && ![P.EDIT, P.APPROVE, P.PUBLISH, P.CONSENT_EDIT, P.BRAND_DRAFT, P.BRAND_MANAGE].some((x) => can(x))) {
        throw new ApiError("Read-only access: you can look at this but not change it.", 403, "OVERSIGHT_READ_ONLY");
      }
    },
    confirmWithPin() {
      if (!hasFreshApproval(auth)) throw new ApiError(MESSAGES.PIN_REQUIRED, 403, "PIN_REQUIRED");
    },
  };
}
