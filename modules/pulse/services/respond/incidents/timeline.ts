/** The timeline and what an incident is linked to. Events are only ever added. */
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { PulseIncidentEvents, PulseIncidentLinks, PulseIncidentTasks, PulseIncidents } from "../../../db/schema";
import { PulsePermissions } from "../../../policies";
import { auditPulse, holds, type Caller, type Viewer } from "../access";
import { refOf, requireIncident, type Incident } from "./dto";

export type EventKind = "opened" | "status" | "note" | "action" | "link" | "task" | "comms" | "review" | "system";

export async function pushEvent(db: DbOrTx, incidentId: string, kind: EventKind, actorId: string | null, text: string, data: Record<string, unknown> = {}): Promise<void> {
  await db.insert(PulseIncidentEvents).values({ incidentId, kind, actorId, text: text.slice(0, 2000), data });
  await db.update(PulseIncidents).set({ updatedAt: new Date() }).where(eq(PulseIncidents.id, incidentId));
}

/** Changes the incident's content: needs the incidents permission. A closed incident can still get notes and nothing else. */
export function requireManager(v: Viewer): void {
  if (!holds(v.subject, PulsePermissions.INCIDENTS_MANAGE)) throw new ApiError("Running incidents is for the lead, analysts and on-call responders.", 403, "FORBIDDEN");
}
export function requireNotClosed(i: Incident): void {
  if (i.status === "closed") throw new ApiError(`${refOf(i.refNo)} is closed. Ask the lead to reopen it to change it.`, 409, "INCIDENT_CLOSED");
}

/** Notes: the people running it, and anyone given a task in it (an engineer fixing their part). */
export async function addNote(c: Caller, v: Viewer, id: string, text: string) {
  const i = await requireIncident(id);
  if (!holds(v.subject, PulsePermissions.INCIDENTS_MANAGE) && i.commanderId !== c.constituentId) {
    const [mine] = await dbClient.db.select({ id: PulseIncidentTasks.id }).from(PulseIncidentTasks).where(and(eq(PulseIncidentTasks.incidentId, id), eq(PulseIncidentTasks.ownerId, c.constituentId))).limit(1);
    if (!mine) throw new ApiError("Incident not found", 404);
  }
  await dbClient.db.transaction(async (tx) => {
    await pushEvent(tx, id, "note", c.constituentId, text);
    await auditPulse(tx, c, "incident.note_added", { type: "incident", id }, { target: refOf(i.refNo), detail: text.slice(0, 120) });
  });
}

export interface LinkInput { kind: "alert" | "finding" | "deploy" | "service" | "status_post" | "asset" | "other"; refId: string; label: string; href?: string | null; alertKind?: string }

export async function addLink(c: Caller, v: Viewer, id: string, input: LinkInput) {
  requireManager(v);
  const i = await requireIncident(id);
  requireNotClosed(i);
  await dbClient.db.transaction(async (tx) => {
    const rows = await tx.insert(PulseIncidentLinks).values({ incidentId: id, kind: input.kind, refId: input.refId, label: input.label, href: input.href ?? null, meta: input.alertKind ? { alertKind: input.alertKind } : {}, addedBy: c.constituentId }).onConflictDoNothing().returning({ id: PulseIncidentLinks.id });
    if (!rows.length) throw new ApiError("That is already linked to this incident.", 409);
    await pushEvent(tx, id, "link", c.constituentId, `Linked ${input.kind.replace("_", " ")}: ${input.label}`, { kind: input.kind, refId: input.refId, href: input.href ?? null });
    await auditPulse(tx, c, "incident.linked", { type: "incident", id }, { target: refOf(i.refNo), detail: `${input.kind}: ${input.label}` });
  });
}

export async function removeLink(c: Caller, v: Viewer, id: string, linkId: string) {
  requireManager(v);
  const i = await requireIncident(id);
  requireNotClosed(i);
  await dbClient.db.transaction(async (tx) => {
    const rows = await tx.delete(PulseIncidentLinks).where(and(eq(PulseIncidentLinks.id, linkId), eq(PulseIncidentLinks.incidentId, id))).returning();
    if (!rows.length) throw new ApiError("Link not found", 404);
    await pushEvent(tx, id, "link", c.constituentId, `Unlinked ${rows[0].kind.replace("_", " ")}: ${rows[0].label}`, { removed: true });
    await auditPulse(tx, c, "incident.unlinked", { type: "incident", id }, { target: refOf(i.refNo), detail: rows[0].label });
  });
}
