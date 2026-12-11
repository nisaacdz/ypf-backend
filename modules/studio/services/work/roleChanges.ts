/**
 * Asking for Studio roles to change, through the core role-request engine.
 *
 * The comms lead (`studio.roles.request`) asks; the UMS super admin (`core.roles.approve`) decides, and an approval
 * carries the change out through the normal grant path (scope, separation of duties, audit). Nobody asks about their
 * own roles. One change in the screens can be several core requests (one per role, and per chapter for a volunteer);
 * they are sent, decided and withdrawn together. A volunteer's role request ends a year after it is asked, so
 * volunteer access always has an end date.
 */
import { and, eq, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import {
  activeRoleHolders,
  CorePermissions,
  cancelRoleRequest,
  createRoleRequest,
  decideRoleRequest as decideCore,
  RoleAssignments,
  type SessionAuthState,
} from "@/modules/core/public";
import { addDays, isoDay } from "../../domain/requests";
import { StudioPermissions, StudioRoles } from "../../policies";
import { auditStudio, holds, notFound, type Caller, type Viewer } from "./access";
import { groupOf, groupRequests, liveStudioKeys, studioRequests, toDtos, type StudioRoleRequestDto } from "./roleRequestView";
import { namesOf } from "./people";
import { resolveChapter } from "./ums";

const ALL_ROLES: string[] = Object.values(StudioRoles);
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export interface RoleChangeInput {
  personId: string | null;
  person?: { name: string; email: string; title: string };
  roles: string[];
  chapters: string[];
  reason: string;
}

async function personByEmail(email: string) {
  const e = email.trim().toLowerCase();
  const [c] = await dbClient.db
    .select({ id: Constituents.id })
    .from(Constituents)
    .where(or(sql`lower(${Constituents.email}) = ${e}`, sql`lower(${Constituents.orgEmail}) = ${e}`))
    .limit(1);
  return c?.id ?? null;
}

export async function requestRoleChange(v: Viewer, caller: Caller, auth: SessionAuthState | undefined, input: RoleChangeInput) {
  const roles = [...new Set(input.roles)];
  if (roles.some((r) => !ALL_ROLES.includes(r))) throw new ApiError("Only Studio roles are given here. Board and UMS roles come from the UMS.", 422, "NOT_A_STUDIO_ROLE");
  const reason = input.reason.trim();
  if (reason.length < 5) throw new ApiError("Say why (it goes to the UMS super admin)", 422);
  const volunteer = roles.includes(StudioRoles.VOLUNTEER);
  const chapters = volunteer ? await Promise.all([...new Set(input.chapters)].map(resolveChapter)) : [];
  if (volunteer && !chapters.length) throw new ApiError("Volunteers need a chapter", 422);

  let personId = input.personId;
  if (!personId) {
    if (!roles.length) throw new ApiError("Give them at least one role", 422);
    const email = input.person?.email.trim().toLowerCase() ?? "";
    if (!EMAIL.test(email)) throw new ApiError("Check the email", 422);
    personId = await personByEmail(email);
    if (!personId) throw new ApiError("No UMS account uses that email. They need a UMS account before they can be given Studio roles.", 404, "NO_ACCOUNT");
  } else {
    const [c] = await dbClient.db.select({ id: Constituents.id }).from(Constituents).where(eq(Constituents.id, personId));
    if (!c) throw notFound("Person");
  }
  if (personId === v.constituentId) throw new ApiError("You can't change your own roles. Ask another comms lead.", 403, "SOD_SELF");

  const current = (await liveStudioKeys([personId])).get(personId) ?? [];
  if (!input.personId && current.length) throw new ApiError("They're already on the team. Change their roles instead.", 409, "ALREADY_ON_TEAM");
  const wanted = [
    ...roles.filter((r) => r !== StudioRoles.VOLUNTEER).map((role) => ({ role, scopeType: "global", scopeId: null as string | null })),
    ...chapters.map((c) => ({ role: StudioRoles.VOLUNTEER as string, scopeType: "chapter", scopeId: c.id as string | null })),
  ];
  const k = (x: { role: string; scopeType: string; scopeId: string | null }) => `${x.role}|${x.scopeType}|${x.scopeId ?? ""}`;
  const wantedKeys = new Set(wanted.map(k)), haveKeys = new Set(current.map(k));
  const toRevoke = current.filter((x) => !wantedKeys.has(k(x)));
  const toGrant = wanted.filter((x) => !haveKeys.has(k(x)));
  if (!toRevoke.length && !toGrant.length) throw new ApiError("That's what they already have, so there's nothing to ask for.", 422);
  if (toRevoke.some((x) => x.role === StudioRoles.COMMS_LEAD) && !roles.includes(StudioRoles.COMMS_LEAD)) await requireAnotherLead(personId);
  const pending = (await studioRequests({ status: "PENDING", constituentId: personId })).length;
  if (pending) throw new ApiError("A change for this person is already waiting for the UMS super admin", 409, "ALREADY_PENDING");

  const assignments = toRevoke.length
    ? await dbClient.db.select({ id: RoleAssignments.id, role: RoleAssignments.role, scopeType: RoleAssignments.scopeType, scopeId: RoleAssignments.scopeId }).from(RoleAssignments).where(and(eq(RoleAssignments.constituentId, personId), sql`${RoleAssignments.revokedAt} IS NULL`))
    : [];
  const validUntil = new Date(`${addDays(isoDay(new Date()), 366)}T00:00:00Z`);
  const sent: string[] = [];
  try {
    for (const x of toRevoke) {
      const a = assignments.find((y) => k(y) === k(x));
      if (!a) continue;
      sent.push((await createRoleRequest({ action: "REVOKE", assignmentId: a.id, reason }, caller.actor, caller.request, auth)).id);
    }
    for (const x of toGrant) {
      const scope = x.scopeType === "global" ? undefined : { type: x.scopeType as "chapter", id: x.scopeId };
      const row = await createRoleRequest({ action: "GRANT", constituentId: personId, role: x.role, scope, validUntil: x.role === StudioRoles.VOLUNTEER ? validUntil : null, reason }, caller.actor, caller.request, auth);
      sent.push(row.id);
    }
  } catch (err) {
    // Never leave half a change waiting for the UMS.
    await Promise.allSettled(sent.map((id) => cancelRoleRequest(id, caller.actor, caller.request)));
    throw err;
  }
  const name = (await namesOf([personId]))[personId] ?? "Someone";
  await auditStudio(dbClient.db, caller, "studio.roles_change_requested", { type: "constituent", id: personId }, { target: name, detail: `${[...new Set(current.map((c) => c.role))].join(", ") || "none"} → ${roles.join(", ") || "removed from Studio"}`, reason });
  const group = await groupOf(sent[0]);
  const { rows, names } = await toDtos(group ? [group] : []);
  return { request: rows[0] as StudioRoleRequestDto, names };
}

/** Studio always keeps at least one comms lead. */
async function requireAnotherLead(personId: string) {
  const leads = (await activeRoleHolders(StudioRoles.COMMS_LEAD)).filter((id) => id !== personId);
  if (!leads.length) throw new ApiError("Studio needs at least one comms lead", 409, "LAST_LEAD");
}

/** The comms lead (who asks) and the UMS super admin (who decides) see role changes. */
export async function listRoleChanges(v: Viewer) {
  if (!holds(v.subject, StudioPermissions.ROLES_REQUEST) && !holds(v.subject, CorePermissions.ROLES_APPROVE)) return { rows: [], names: {} };
  const groups = groupRequests(await studioRequests());
  return toDtos(groups.slice(0, 60));
}

export async function decideRoleChange(v: Viewer, caller: Caller, id: string, approve: boolean, comment: string) {
  if (!holds(v.subject, CorePermissions.ROLES_APPROVE)) throw new ApiError("Only the UMS super admin approves role changes.", 403, "FORBIDDEN");
  const group = await groupOf(id);
  if (!group) throw notFound("Role change");
  const waiting = group.filter((r) => r.status === "PENDING");
  if (!waiting.length) throw new ApiError("This isn't waiting for a decision", 409);
  const first = group[0];
  if (first.requestedBy === v.constituentId || first.constituentId === v.constituentId) throw new ApiError("Someone else must decide this", 403, "SOD_SELF_APPROVAL");
  const why = comment.trim();
  if (!approve && why.length < 5) throw new ApiError("Say why you're declining", 422);
  if (approve && waiting.some((r) => r.action === "REVOKE" && r.role === StudioRoles.COMMS_LEAD) && !waiting.some((r) => r.action === "GRANT" && r.role === StudioRoles.COMMS_LEAD)) {
    await requireAnotherLead(first.constituentId);
  }
  for (const r of waiting) await decideCore(r.id, { decision: approve ? "APPROVE" : "DECLINE", comment: why || undefined }, caller.actor, caller.request);
  const name = (await namesOf([first.constituentId]))[first.constituentId] ?? "Someone";
  await auditStudio(dbClient.db, caller, approve ? "studio.roles_change_approved" : "studio.roles_change_declined", { type: "constituent", id: first.constituentId }, { target: name, detail: waiting.map((r) => `${r.action === "GRANT" ? "+" : "-"}${r.role}`).join(", "), reason: why || null });
  const { rows, names } = await toDtos([(await groupOf(id))!]);
  return { request: rows[0], names };
}

export async function withdrawRoleChange(v: Viewer, caller: Caller, id: string) {
  const group = await groupOf(id);
  if (!group || group[0].requestedBy !== v.constituentId) throw notFound("Role change");
  const waiting = group.filter((r) => r.status === "PENDING");
  if (!waiting.length) throw new ApiError("Only a waiting request can be withdrawn", 409);
  for (const r of waiting) await cancelRoleRequest(r.id, caller.actor, caller.request);
  const name = (await namesOf([group[0].constituentId]))[group[0].constituentId] ?? "Someone";
  await auditStudio(dbClient.db, caller, "studio.roles_change_withdrawn", { type: "constituent", id: group[0].constituentId }, { target: name });
}
