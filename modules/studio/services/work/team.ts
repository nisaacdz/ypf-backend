/** The Studio team: who holds Studio roles (and for which chapters), who can be given work, and who you are in Studio. */
import { and, gt, inArray, isNull, like, lte, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { CoreRoles, RoleAssignments } from "@/modules/core/public";
import { StudioRoles } from "../../policies";
import { fullName, scopeLimits, studioRolesOf, type Viewer } from "./access";
import { chapterNames, projectTitles } from "./ums";

type Assignment = typeof RoleAssignments.$inferSelect;

/** Studio assignments in force today (not removed, not ended, already started). */
async function liveStudioAssignments(roles?: string[]): Promise<Assignment[]> {
  const now = new Date();
  return dbClient.db
    .select()
    .from(RoleAssignments)
    .where(
      and(
        like(RoleAssignments.role, "studio.%"),
        roles?.length ? inArray(RoleAssignments.role, roles) : undefined,
        isNull(RoleAssignments.revokedAt),
        lte(RoleAssignments.validFrom, now),
        or(isNull(RoleAssignments.validUntil), gt(RoleAssignments.validUntil, now)),
      ),
    )
    .limit(2000);
}

async function labels(rows: Assignment[]) {
  const [chapters, projects] = await Promise.all([
    chapterNames(rows.filter((r) => r.scopeType === "chapter" && r.scopeId).map((r) => r.scopeId!)),
    projectTitles(rows.filter((r) => r.scopeType === "project" && r.scopeId).map((r) => r.scopeId!)),
  ]);
  return (a: Assignment) => (a.scopeType === "chapter" ? (chapters.get(a.scopeId ?? "") ?? "Chapter") : a.scopeType === "project" ? `Project: ${projects.get(a.scopeId ?? "") ?? "Project"}` : null);
}

async function people(ids: string[]) {
  if (!ids.length) return new Map<string, { name: string; email: string; title: string }>();
  const rows = await dbClient.db
    .select({ id: Constituents.id, firstName: Constituents.firstName, lastName: Constituents.lastName, preferredName: Constituents.preferredName, email: Constituents.email, orgEmail: Constituents.orgEmail, occupation: Constituents.occupation })
    .from(Constituents)
    .where(inArray(Constituents.id, ids));
  return new Map(rows.map((r) => [r.id, { name: fullName(r), email: r.orgEmail ?? r.email ?? "", title: r.occupation ?? "" }]));
}

/** The last day someone has access (the assignment ends at the start of the day after). */
const lastDay = (d: Date) => new Date(d.getTime() - 1).toISOString().slice(0, 10);

/** People a request can be assigned to: the comms lead, designers and volunteer designers. */
export async function makers() {
  const rows = await liveStudioAssignments([StudioRoles.COMMS_LEAD, StudioRoles.DESIGNER, StudioRoles.VOLUNTEER]);
  const byPerson = new Map<string, Assignment[]>();
  for (const r of rows) byPerson.set(r.constituentId, [...(byPerson.get(r.constituentId) ?? []), r]);
  const [who, label] = await Promise.all([people([...byPerson.keys()]), labels(rows)]);
  return [...byPerson.entries()]
    .map(([id, list]) => ({
      id,
      name: who.get(id)?.name ?? "Someone",
      // Limited to chapters only when every grant they hold is for one.
      chapters: list.every((a) => a.scopeType !== "global" && a.scopeType !== "entity") ? [...new Set(list.map(label).filter((x): x is string => !!x))] : null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface TeamMember { id: string; name: string; email: string; title: string; roles: string[]; chapters: string[] | null; kind: "staff" | "volunteer"; until: string | null }

export async function team(): Promise<TeamMember[]> {
  const rows = await liveStudioAssignments();
  const byPerson = new Map<string, Assignment[]>();
  for (const r of rows) byPerson.set(r.constituentId, [...(byPerson.get(r.constituentId) ?? []), r]);
  const [who, label] = await Promise.all([people([...byPerson.keys()]), labels(rows)]);
  return [...byPerson.entries()]
    .map(([id, list]) => {
      const roles = [...new Set(list.map((a) => a.role))];
      const scoped = list.filter((a) => a.role === StudioRoles.VOLUNTEER);
      const ends = scoped.map((a) => a.validUntil).filter((d): d is Date => !!d);
      const p = who.get(id);
      const volunteerOnly = roles.length === 1 && roles[0] === StudioRoles.VOLUNTEER;
      return {
        id,
        name: p?.name ?? "Someone",
        email: p?.email ?? "",
        title: p?.title || (volunteerOnly ? "Volunteer designer" : ""),
        roles,
        chapters: scoped.length ? [...new Set(scoped.map(label).filter((x): x is string => !!x))] : null,
        kind: volunteerOnly ? ("volunteer" as const) : ("staff" as const),
        until: ends.length ? lastDay(new Date(Math.max(...ends.map((d) => d.getTime())))) : null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Who the signed-in person is in Studio: their roles (Studio's, plus board and UMS oversight) and, for a volunteer, their chapters. */
export async function whoAmI(v: Viewer) {
  const oversight = [CoreRoles.BOARD_MEMBER, CoreRoles.OVERSIGHT_ADMIN] as string[];
  const now = Date.now();
  const held = v.subject.grants.filter((g) => oversight.includes(g.role) && g.validFrom.getTime() <= now && (!g.validUntil || g.validUntil.getTime() > now)).map((g) => g.role);
  const limits = scopeLimits(v.subject);
  let chapters: string[] | null = null;
  if (limits) {
    const [c, p] = await Promise.all([chapterNames(limits.chapters), projectTitles(limits.projects)]);
    chapters = [...limits.chapters.map((id) => c.get(id) ?? "Chapter"), ...limits.projects.map((id) => `Project: ${p.get(id) ?? "Project"}`)];
  }
  return { roles: [...new Set([...studioRolesOf(v.subject), ...held])], chapters };
}
