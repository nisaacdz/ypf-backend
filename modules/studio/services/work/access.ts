/**
 * Who someone is in Studio: their roles, whether they are a volunteer limited to some
 * chapters or projects, and the checks the work services share.
 *
 * A "maker" is a comms lead, designer or volunteer designer: someone a request can be assigned to.
 * "Restricted" means every Studio grant they hold is for a chapter or project (a volunteer).
 */
import { ApiError } from "@/shared/types";
import { evaluate, isActive, loadSubject, recordAuditEvent, type Actor, type DbOrTx, type RequestContext, type Subject } from "@/modules/core/public";
import { StudioPermissions, StudioRoles } from "../../policies";

export interface Viewer {
  constituentId: string;
  subject: Subject;
}

export async function viewerFor(constituentId: string, legacyRoles?: string[]): Promise<Viewer> {
  return { constituentId, subject: await loadSubject(constituentId, legacyRoles) };
}

const isStudioRole = (r: string) => r.startsWith("studio.");

/** Studio roles held right now (an ended volunteer grant no longer counts). */
export function studioGrants(subject: Subject, now = new Date()) {
  return subject.grants.filter((g) => isStudioRole(g.role) && isActive(g, now));
}

export const studioRolesOf = (subject: Subject): string[] => [...new Set(studioGrants(subject).map((g) => g.role))];

export function hasStudioRole(subject: Subject, ...roles: string[]): boolean {
  return studioGrants(subject).some((g) => roles.includes(g.role));
}

/** Holds the permission somewhere global (no scope, no session checks: used for what to show, not to guard a route). */
export const holds = (subject: Subject, permission: string): boolean => evaluate(subject, permission).allowed;

/** Anyone with a Studio role, or read access to Studio's audit (board and UMS oversight). */
export function isStudioStaff(subject: Subject): boolean {
  return studioGrants(subject).length > 0 || holds(subject, StudioPermissions.AUDIT_READ);
}

export const canAssign = (subject: Subject) => holds(subject, StudioPermissions.REQUESTS_ASSIGN);

/** Who may make designs, videos and posts (and so link them to a request or tag a campaign). */
export const canMakeWork = (subject: Subject) =>
  hasStudioRole(subject, StudioRoles.COMMS_LEAD, StudioRoles.DESIGNER, StudioRoles.CONTRIBUTOR, StudioRoles.VOLUNTEER);

/** The chapters and projects a volunteer is limited to, or null when they work across Studio. */
export function scopeLimits(subject: Subject): { chapters: string[]; projects: string[] } | null {
  const grants = studioGrants(subject);
  if (!grants.length || grants.some((g) => g.scope.type !== "chapter" && g.scope.type !== "project")) return null;
  return {
    chapters: [...new Set(grants.filter((g) => g.scope.type === "chapter" && g.scope.id).map((g) => g.scope.id!))],
    projects: [...new Set(grants.filter((g) => g.scope.type === "project" && g.scope.id).map((g) => g.scope.id!))],
  };
}

/** Refuses anyone without a Studio role (Studio turns away everyone else). */
export function requireStaffOrThrow(subject: Subject) {
  if (!isStudioStaff(subject)) throw new ApiError("You don't have access to YPF Studio.", 403, "NOT_STUDIO");
}

export const notFound = (what: string) => new ApiError(`${what} not found`, 404);

/** Names for people ids, as the screens show them. */
export const fullName = (c: { firstName: string; lastName: string; preferredName?: string | null }) =>
  `${c.preferredName || c.firstName} ${c.lastName}`.trim();

/** The signed-in person making a change: who to audit and where the request came from. */
export interface Caller {
  actor: Actor & { type: "USER" };
  request?: RequestContext;
  constituentId: string;
}

/** One audit row in module "studio". `target` and `detail` are what the audit screen shows. */
export async function auditStudio(
  db: DbOrTx,
  caller: Caller,
  action: string,
  resource: { type: string; id: string },
  info: { target: string; detail?: string | null; reason?: string | null; before?: unknown; after?: unknown },
) {
  await recordAuditEvent(db, {
    actor: caller.actor,
    module: "studio",
    action,
    resource,
    before: info.before,
    after: info.after,
    metadata: { target: info.target, detail: info.detail ?? null },
    reason: info.reason ?? undefined,
    request: caller.request,
  });
}
