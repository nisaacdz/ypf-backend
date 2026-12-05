/**
 * Express integration for the policy engine.
 *
 *   router.post(
 *     "/claims/:id/approve",
 *     authenticate,
 *     requirePermission("finance.claim.approve", async (req) => {
 *       const claim = await claims.get(req.params.id);
 *       return {
 *         scope: { type: "project", id: claim.projectId },
 *         resource: { createdBy: claim.claimantId },
 *         amount: { value: claim.total, currency: claim.currency },
 *       };
 *     }),
 *     handler,
 *   );
 *
 * `can()` returns a GuardFunction for the existing `authorize()` middleware.
 */
import type { NextFunction, Request, Response } from "express";
import type { GuardFunction } from "@/configs/authorizer";
import { ApiError } from "@/shared/types";
import { actorFromRequest } from "../actor";
import { subjectForActor } from "./assignments";
import { evaluate, type Decision, type PolicyContext, type Subject } from "./engine";
import { getAuthState } from "../identity/sessions";

export type ContextResolver = (req: Request) => PolicyContext | Promise<PolicyContext>;

const SUBJECT = Symbol("core.policySubject");
type WithSubject = Request & { [SUBJECT]?: Promise<Subject> };

/** The caller's policy subject, loaded once per request. */
export function getRequestSubject(req: Request): Promise<Subject> {
  const r = req as WithSubject;
  r[SUBJECT] ??= subjectForActor(actorFromRequest(req));
  return r[SUBJECT]!;
}

export async function checkPermission(
  req: Request,
  permission: string,
  resolve?: ContextResolver,
): Promise<Decision> {
  if (!req.User) return { allowed: false, reason: "UNAUTHENTICATED" };
  const [subject, ctx] = await Promise.all([
    getRequestSubject(req),
    resolve ? resolve(req) : Promise.resolve({}),
  ]);
  return evaluate(subject, permission, { ...ctx, auth: getAuthState(req) });
}

const DENIAL_MESSAGES: Record<string, { status: number; message: string }> = {
  MFA_REQUIRED: {
    status: 403,
    message: "This needs two-step sign-in. Verify with your authenticator app to continue.",
  },
  STEP_UP_REQUIRED: {
    status: 403,
    message: "For your security, confirm it's you with your authenticator app to continue.",
  },
  PIN_REQUIRED: {
    status: 403,
    message: "Enter your approval PIN to continue.",
  },
};

export function requirePermission(permission: string, resolve?: ContextResolver) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.User) return next(new ApiError("You are not logged in.", 401));
      const decision = await checkPermission(req, permission, resolve);
      if (!decision.allowed) {
        const reason = decision.reason ?? "DENIED";
        const known = DENIAL_MESSAGES[reason];
        return next(
          known
            ? new ApiError(known.message, known.status, reason)
            : new ApiError(`You don't have permission to do this (${reason}).`, 403, reason),
        );
      }
      res.locals.policyDecision = decision;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/** Guard adapter for `authorize(can("core.audit.read"))` and anyOf/allOf. */
export function can(permission: string, resolve?: ContextResolver): GuardFunction {
  return async (req: Request) => (await checkPermission(req, permission, resolve)).allowed;
}
