/**
 * Volunteer designers: time-limited access to some chapters or projects.
 *
 * An invite is a row here plus one core role assignment (`studio.volunteer`) per chapter or project, each with
 * `valid_until` the day after the last day, so access ends by itself and the policy engine never sees an expired
 * grant. The comms lead (`studio.volunteers.manage`) invites directly; the UMS confirms the person is an active
 * volunteer first. Revoking ends the core assignments at once. The end date is required and at most a year ahead.
 */
import { and, desc, eq, inArray, isNull, or, gt, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents, Volunteers } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import { grantRoleInTx, RoleAssignments, revokeRoleInTx } from "@/modules/core/public";
import { StudioVolunteerGrants } from "../../db/schema";
import { addDays, isoDay } from "../../domain/requests";
import { StudioPermissions, StudioRoles } from "../../policies";
import { auditStudio, fullName, holds, notFound, type Caller, type Viewer } from "./access";
import { namesOf } from "./people";
import { chapterNames, projectTitles, resolveChapter, resolveProject } from "./ums";

export interface VolunteerGrantDto {
  id: string;
  constituentId: string;
  name: string;
  email: string;
  chapters: string[];
  expiresAt: string;
  grantedBy: string;
  revokedAt: string | null;
}

export interface InviteInput {
  email: string;
  chapters?: string[];
  projects?: string[];
  expiresAt: string;
}

const MAX_DAYS = 366;

/** Chapter names, then project titles ("Project: …"), as the screens list a grant's scope. */
async function scopeLabels(rows: { chapterIds: string[]; projectIds: string[] }[]): Promise<{ chapters: Map<string, string>; projects: Map<string, string> }> {
  const [chapters, projects] = await Promise.all([chapterNames(rows.flatMap((r) => r.chapterIds)), projectTitles(rows.flatMap((r) => r.projectIds))]);
  return { chapters, projects };
}

export async function listVolunteers(v: Viewer): Promise<{ rows: VolunteerGrantDto[]; names: Record<string, string> }> {
  if (!holds(v.subject, StudioPermissions.VOLUNTEERS_MANAGE) && !holds(v.subject, StudioPermissions.AUDIT_READ)) {
    throw new ApiError("Only the comms lead and board oversight see volunteer access", 403);
  }
  const grants = await dbClient.db
    .select({ g: StudioVolunteerGrants, first: Constituents.firstName, last: Constituents.lastName, pref: Constituents.preferredName, email: Constituents.email, orgEmail: Constituents.orgEmail })
    .from(StudioVolunteerGrants)
    .innerJoin(Constituents, eq(Constituents.id, StudioVolunteerGrants.personId))
    .orderBy(desc(StudioVolunteerGrants.createdAt))
    .limit(300);
  const labels = await scopeLabels(grants.map((x) => x.g));
  const names = await namesOf(grants.flatMap((x) => [x.g.personId, x.g.grantedBy]));
  return {
    names,
    rows: grants.map(({ g, first, last, pref, email, orgEmail }) => ({
      id: g.id,
      constituentId: g.personId,
      name: fullName({ firstName: first, lastName: last, preferredName: pref }),
      email: orgEmail ?? email ?? "",
      chapters: [...g.chapterIds.map((c) => labels.chapters.get(c) ?? "Chapter"), ...g.projectIds.map((p) => `Project: ${labels.projects.get(p) ?? "Project"}`)],
      expiresAt: g.expiresAt,
      grantedBy: g.grantedBy ?? "system",
      revokedAt: g.revokedAt?.toISOString() ?? null,
    })),
  };
}

async function personByEmail(email: string) {
  const e = email.trim().toLowerCase();
  const [c] = await dbClient.db
    .select({ id: Constituents.id })
    .from(Constituents)
    .where(or(sql`lower(${Constituents.email}) = ${e}`, sql`lower(${Constituents.orgEmail}) = ${e}`))
    .limit(1);
  return c ?? null;
}

