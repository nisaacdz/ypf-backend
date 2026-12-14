/**
 * Running an incident: open it, change its details, and move it detect → triage → contain → recover → review → closed.
 * Rules (Release 2, Epic A): only the lead or an on-call responder opens or raises a Sev 1; moving forward stamps each
 * stage; going back needs a reason; closing a Sev 1 or 2 needs a published review (a game day doesn't); only the commander
 * or the lead closes; only the lead reopens.
 */
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { PulseIncidentLinks, PulseIncidentReviews, PulseIncidents } from "../../../db/schema";
import { PulseRoles } from "../../../policies";
import { auditPulse, canOpenSev1, isLead, isTechnical, viewerFor, type Caller, type Viewer } from "../access";
import { notifyPerson, notifyRole } from "../notify";
import { refOf, requireIncident, STAGES, STAGE_LABEL, type Incident, type Stage } from "./dto";
import { attachPlaybook } from "./tasks";
import { pushEvent, requireManager, requireNotClosed, type LinkInput } from "./timeline";

export interface OpenInput {
  title: string;
  summary?: string;
  severity: Incident["severity"];
  category?: Incident["category"];
  commanderId?: string | null;
  services?: string[];
  personalData?: boolean;
  startedAt?: string | null;
  links?: LinkInput[];
  playbook?: string | null;
  drill?: boolean;
}

async function requireCommanderOk(id: string | null | undefined): Promise<void> {
  if (!id) return;
  if (!isTechnical((await viewerFor(id)).subject)) throw new ApiError("The commander must be on the technical team.", 422);
}

export async function openIncident(c: Caller, v: Viewer, input: OpenInput) {
  requireManager(v);
  if (input.severity === "sev1" && !canOpenSev1(v.subject)) throw new ApiError("Only the lead or an on-call responder opens a Sev 1.", 403, "SEV1_RESTRICTED");
  const commanderId = input.commanderId ?? c.constituentId;
  await requireCommanderOk(commanderId);
  if (input.startedAt && Date.parse(input.startedAt) > Date.now() + 60_000) throw new ApiError("The start time can't be in the future.", 422);
  const id = await dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(PulseIncidents)
      .values({
        title: input.title, summary: input.summary ?? "", severity: input.severity, category: input.category ?? "security", drill: input.drill ?? false, commanderId, openedBy: c.constituentId,
        services: input.services ?? [], personalData: input.personalData ?? false, startedAt: input.startedAt ? new Date(input.startedAt) : null,
      })
      .returning();
    for (const l of input.links ?? []) {
      await tx.insert(PulseIncidentLinks).values({ incidentId: row.id, kind: l.kind, refId: l.refId, label: l.label, href: l.href ?? null, meta: l.alertKind ? { alertKind: l.alertKind } : {}, addedBy: c.constituentId }).onConflictDoNothing();
    }
    await pushEvent(tx, row.id, "opened", c.constituentId, `${input.drill ? "Game day started" : "Incident opened"}: ${input.severity.toUpperCase()} · ${input.title}`, { severity: input.severity, links: (input.links ?? []).map((l) => l.label) });
    for (const l of input.links ?? []) await pushEvent(tx, row.id, "link", c.constituentId, `Linked ${l.kind.replace("_", " ")}: ${l.label}`, { kind: l.kind, refId: l.refId, href: l.href ?? null });
    if (input.playbook) await attachPlaybook(c, v, row.id, input.playbook, tx);
    await auditPulse(tx, c, input.drill ? "incident.game_day_started" : "incident.opened", { type: "incident", id: row.id }, { target: refOf(row.refNo), detail: `${input.severity} · ${input.title}`, after: { severity: input.severity, commanderId } });
    return row.id;
  });
  const row = await requireIncident(id);
  if (!row.drill) {
    const note = { title: `${row.severity.toUpperCase()}: ${row.title}`, body: `${refOf(row.refNo)} opened`, href: `/incidents/${id}`, tone: row.severity === "sev3" ? ("warn" as const) : ("bad" as const), kind: "incident" };
    if (commanderId !== c.constituentId) await notifyPerson(commanderId, { ...note, title: `You're in charge: ${note.title}` });
    if (row.severity !== "sev3") await notifyRole(PulseRoles.LEAD, note, c.constituentId);
    if (row.severity === "sev1") await notifyRole(PulseRoles.RESPONDER, note, c.constituentId);
  }
  return row;
}

export interface UpdateInput {
  title?: string;
  summary?: string;
  severity?: Incident["severity"];
  category?: Incident["category"];
  commanderId?: string | null;
  services?: string[];
  personalData?: boolean;
  startedAt?: string | null;
}

