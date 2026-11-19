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
  return evaluate(subject, permission, ctx);
}

export function requirePermission(permission: string, resolve?: ContextResolver) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.User) return next(new ApiError("You are not logged in.", 401));
      const decision = await checkPermission(req, permission, resolve);
      if (!decision.allowed) {
        return next(
          new ApiError(
            `You don't have permission to do this (${decision.reason ?? "DENIED"}).`,
            403,
          ),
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
