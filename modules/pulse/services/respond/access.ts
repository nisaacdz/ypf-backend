/**
 * Who someone is in Pulse's respond area: their roles, what they may do, names for screens, and the audit helper.
 * Permissions are checked on the server here and in the routers; the screens only decide what to show.
 */
import { inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import { evaluate, isActive, loadSubject, recordAuditEvent, type Actor, type DbOrTx, type RequestContext, type Subject } from "@/modules/core/public";
import { PulsePermissions, PulseRoles } from "../../policies";

export interface Viewer {
  constituentId: string;
  subject: Subject;
}

export async function viewerFor(constituentId: string): Promise<Viewer> {
  return { constituentId, subject: await loadSubject(constituentId) };
}

/** Pulse roles held right now. */
export const pulseRolesOf = (subject: Subject): string[] =>
  [...new Set(subject.grants.filter((g) => g.role.startsWith("pulse.") && isActive(g, new Date())).map((g) => g.role))];

/** Holds the permission somewhere global (what to show and which rows to include; routes also check). */
export const holds = (subject: Subject, permission: string): boolean => evaluate(subject, permission).allowed;

const TEAM_ROLES: string[] = [PulseRoles.LEAD, PulseRoles.ANALYST, PulseRoles.ENGINEER, PulseRoles.RESPONDER];
/** On the technical team (not just the board). */
export const isTechnical = (subject: Subject): boolean => pulseRolesOf(subject).some((r) => TEAM_ROLES.includes(r));
export const isLead = (subject: Subject): boolean => pulseRolesOf(subject).includes(PulseRoles.LEAD);
/** Lead and on-call responders open Sev 1 incidents (Release 2 rules). */
export const canOpenSev1 = (subject: Subject): boolean => pulseRolesOf(subject).some((r) => r === PulseRoles.LEAD || r === PulseRoles.RESPONDER);

export function requireTechnical(subject: Subject): void {
  if (!isTechnical(subject)) throw new ApiError("This is for the technical team.", 403, "NOT_TECHNICAL");
}
export const needPermission = (subject: Subject, permission: string, message: string): void => {
  if (!holds(subject, permission)) throw new ApiError(message, 403, "FORBIDDEN");
};
export const canManageIncidents = (subject: Subject) => holds(subject, PulsePermissions.INCIDENTS_MANAGE);

export const notFound = (what: string) => new ApiError(`${what} not found`, 404);

export const fullName = (c: { firstName: string; lastName: string; preferredName?: string | null }) =>
  `${c.preferredName || c.firstName} ${c.lastName}`.trim();

export async function namesOf(ids: (string | null | undefined)[]): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (!unique.length) return {};
  const rows = await dbClient.db
    .select({ id: Constituents.id, firstName: Constituents.firstName, lastName: Constituents.lastName, preferredName: Constituents.preferredName })
    .from(Constituents)
    .where(inArray(Constituents.id, unique));
  return Object.fromEntries(rows.map((r) => [r.id, fullName(r)]));
}

/** The signed-in person making a change: who to audit and where the request came from. */
export interface Caller {
  actor: Actor & { type: "USER" };
  request?: RequestContext;
  constituentId: string;
}

/** One audit row in module "pulse". `target` and `detail` are what the audit screen shows. */
export async function auditPulse(
  db: DbOrTx,
  caller: Caller,
  action: string,
  resource: { type: string; id: string },
  info: { target: string; detail?: string | null; reason?: string | null; before?: unknown; after?: unknown },
): Promise<void> {
  await recordAuditEvent(db, {
    actor: caller.actor,
    module: "pulse",
    action,
    resource,
    before: info.before,
    after: info.after,
    metadata: { target: info.target, detail: info.detail ?? null },
    reason: info.reason ?? undefined,
    request: caller.request,
  });
}
