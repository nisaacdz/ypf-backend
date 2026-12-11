/**
 * Studio role changes as the screens show them: one entry per change someone asked for.
 *
 * The core engine takes one request per role (and per chapter for a volunteer). Requests made together by the
 * same person for the same reason within a few seconds are shown, decided and withdrawn as one.
 */
import { and, inArray, isNull, like } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { listRoleRequests, RoleAssignments, type RoleRequestRow } from "@/modules/core/public";
import { StudioRoles } from "../../policies";
import { fullName } from "./access";
import { namesOf } from "./people";
import { chapterNames, projectTitles } from "./ums";

export interface StudioRoleRequestDto {
  id: string;
  personId: string | null;
  person: { name: string; email: string; title: string };
  rolesBefore: string[];
  roles: string[];
  chapters: string[];
  reason: string;
  requestedBy: string;
  requestedAt: string;
  status: "PENDING" | "APPROVED" | "DECLINED" | "WITHDRAWN";
  decidedBy: string | null;
  decidedAt: string | null;
  comment: string | null;
}

export type Group = RoleRequestRow[];
const WINDOW_MS = 30_000;
const keyOf = (x: { role: string; scopeType: string; scopeId: string | null }) => `${x.role}|${x.scopeType}|${x.scopeId ?? ""}`;
const STATUS = { PENDING: "PENDING", APPROVED: "APPROVED", DECLINED: "DECLINED", CANCELLED: "WITHDRAWN" } as const;

/** Splits requests (any order) into the changes they were made as. */
export function groupRequests(rows: RoleRequestRow[]): Group[] {
  const sorted = [...rows].sort((a, b) => a.requestedAt.getTime() - b.requestedAt.getTime());
  const groups: Group[] = [];
  for (const r of sorted) {
    const g = groups.find((x) => {
      const last = x[x.length - 1];
      return last.constituentId === r.constituentId && last.requestedBy === r.requestedBy && last.reason === r.reason && r.requestedAt.getTime() - last.requestedAt.getTime() <= WINDOW_MS;
    });
    if (g) g.push(r);
    else groups.push([r]);
  }
  return groups;
}

/** The core requests for Studio roles, newest first. */
export async function studioRequests(filter: { status?: "PENDING" | "APPROVED" | "DECLINED" | "CANCELLED"; constituentId?: string } = {}): Promise<RoleRequestRow[]> {
  return listRoleRequests({ module: "studio", ...filter }, null);
}

export async function liveStudioKeys(constituentIds: string[]): Promise<Map<string, { role: string; scopeType: string; scopeId: string | null }[]>> {
  const out = new Map<string, { role: string; scopeType: string; scopeId: string | null }[]>();
  if (!constituentIds.length) return out;
  const rows = await dbClient.db
    .select({ constituentId: RoleAssignments.constituentId, role: RoleAssignments.role, scopeType: RoleAssignments.scopeType, scopeId: RoleAssignments.scopeId })
    .from(RoleAssignments)
    .where(and(inArray(RoleAssignments.constituentId, constituentIds), like(RoleAssignments.role, "studio.%"), isNull(RoleAssignments.revokedAt)));
  for (const r of rows) out.set(r.constituentId, [...(out.get(r.constituentId) ?? []), r]);
  return out;
}

export async function toDtos(groups: Group[]): Promise<{ rows: StudioRoleRequestDto[]; names: Record<string, string> }> {
  const people = [...new Set(groups.map((g) => g[0].constituentId))];
  const [holding, who, names] = await Promise.all([
    liveStudioKeys(people),
    people.length
      ? dbClient.db
          .select({ id: Constituents.id, firstName: Constituents.firstName, lastName: Constituents.lastName, preferredName: Constituents.preferredName, email: Constituents.email, orgEmail: Constituents.orgEmail, occupation: Constituents.occupation })
          .from(Constituents)
          .where(inArray(Constituents.id, people))
      : Promise.resolve([]),
    namesOf(groups.flatMap((g) => g.flatMap((r) => [r.constituentId, r.requestedBy, r.decidedBy]))),
  ]);
  const scoped = [...[...holding.values()].flat(), ...groups.flat()];
  const ofType = (t: string) => scoped.filter((k) => k.scopeType === t && k.scopeId).map((k) => k.scopeId!);
  const [chapters, projects] = await Promise.all([chapterNames(ofType("chapter")), projectTitles(ofType("project"))]);
  const person = new Map(who.map((p) => [p.id, { name: fullName(p), email: p.orgEmail ?? p.email ?? "", title: p.occupation ?? "" }]));

  const rows = groups.map((g) => {
    const first = g[0];
    const statuses = new Set(g.map((r) => r.status));
    const status = STATUS[(statuses.has("PENDING") ? "PENDING" : first.status) as keyof typeof STATUS];
    const now = holding.get(first.constituentId) ?? [];
    const grants = g.filter((r) => r.action === "GRANT" && r.status !== "CANCELLED" && r.status !== "DECLINED");
    const revokes = g.filter((r) => r.action === "REVOKE" && r.status !== "CANCELLED" && r.status !== "DECLINED");
    const gk = new Set(grants.map(keyOf)), rk = new Set(revokes.map(keyOf));
    let before = now, after = now;
    if (status === "PENDING") after = [...new Map([...now, ...grants].map((x) => [keyOf(x), x])).values()].filter((x) => !rk.has(keyOf(x)));
    else if (status === "APPROVED") before = [...new Map([...now.filter((x) => !gk.has(keyOf(x))), ...revokes].map((x) => [keyOf(x), x])).values()];
    const roles = (list: { role: string }[]) => [...new Set(list.map((x) => x.role))];
    const last = g[g.length - 1];
    return {
      id: first.id,
      personId: first.constituentId,
      person: person.get(first.constituentId) ?? { name: names[first.constituentId] ?? "Someone", email: "", title: "" },
      rolesBefore: roles(before),
      roles: roles(after),
      chapters: after.filter((x) => x.role === StudioRoles.VOLUNTEER).map((x) => (x.scopeType === "chapter" ? (chapters.get(x.scopeId ?? "") ?? "Chapter") : x.scopeType === "project" ? `Project: ${projects.get(x.scopeId ?? "") ?? "Project"}` : "")).filter(Boolean),
      reason: first.reason,
      requestedBy: first.requestedBy,
      requestedAt: first.requestedAt.toISOString(),
      status,
      decidedBy: last.decidedBy,
      decidedAt: last.decidedAt?.toISOString() ?? null,
      comment: last.decisionComment,
    };
  });
  return { rows: rows.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt)), names };
}

/** The change a request belongs to, with every request in it. */
export async function groupOf(requestId: string): Promise<Group | null> {
  const all = await studioRequests();
  const target = all.find((r) => r.id === requestId);
  if (!target) return null;
  return groupRequests(all.filter((r) => r.constituentId === target.constituentId)).find((g) => g.some((r) => r.id === requestId)) ?? null;
}
