/**
 * Who may do what in the library.
 *
 * Staff hold Studio roles at the global level. Volunteers (and contributors a chapter lead named)
 * hold them at a chapter or project, so they only see and change media of that chapter or project.
 * `accessFor` turns a permission into the scopes the person holds it at; list and row checks use that.
 * Permission checks that are global-only (withdrawing consent, deleting media) use `requirePermission`
 * on the route instead.
 */
import { and, inArray, or, sql, type SQL } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { getAuthState, getRequestSubject, scopesFor, actorFromRequest, requestContextFrom, isActive, type Actor, type RequestContext, type SessionAuthState, type Subject } from "@/modules/core/public";
import type { Request } from "express";
import { StudioAssets } from "../../db/schema";
import { StudioRoles } from "../../policies";
import { holdsOversight } from "../oversight";

export interface Viewer {
  constituentId: string;
  subject: Subject;
  auth: SessionAuthState;
  actor: Actor;
  request?: RequestContext;
}

export interface Access {
  global: boolean;
  chapters: string[];
  projects: string[];
}

export async function viewerOf(req: Request): Promise<Viewer> {
  if (!req.User) throw new ApiError("You are not logged in.", 401);
  return { constituentId: req.User.constituentId, subject: await getRequestSubject(req), auth: getAuthState(req), actor: actorFromRequest(req), request: requestContextFrom(req) };
}

/** The scopes this person holds `permission` at; 403 when none (or when the session isn't two-step verified). */
export function accessFor(v: Viewer, permission: string): Access {
  if (v.auth.aal < 2) throw new ApiError("This needs two-step sign-in. Verify with your authenticator app to continue.", 403, "MFA_REQUIRED");
  const access = accessOf(v.subject, permission);
  if (!access) throw new ApiError("You don't have permission to do this.", 403, "NO_GRANT");
  return access;
}

/**
 * For READ paths only. Same as `accessFor`, but the UMS super admin (read-only oversight) gets global scope
 * without holding the Studio role the read normally asks for. Never use it in a path that changes something.
 */
export function readAccessFor(v: Viewer, permission: string): Access {
  if (v.auth.aal >= 2 && !accessOf(v.subject, permission) && holdsOversight(v.subject)) return { global: true, chapters: [], projects: [] };
  return accessFor(v, permission);
}

/** Oversight (read-only), who sees the whole library and register but is not Studio staff. */
export const isOversightViewer = (v: Viewer): boolean => v.auth.aal >= 2 && holdsOversight(v.subject);

/** The scopes a subject holds a permission at, or null when none (no session check: for callers that have no request). */
export function accessOf(subject: Subject, permission: string): Access | null {
  const scopes = scopesFor(subject, permission);
  if (scopes.length === 0) return null;
  if (scopes.some((s) => s.type === "global")) return { global: true, chapters: [], projects: [] };
  return {
    global: false,
    chapters: scopes.filter((s) => s.type === "chapter" && s.id).map((s) => s.id as string),
    projects: scopes.filter((s) => s.type === "project" && s.id).map((s) => s.id as string),
  };
}

/** Same, but without throwing: null when the person doesn't hold it. */
export function tryAccess(v: Viewer, permission: string): Access | null {
  try {
    return accessFor(v, permission);
  } catch {
    return null;
  }
}

export const hasGlobal = (v: Viewer, permission: string): boolean => tryAccess(v, permission)?.global === true;

/** Holds one of these Studio roles right now (any scope). */
export function holdsRole(v: Pick<Viewer, "subject">, ...roles: string[]): boolean {
  const now = new Date();
  return v.subject.grants.some((g) => isActive(g, now) && roles.includes(g.role));
}

/** Consent evidence for children: only the comms lead and the safeguarding lead. */
export const canSeeMinorEvidence = (v: Viewer): boolean => holdsRole(v, StudioRoles.COMMS_LEAD, StudioRoles.SAFEGUARDING);

/** SQL: rows of `assets` this access reaches. */
export function assetScope(a: Access): SQL | undefined {
  if (a.global) return undefined;
  const parts: SQL[] = [];
  if (a.chapters.length) parts.push(inArray(StudioAssets.chapterId, a.chapters));
  if (a.projects.length) parts.push(inArray(StudioAssets.projectId, a.projects));
  return parts.length ? or(...parts) : sql`false`;
}

/** SQL for the visible, not-archived-or-archived rows combined with the scope. */
export const andScope = (a: Access, ...rest: (SQL | undefined)[]): SQL | undefined => and(assetScope(a), ...rest);

export function inScope(a: Access, row: { chapterId: string | null; projectId: string | null }): boolean {
  return a.global || (!!row.chapterId && a.chapters.includes(row.chapterId)) || (!!row.projectId && a.projects.includes(row.projectId));
}