export async function updateIncident(c: Caller, v: Viewer, id: string, patch: UpdateInput) {
  requireManager(v);
  const i = await requireIncident(id);
  requireNotClosed(i);
  if (patch.severity === "sev1" && i.severity !== "sev1" && !canOpenSev1(v.subject)) throw new ApiError("Only the lead or an on-call responder raises an incident to Sev 1.", 403, "SEV1_RESTRICTED");
  if (patch.commanderId) await requireCommanderOk(patch.commanderId);
  if (patch.startedAt && Date.parse(patch.startedAt) > Date.now() + 60_000) throw new ApiError("The start time can't be in the future.", 422);
  const { startedAt, ...rest } = patch;
  const changes: string[] = [];
  for (const [k, val] of Object.entries(rest)) if (val !== undefined && JSON.stringify(val) !== JSON.stringify((i as Record<string, unknown>)[k])) changes.push(k === "commanderId" ? "commander" : k === "personalData" ? "personal data" : k);
  await dbClient.db.transaction(async (tx) => {
    await tx.update(PulseIncidents).set({ ...rest, ...(startedAt !== undefined ? { startedAt: startedAt ? new Date(startedAt) : null } : {}), updatedAt: new Date() }).where(eq(PulseIncidents.id, id));
    if (changes.length || startedAt !== undefined) {
      await pushEvent(tx, id, "system", c.constituentId, `Changed: ${[...changes, ...(startedAt !== undefined ? ["start time"] : [])].join(", ")}${patch.severity ? ` (now ${patch.severity.toUpperCase()})` : ""}`);
      await auditPulse(tx, c, "incident.updated", { type: "incident", id }, { target: refOf(i.refNo), detail: changes.join(", "), before: { severity: i.severity, commanderId: i.commanderId }, after: patch });
    }
  });
  if (patch.commanderId && patch.commanderId !== i.commanderId && patch.commanderId !== c.constituentId && !i.drill) {
    await notifyPerson(patch.commanderId, { title: `You're now in charge of ${refOf(i.refNo)}`, body: i.title, href: `/incidents/${id}`, tone: "warn", kind: "incident" });
  }
}

const STAMP: Partial<Record<Stage, keyof typeof PulseIncidents.$inferInsert>> = { triage: "triagedAt", contain: "containedAt", recover: "recoveredAt" };

export async function moveStatus(c: Caller, v: Viewer, id: string, to: Stage, note?: string) {
  requireManager(v);
  const i = await requireIncident(id);
  const from = i.status as Stage;
  const a = STAGES.indexOf(from);
  const b = STAGES.indexOf(to);
  if (a === b) throw new ApiError(`Already at ${STAGE_LABEL[from]}.`, 409);
  if (to === "closed") return closeIncident(c, v, id, note);
  if (from === "closed") {
    if (!isLead(v.subject)) throw new ApiError("Only the lead reopens a closed incident.", 403, "FORBIDDEN");
    if (!note?.trim()) throw new ApiError("Say why it is being reopened.", 422);
  } else if (b < a && !note?.trim()) throw new ApiError("Say why it is going back a stage.", 422);
  await dbClient.db.transaction(async (tx) => {
    const set: Partial<typeof PulseIncidents.$inferInsert> = { status: to, updatedAt: new Date() };
    const now = new Date();
    if (b > a) for (let k = Math.max(a + 1, 1); k <= b; k++) { const col = STAMP[STAGES[k]]; if (col && !i[col as keyof Incident]) (set as Record<string, unknown>)[col] = now; }
    if (from === "closed") set.closedAt = null;
    await tx.update(PulseIncidents).set(set).where(eq(PulseIncidents.id, id));
    await pushEvent(tx, id, "status", c.constituentId, `${from === "closed" ? "Reopened" : b > a ? "Moved" : "Moved back"} to ${STAGE_LABEL[to]}${note?.trim() ? `: ${note.trim()}` : ""}`, { from, to });
    await auditPulse(tx, c, "incident.status_changed", { type: "incident", id }, { target: refOf(i.refNo), detail: `${STAGE_LABEL[from]} → ${STAGE_LABEL[to]}`, reason: note?.trim(), before: { status: from }, after: { status: to } });
  });
  if (!i.drill && i.severity !== "sev3" && (to === "contain" || to === "recover") && b > a) {
    await notifyRole(PulseRoles.LEAD, { title: `${refOf(i.refNo)} is now ${STAGE_LABEL[to].toLowerCase()}`, body: i.title, href: `/incidents/${id}`, tone: "info", kind: "incident" }, c.constituentId);
  }
}

export async function closeIncident(c: Caller, v: Viewer, id: string, note?: string) {
  requireManager(v);
  const i = await requireIncident(id);
  if (i.status === "closed") throw new ApiError("Already closed.", 409);
  if (i.commanderId !== c.constituentId && !isLead(v.subject)) throw new ApiError("Only the commander or the lead closes an incident.", 403, "FORBIDDEN");
  if (!["recover", "review"].includes(i.status)) throw new ApiError("Move it to recovered before closing it.", 409, "NOT_RECOVERED");
  if (!i.drill && i.severity !== "sev3") {
    const [r] = await dbClient.db.select({ at: PulseIncidentReviews.publishedAt }).from(PulseIncidentReviews).where(and(eq(PulseIncidentReviews.incidentId, id)));
    if (!r?.at) throw new ApiError(`A ${i.severity === "sev1" ? "Sev 1" : "Sev 2"} incident is closed only after its review is published.`, 409, "REVIEW_REQUIRED");
  }
  await dbClient.db.transaction(async (tx) => {
    const now = new Date();
    await tx.update(PulseIncidents).set({ status: "closed", closedAt: now, recoveredAt: i.recoveredAt ?? now, updatedAt: now }).where(eq(PulseIncidents.id, id));
    await pushEvent(tx, id, "status", c.constituentId, `Closed${note?.trim() ? `: ${note.trim()}` : ""}`, { from: i.status, to: "closed" });
    await auditPulse(tx, c, "incident.closed", { type: "incident", id }, { target: refOf(i.refNo), detail: i.title, reason: note?.trim(), before: { status: i.status }, after: { status: "closed" } });
  });
}
