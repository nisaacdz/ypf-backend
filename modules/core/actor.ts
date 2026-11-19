import type { Request } from "express";

/** Who is performing an action. Every audited or policy-checked call needs one. */
export type Actor =
  | { type: "USER"; constituentId: string; email?: string; legacyRoles?: string[] }
  | { type: "SYSTEM"; name: string };

/** Request metadata captured alongside audit events. */
export interface RequestContext {
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

export function systemActor(name: string): Actor {
  return { type: "SYSTEM", name };
}

/** Builds a USER actor from an authenticated request; throws if unauthenticated. */
export function actorFromRequest(req: Request): Actor {
  if (!req.User) {
    throw new Error("actorFromRequest called on an unauthenticated request");
  }
  return {
    type: "USER",
    constituentId: req.User.constituentId,
    email: req.User.email,
    legacyRoles: req.User.roles,
  };
}

export function requestContextFrom(req: Request): RequestContext {
  const forwarded = req.headers["x-forwarded-for"];
  const firstForwarded = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
    ?.split(",")[0]
    ?.trim();
  const requestId = req.headers["x-request-id"];
  return {
    ip: req.ip ?? firstForwarded ?? req.socket?.remoteAddress ?? null,
    userAgent: req.headers["user-agent"] ?? null,
    requestId: (Array.isArray(requestId) ? requestId[0] : requestId) ?? null,
  };
}
