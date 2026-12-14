/** Incidents as the screens see them: reference numbers, names beside ids, counts, and who may read which one. */
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { PulseIncidentEvents, PulseIncidentLinks, PulseIncidentReviews, PulseIncidentTasks, PulseIncidents } from "../../../db/schema";
import { PulsePermissions } from "../../../policies";
import { findingsConnected } from "../../findingHub";
import { statusPageConnected } from "../../statusHub";
import { holds, namesOf, notFound, type Viewer } from "../access";

export type Incident = typeof PulseIncidents.$inferSelect;
export type IncidentTask = typeof PulseIncidentTasks.$inferSelect;
export const STAGES = ["detect", "triage", "contain", "recover", "review", "closed"] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_LABEL: Record<Stage, string> = { detect: "Detected", triage: "Triage", contain: "Contain", recover: "Recover", review: "Review", closed: "Closed" };
export const refOf = (n: number) => `INC-${String(n).padStart(4, "0")}`;
export const iso = (d: Date | null) => (d ? d.toISOString() : null);

export interface IncidentItem {
  id: string; ref: string; title: string; summary: string; severity: Incident["severity"]; status: Stage; category: Incident["category"]; drill: boolean;
  commanderId: string | null; commander: string | null; openedBy: string | null; services: string[]; personalData: boolean;
  openedAt: string; startedAt: string | null; triagedAt: string | null; containedAt: string | null; recoveredAt: string | null; closedAt: string | null;
  tasks: { open: number; done: number };
}

async function taskCounts(ids: string[]): Promise<Map<string, { open: number; done: number }>> {
  const out = new Map<string, { open: number; done: number }>();
  if (!ids.length) return out;
  const rows = await dbClient.db
    .select({ id: PulseIncidentTasks.incidentId, open: sql<number>`count(*) filter (where ${PulseIncidentTasks.doneAt} is null)::int`, done: sql<number>`count(*) filter (where ${PulseIncidentTasks.doneAt} is not null)::int` })
    .from(PulseIncidentTasks)
    .where(inArray(PulseIncidentTasks.incidentId, ids))
    .groupBy(PulseIncidentTasks.incidentId);
  for (const r of rows) out.set(r.id, { open: r.open, done: r.done });
  return out;
}

export async function toItems(rows: Incident[]): Promise<IncidentItem[]> {
  const [names, counts] = await Promise.all([namesOf(rows.flatMap((r) => [r.commanderId, r.openedBy])), taskCounts(rows.map((r) => r.id))]);
  return rows.map((r) => ({
    id: r.id, ref: refOf(r.refNo), title: r.title, summary: r.summary, severity: r.severity, status: r.status as Stage, category: r.category, drill: r.drill,
    commanderId: r.commanderId, commander: r.commanderId ? (names[r.commanderId] ?? "Someone") : null, openedBy: r.openedBy ? (names[r.openedBy] ?? "Someone") : null,
    services: r.services, personalData: r.personalData, openedAt: r.openedAt.toISOString(), startedAt: iso(r.startedAt), triagedAt: iso(r.triagedAt),
    containedAt: iso(r.containedAt), recoveredAt: iso(r.recoveredAt), closedAt: iso(r.closedAt), tasks: counts.get(r.id) ?? { open: 0, done: 0 },
  }));
}

/** Everyone with the incidents permission reads all; anyone else reads only the incidents they command or have a task in. */
export async function visibleFilter(v: Viewer) {
  if (holds(v.subject, PulsePermissions.INCIDENTS_MANAGE)) return undefined;
  const mine = await dbClient.db.select({ id: PulseIncidentTasks.incidentId }).from(PulseIncidentTasks).where(eq(PulseIncidentTasks.ownerId, v.constituentId));
  const ids = [...new Set(mine.map((m) => m.id))];
  return or(eq(PulseIncidents.commanderId, v.constituentId), ids.length ? inArray(PulseIncidents.id, ids) : sql`false`);
}

const likeTitleOrRef = (q: string) => {
  const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
  return sql`(${PulseIncidents.title} ilike ${like} or ('INC-' || lpad(${PulseIncidents.refNo}::text, 4, '0')) ilike ${like})`;
};

export async function listIncidents(v: Viewer, f: { status?: "open" | "closed" | Stage; q?: string }) {
  const where = [
    await visibleFilter(v),
    f.status === "open" ? sql`${PulseIncidents.status} <> 'closed'` : f.status === "closed" ? eq(PulseIncidents.status, "closed") : f.status ? eq(PulseIncidents.status, f.status) : undefined,
    f.q ? likeTitleOrRef(f.q) : undefined,
  ].filter((x) => x !== undefined);
  const rows = await dbClient.db.select().from(PulseIncidents).where(and(...where)).orderBy(desc(PulseIncidents.openedAt)).limit(300);
  return toItems(rows);
}

