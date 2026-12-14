/** Incident tasks: added by hand, from a playbook's steps, or as review follow-ups. Marking one done is recorded on the timeline and audited. */
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { PulseIncidentTasks } from "../../../db/schema";
import { PulsePermissions } from "../../../policies";
import { auditPulse, holds, isTechnical, viewerFor, type Caller, type Viewer } from "../access";
import { notifyPerson } from "../notify";
import { refOf, requireIncident } from "./dto";
import { getPlaybook } from "./playbooks";
import { pushEvent, requireManager, requireNotClosed } from "./timeline";

async function requireTeamMember(id: string | null | undefined): Promise<void> {
  if (!id) return;
  if (!isTechnical(await viewerFor(id).then((v) => v.subject))) throw new ApiError("Tasks can only be given to someone on the technical team.", 422);
}

export interface TaskInput { title: string; detail?: string; ownerId?: string | null; dueAt?: string | null }

export async function addTask(c: Caller, v: Viewer, id: string, input: TaskInput, source: "manual" | "review" = "manual", db?: DbOrTx) {
  requireManager(v);
  const i = await requireIncident(id, db);
  requireNotClosed(i);
  await requireTeamMember(input.ownerId);
  const run = async (tx: DbOrTx) => {
    const [t] = await tx.insert(PulseIncidentTasks).values({ incidentId: id, title: input.title, detail: input.detail ?? "", ownerId: input.ownerId ?? null, dueAt: input.dueAt ? new Date(input.dueAt) : null, source, createdBy: c.constituentId }).returning();
    await pushEvent(tx, id, "task", c.constituentId, `Task added: ${input.title}`, { taskId: t.id });
    await auditPulse(tx, c, "incident.task_added", { type: "incident", id }, { target: refOf(i.refNo), detail: input.title });
    if (input.ownerId && input.ownerId !== c.constituentId && !i.drill) await notifyPerson(input.ownerId, { title: `Task in ${refOf(i.refNo)}`, body: input.title, href: `/incidents/${id}`, tone: "info", kind: "incident" }, tx);
    return t.id;
  };
  return db ? run(db) : dbClient.db.transaction(run);
}

export interface TaskPatch { done?: boolean; ownerId?: string | null; dueAt?: string | null; title?: string }

export async function updateTask(c: Caller, v: Viewer, id: string, taskId: string, patch: TaskPatch) {
  const i = await requireIncident(id);
  const [t] = await dbClient.db.select().from(PulseIncidentTasks).where(and(eq(PulseIncidentTasks.id, taskId), eq(PulseIncidentTasks.incidentId, id)));
  if (!t) throw new ApiError("Task not found", 404);
  const manager = holds(v.subject, PulsePermissions.INCIDENTS_MANAGE);
  const own = t.ownerId === c.constituentId;
  if (!manager && !(own && patch.done !== undefined && Object.keys(patch).length === 1)) throw new ApiError("Running incidents is for the lead, analysts and on-call responders. You can mark your own tasks done.", 403, "FORBIDDEN");
  requireNotClosed(i);
  if (patch.ownerId !== undefined) await requireTeamMember(patch.ownerId);
  await dbClient.db.transaction(async (tx) => {
    const set: Partial<typeof PulseIncidentTasks.$inferInsert> = {};
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.ownerId !== undefined) set.ownerId = patch.ownerId;
    if (patch.dueAt !== undefined) set.dueAt = patch.dueAt ? new Date(patch.dueAt) : null;
    if (patch.done !== undefined) {
      set.doneAt = patch.done ? new Date() : null;
      set.doneBy = patch.done ? c.constituentId : null;
    }
    await tx.update(PulseIncidentTasks).set(set).where(eq(PulseIncidentTasks.id, taskId));
    if (patch.done !== undefined && patch.done !== !!t.doneAt) {
      await pushEvent(tx, id, "task", c.constituentId, `${patch.done ? "Done" : "Reopened"}: ${t.title}`, { taskId, playbook: t.playbookKey, step: t.stepNo });
      await auditPulse(tx, c, patch.done ? "incident.task_done" : "incident.task_reopened", { type: "incident", id }, { target: refOf(i.refNo), detail: t.title });
    }
    if (patch.ownerId && patch.ownerId !== t.ownerId && patch.ownerId !== c.constituentId && !i.drill) {
      await notifyPerson(patch.ownerId, { title: `Task in ${refOf(i.refNo)}`, body: t.title, href: `/incidents/${id}`, tone: "info", kind: "incident" }, tx);
    }
    if (patch.ownerId !== undefined && patch.ownerId !== t.ownerId) await auditPulse(tx, c, "incident.task_assigned", { type: "incident", id }, { target: refOf(i.refNo), detail: t.title });
  });
}

/** Turns a playbook's steps into tasks on the incident (once per playbook). */
export async function attachPlaybook(c: Caller, v: Viewer, id: string, key: string, db?: DbOrTx) {
  requireManager(v);
  const i = await requireIncident(id, db);
  requireNotClosed(i);
  const pb = await getPlaybook(key);
  const run = async (tx: DbOrTx) => {
    const rows = await tx
      .insert(PulseIncidentTasks)
      .values(pb.steps.map((s, n) => ({ incidentId: id, title: s.text, detail: `Usually done by: ${s.owner}`, source: "playbook" as const, playbookKey: key, stepNo: n + 1, needsPin: s.needsPin, createdBy: c.constituentId })))
      .onConflictDoNothing()
      .returning({ id: PulseIncidentTasks.id });
    if (!rows.length) throw new ApiError("That playbook is already on this incident.", 409);
    await pushEvent(tx, id, "task", c.constituentId, `Playbook started: ${pb.title} (${rows.length} steps)`, { playbook: key });
    await auditPulse(tx, c, "incident.playbook_attached", { type: "incident", id }, { target: refOf(i.refNo), detail: pb.title });
    return rows.length;
  };
  return db ? run(db) : dbClient.db.transaction(run);
}