export async function inviteVolunteer(v: Viewer, caller: Caller, input: InviteInput): Promise<string> {
  if (!holds(v.subject, StudioPermissions.VOLUNTEERS_MANAGE)) throw new ApiError("Only the comms lead invites volunteers", 403);
  const today = isoDay(new Date());
  if (!input.expiresAt || input.expiresAt <= today || input.expiresAt > addDays(today, MAX_DAYS)) {
    throw new ApiError("Set an end date within the next year", 422, "BAD_END_DATE");
  }
  if (!input.chapters?.length && !input.projects?.length) throw new ApiError("Choose at least one chapter or project", 422);

  const person = await personByEmail(input.email);
  if (!person) throw new ApiError("No YPF account uses that email. They need to be registered in the UMS first.", 404, "NO_ACCOUNT");
  if (person.id === v.constituentId) throw new ApiError("You can't give yourself access", 403, "SOD_SELF");
  const [vol] = await dbClient.db
    .select({ id: Volunteers.id })
    .from(Volunteers)
    .where(and(eq(Volunteers.constituentId, person.id), or(isNull(Volunteers.endedAt), gt(Volunteers.endedAt, new Date()))))
    .limit(1);
  if (!vol) throw new ApiError("The UMS doesn't list them as an active volunteer. Ask the chapter to register them first.", 422, "NOT_A_VOLUNTEER");

  const chapters = await Promise.all([...new Set(input.chapters ?? [])].map(resolveChapter));
  const projects = await Promise.all([...new Set(input.projects ?? [])].map(resolveProject));
  const dup = await dbClient.db
    .select({ id: StudioVolunteerGrants.id })
    .from(StudioVolunteerGrants)
    .where(and(eq(StudioVolunteerGrants.personId, person.id), isNull(StudioVolunteerGrants.revokedAt), sql`${StudioVolunteerGrants.expiresAt} >= ${today}`));
  if (dup.length) throw new ApiError("They already have volunteer access. Remove it first to change the chapters or the end date.", 409, "ALREADY_GRANTED");

  // Valid through the last day: ends at the start of the next one (UTC, which is Accra time).
  const validUntil = new Date(`${addDays(input.expiresAt, 1)}T00:00:00Z`);
  const label = [...chapters.map((c) => c.name), ...projects.map((p) => `project ${p.title}`)].join(", ");
  return dbClient.db.transaction(async (tx) => {
    const assignmentIds: string[] = [];
    const scopes = [...chapters.map((c) => ({ type: "chapter" as const, id: c.id })), ...projects.map((p) => ({ type: "project" as const, id: p.id }))];
    for (const scope of scopes) {
      const row = await grantRoleInTx(tx, { constituentId: person.id, role: StudioRoles.VOLUNTEER, scope, validUntil, reason: "Volunteer designer access" }, caller.actor, caller.request);
      assignmentIds.push(row.id);
    }
    const [g] = await tx
      .insert(StudioVolunteerGrants)
      .values({ personId: person.id, chapterIds: chapters.map((c) => c.id), projectIds: projects.map((p) => p.id), assignmentIds, grantedBy: v.constituentId, expiresAt: input.expiresAt })
      .returning({ id: StudioVolunteerGrants.id });
    const name = (await namesOf([person.id]))[person.id] ?? "A volunteer";
    await auditStudio(tx, caller, "studio.volunteer_invited", { type: "volunteer_grant", id: g.id }, { target: name, detail: `${label} until ${input.expiresAt}`, after: { personId: person.id, chapters: chapters.map((c) => c.id), projects: projects.map((p) => p.id), expiresAt: input.expiresAt } });
    return g.id;
  });
}

export async function revokeVolunteer(v: Viewer, caller: Caller, id: string): Promise<void> {
  if (!holds(v.subject, StudioPermissions.VOLUNTEERS_MANAGE)) throw new ApiError("Only the comms lead removes volunteer access", 403);
  await dbClient.db.transaction(async (tx) => {
    const [g] = await tx.select().from(StudioVolunteerGrants).where(eq(StudioVolunteerGrants.id, id)).for("update");
    if (!g) throw notFound("Volunteer access");
    if (g.revokedAt) throw new ApiError("Their access was already removed", 409);
    const live = g.assignmentIds.length
      ? await tx.select({ id: RoleAssignments.id }).from(RoleAssignments).where(and(inArray(RoleAssignments.id, g.assignmentIds), isNull(RoleAssignments.revokedAt)))
      : [];
    for (const a of live) await revokeRoleInTx(tx, a.id, "Volunteer access removed", caller.actor, caller.request);
    await tx.update(StudioVolunteerGrants).set({ revokedAt: new Date(), revokedBy: v.constituentId }).where(eq(StudioVolunteerGrants.id, id));
    const name = (await namesOf([g.personId]))[g.personId] ?? "A volunteer";
    await auditStudio(tx, caller, "studio.volunteer_revoked", { type: "volunteer_grant", id }, { target: name, detail: null });
  });
}