export async function requireIncident(id: string, db: DbOrTx = dbClient.db): Promise<Incident> {
  const [row] = await db.select().from(PulseIncidents).where(eq(PulseIncidents.id, id));
  if (!row) throw notFound("Incident");
  return row;
}

/** Throws 404 (not 403) for an incident the person has no part in, so a guess learns nothing. */
export async function requireVisible(v: Viewer, id: string): Promise<Incident> {
  const row = await requireIncident(id);
  if (holds(v.subject, PulsePermissions.INCIDENTS_MANAGE) || row.commanderId === v.constituentId) return row;
  const [mine] = await dbClient.db.select({ id: PulseIncidentTasks.id }).from(PulseIncidentTasks).where(and(eq(PulseIncidentTasks.incidentId, id), eq(PulseIncidentTasks.ownerId, v.constituentId))).limit(1);
  if (!mine) throw new ApiError("Incident not found", 404);
  return row;
}

export async function incidentDetail(v: Viewer, id: string) {
  const row = await requireVisible(v, id);
  const [links, events, tasks, [review], [item]] = await Promise.all([
    dbClient.db.select().from(PulseIncidentLinks).where(eq(PulseIncidentLinks.incidentId, id)).orderBy(asc(PulseIncidentLinks.addedAt)),
    dbClient.db.select().from(PulseIncidentEvents).where(eq(PulseIncidentEvents.incidentId, id)).orderBy(asc(PulseIncidentEvents.at)),
    dbClient.db.select().from(PulseIncidentTasks).where(eq(PulseIncidentTasks.incidentId, id)).orderBy(asc(PulseIncidentTasks.createdAt), asc(PulseIncidentTasks.stepNo)),
    dbClient.db.select().from(PulseIncidentReviews).where(eq(PulseIncidentReviews.incidentId, id)),
    toItems([row]),
  ]);
  const names = await namesOf([...events.map((e) => e.actorId), ...tasks.flatMap((t) => [t.ownerId, t.doneBy]), ...links.map((l) => l.addedBy), review?.updatedBy, review?.publishedBy]);
  const nm = (x: string | null) => (x ? (names[x] ?? "Someone") : null);
  return {
    ...item,
    links: links.map((l) => ({ id: l.id, kind: l.kind, refId: l.refId, label: l.label, href: l.href, meta: l.meta, addedBy: nm(l.addedBy), addedAt: l.addedAt.toISOString() })),
    events: events.map((e) => ({ id: e.id, at: e.at.toISOString(), kind: e.kind, by: nm(e.actorId) ?? "Pulse", text: e.text, data: e.data })),
    taskList: tasks.map((t) => ({ id: t.id, title: t.title, detail: t.detail, ownerId: t.ownerId, owner: nm(t.ownerId), dueAt: iso(t.dueAt), source: t.source, playbook: t.playbookKey, step: t.stepNo, needsPin: t.needsPin, done: !!t.doneAt, doneAt: iso(t.doneAt), doneBy: nm(t.doneBy) })),
    playbooks: [...new Set(tasks.map((t) => t.playbookKey).filter((k): k is string => !!k))],
    review: review ? { whatHappened: review.whatHappened, impact: review.impact, wentWell: review.wentWell, toChange: review.toChange, followUps: review.followUps, aiDrafted: review.aiDrafted, updatedBy: nm(review.updatedBy), updatedAt: review.updatedAt.toISOString(), publishedBy: nm(review.publishedBy), publishedAt: iso(review.publishedAt) } : null,
    reviewRequired: !row.drill && row.severity !== "sev3",
    statusPageConnected: statusPageConnected(),
    findingsConnected: findingsConnected(),
  };
}
export type IncidentDetail = Awaited<ReturnType<typeof incidentDetail>>;

/** Incidents the person is the commander of or has an open task in, that aren't closed (the "needs you" list). */
export async function activeFor(constituentId: string) {
  const commanded = await dbClient.db.select().from(PulseIncidents).where(and(eq(PulseIncidents.commanderId, constituentId), sql`${PulseIncidents.status} <> 'closed'`, eq(PulseIncidents.drill, false)));
  const tasks = await dbClient.db
    .select({ t: PulseIncidentTasks, i: PulseIncidents })
    .from(PulseIncidentTasks)
    .innerJoin(PulseIncidents, eq(PulseIncidents.id, PulseIncidentTasks.incidentId))
    .where(and(eq(PulseIncidentTasks.ownerId, constituentId), isNull(PulseIncidentTasks.doneAt), sql`${PulseIncidents.status} <> 'closed'`));
  return { commanded, tasks };
}
