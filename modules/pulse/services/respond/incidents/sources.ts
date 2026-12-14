/**
 * Incidents' contribution to the shared inbox: what happened on incidents you run or have a task in (worked out from the
 * timeline when asked), and the "needs you" list: incidents you command, tasks given to you, and reviews still to write.
 */
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { PulseIncidentEvents, PulseIncidentReviews, PulseIncidentTasks, PulseIncidents } from "../../../db/schema";
import { registerNoteSource, registerTaskSource, type PulseNote, type PulseTaskItem } from "../../sources";
import { refOf, activeFor } from "./dto";

const href = (id: string) => `/incidents/${id}`;
const SEV = { sev1: "Sev 1", sev2: "Sev 2", sev3: "Sev 3" } as const;

registerNoteSource("incidents", async (v, since): Promise<PulseNote[]> => {
  const me = v.constituentId;
  const mineTasks = await dbClient.db.select({ id: PulseIncidentTasks.incidentId }).from(PulseIncidentTasks).where(eq(PulseIncidentTasks.ownerId, me));
  const ids = [...new Set(mineTasks.map((t) => t.id))];
  const involved = ids.length ? sql`(${PulseIncidents.commanderId} = ${me} or ${PulseIncidents.id} in ${ids})` : sql`${PulseIncidents.commanderId} = ${me}`;
  const rows = await dbClient.db
    .select({ e: PulseIncidentEvents, i: PulseIncidents })
    .from(PulseIncidentEvents)
    .innerJoin(PulseIncidents, eq(PulseIncidents.id, PulseIncidentEvents.incidentId))
    .where(and(gte(PulseIncidentEvents.at, since), inArray(PulseIncidentEvents.kind, ["status", "review", "note", "comms"]), eq(PulseIncidents.drill, false), involved, sql`${PulseIncidentEvents.actorId} is distinct from ${me}`))
    .orderBy(desc(PulseIncidentEvents.at))
    .limit(100);
  return rows.map(({ e, i }) => ({ id: `inc-${e.id}`, at: e.at.toISOString(), title: `${refOf(i.refNo)}: ${e.text.length > 90 ? `${e.text.slice(0, 87)}…` : e.text}`, body: i.title, href: href(i.id), tone: e.kind === "status" && /closed/i.test(e.text) ? "good" : "info" }));
});

registerTaskSource("incidents", async (v): Promise<PulseTaskItem[]> => {
  const { commanded, tasks } = await activeFor(v.constituentId);
  const out: PulseTaskItem[] = commanded.map((i) => ({ id: `inc-${i.id}`, kind: "INCIDENT", title: `${refOf(i.refNo)}: ${i.title}`, detail: `You're in charge · ${SEV[i.severity]} · ${i.status}`, href: href(i.id), at: i.openedAt.toISOString() }));
  for (const { t, i } of tasks) out.push({ id: `inc-task-${t.id}`, kind: "INCIDENT_TASK", title: t.title, detail: `${refOf(i.refNo)} · ${i.title}`, href: href(i.id), at: (t.dueAt ?? t.createdAt).toISOString() });
  const reviewable = commanded.filter((i) => i.severity !== "sev3" && (i.status === "recover" || i.status === "review"));
  if (reviewable.length) {
    const done = await dbClient.db.select({ id: PulseIncidentReviews.incidentId }).from(PulseIncidentReviews).where(and(inArray(PulseIncidentReviews.incidentId, reviewable.map((i) => i.id)), sql`${PulseIncidentReviews.publishedAt} is not null`));
    const doneIds = new Set(done.map((d) => d.id));
    for (const i of reviewable.filter((x) => !doneIds.has(x.id))) out.push({ id: `inc-review-${i.id}`, kind: "INCIDENT_REVIEW", title: `Write the review of ${refOf(i.refNo)}`, detail: "The incident can't be closed until its review is published", href: `${href(i.id)}#review`, at: (i.recoveredAt ?? i.openedAt).toISOString() });
  }
  return out;
});
