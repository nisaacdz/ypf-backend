/**
 * The blameless review: what happened, impact, what went well, what to change, and follow-ups. GTAI can draft it from the
 * record only; a person edits and publishes. Publishing makes it a record (the database refuses later changes) and turns each
 * follow-up into a task on the incident, or a finding when the exposure area is connected.
 */
import { asc, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { generate, restorePii, type Actor } from "@/modules/core/public";
import { PulseIncidentEvents, PulseIncidentLinks, PulseIncidentReviews, PulseIncidentTasks, PulseIncidents } from "../../../db/schema";
import { auditPulse, isLead, type Caller, type Viewer } from "../access";
import { PulseAi, type ReviewDraft } from "../ai";
import { createManualFinding } from "../../findingHub";
import type { z } from "zod";
import { refOf, requireIncident, STAGES, type Stage } from "./dto";
import { addTask } from "./tasks";
import { pushEvent, requireManager, requireNotClosed } from "./timeline";

export interface ReviewInput {
  whatHappened: string;
  impact: string;
  wentWell: string;
  toChange: string;
  followUps: { title: string; kind: "task" | "finding"; ownerId?: string | null }[];
  aiDrafted?: boolean;
}

function requireReviewable(status: string): void {
  if (STAGES.indexOf(status as Stage) < STAGES.indexOf("recover")) throw new ApiError("The review starts once the incident is recovered.", 409, "NOT_RECOVERED");
}
async function existing(id: string) {
  const [r] = await dbClient.db.select().from(PulseIncidentReviews).where(eq(PulseIncidentReviews.incidentId, id));
  return r;
}

export async function saveReview(c: Caller, v: Viewer, id: string, input: ReviewInput) {
  requireManager(v);
  const i = await requireIncident(id);
  requireNotClosed(i);
  requireReviewable(i.status);
  const before = await existing(id);
  if (before?.publishedAt) throw new ApiError("The review is published and can't be changed.", 409, "REVIEW_PUBLISHED");
  const values = { whatHappened: input.whatHappened, impact: input.impact, wentWell: input.wentWell, toChange: input.toChange, followUps: input.followUps.map((f) => ({ title: f.title, kind: f.kind, ownerId: f.ownerId ?? null, createdRef: null })), aiDrafted: input.aiDrafted ?? before?.aiDrafted ?? false, updatedBy: c.constituentId, updatedAt: new Date() };
  await dbClient.db.transaction(async (tx) => {
    await tx.insert(PulseIncidentReviews).values({ incidentId: id, ...values }).onConflictDoUpdate({ target: PulseIncidentReviews.incidentId, set: values });
    await auditPulse(tx, c, "incident.review_saved", { type: "incident", id }, { target: refOf(i.refNo), detail: `${input.followUps.length} follow-ups` });
  });
}

export async function publishReview(c: Caller, v: Viewer, id: string) {
  requireManager(v);
  const i = await requireIncident(id);
  requireNotClosed(i);
  requireReviewable(i.status);
  if (i.commanderId !== c.constituentId && !isLead(v.subject)) throw new ApiError("The commander or the lead publishes the review.", 403, "FORBIDDEN");
  const r = await existing(id);
  if (!r) throw new ApiError("Write the review first.", 409);
  if (r.publishedAt) throw new ApiError("The review is already published.", 409, "REVIEW_PUBLISHED");
  for (const [label, text, min] of [["What happened", r.whatHappened, 20], ["Impact", r.impact, 5], ["What went well", r.wentWell, 5], ["What to change", r.toChange, 5]] as const) {
    if (text.trim().length < min) throw new ApiError(`${label} needs to be filled in before publishing.`, 422, "REVIEW_INCOMPLETE");
  }
  // Findings first (another area's records); then the tasks and the publish stamp together.
  const refs: (string | null)[] = [];
  for (const f of r.followUps) {
    if (f.kind !== "finding") { refs.push(null); continue; }
    const made = await createManualFinding({ title: f.title, severity: "medium", source: "incident_review", detail: `From the review of ${refOf(i.refNo)}: ${i.title}`, by: c.constituentId });
    refs.push(made?.ref ?? null);
  }
  await dbClient.db.transaction(async (tx) => {
    const done = [];
    for (const [n, f] of r.followUps.entries()) {
      if (refs[n]) { done.push({ ...f, createdRef: refs[n] }); continue; }
      const title = f.kind === "finding" ? `Raise a finding: ${f.title}` : f.title;
      await addTask(c, v, id, { title, ownerId: f.ownerId, detail: `Follow-up from the review of ${refOf(i.refNo)}` }, "review", tx);
      done.push({ ...f, createdRef: "task" });
    }
    const now = new Date();
    await tx.update(PulseIncidentReviews).set({ followUps: done, publishedBy: c.constituentId, publishedAt: now, updatedAt: now }).where(eq(PulseIncidentReviews.incidentId, id));
    if (i.status === "recover") await tx.update(PulseIncidents).set({ status: "review", updatedAt: now }).where(eq(PulseIncidents.id, id));
    await pushEvent(tx, id, "review", c.constituentId, `Review published with ${done.length} follow-up${done.length === 1 ? "" : "s"}`);
    await auditPulse(tx, c, "incident.review_published", { type: "incident", id }, { target: refOf(i.refNo), detail: `${done.length} follow-ups` });
  });
}

/** What the model may see: the timeline, tasks and links as plain lines, no names (roles only). */
async function recordText(id: string): Promise<string> {
  const [i, events, tasks, links] = await Promise.all([
    requireIncident(id),
    dbClient.db.select().from(PulseIncidentEvents).where(eq(PulseIncidentEvents.incidentId, id)).orderBy(asc(PulseIncidentEvents.at)),
    dbClient.db.select().from(PulseIncidentTasks).where(eq(PulseIncidentTasks.incidentId, id)).orderBy(asc(PulseIncidentTasks.createdAt)),
    dbClient.db.select().from(PulseIncidentLinks).where(eq(PulseIncidentLinks.incidentId, id)),
  ]);
  const t = (d: Date | null) => (d ? d.toISOString().slice(0, 16).replace("T", " ") : "not recorded");
  return [
    `Incident ${refOf(i.refNo)}: ${i.title}`, `Severity ${i.severity}; category ${i.category}; personal data involved: ${i.personalData ? "yes" : "no"}; services: ${i.services.join(", ") || "none named"}.`,
    `Summary: ${i.summary || "none"}`, `Started: ${t(i.startedAt)}. Opened: ${t(i.openedAt)}. Triaged: ${t(i.triagedAt)}. Contained: ${t(i.containedAt)}. Recovered: ${t(i.recoveredAt)}.`,
    "Linked:", ...links.map((l) => `- ${l.kind}: ${l.label}`),
    "Timeline:", ...events.map((e) => `- ${t(e.at)} [${e.kind}] ${e.text}`),
    "Tasks:", ...tasks.map((x) => `- [${x.doneAt ? "done" : "open"}] ${x.title}`),
  ].join("\n").slice(0, 14_000);
}

/** A draft for the person to edit. Nothing is saved. Honest 503 when AI is off (the gateway's own error passes through). */
export async function draftReview(c: Caller, v: Viewer, id: string): Promise<z.infer<typeof ReviewDraft>> {
  requireManager(v);
  const i = await requireIncident(id);
  requireReviewable(i.status);
  const record = await recordText(id);
  const r = await generate<z.infer<typeof ReviewDraft>>({ prompt: PulseAi.INCIDENT_REVIEW_PROMPT, actor: c.actor as Actor, input: "Draft the blameless review of this incident from the record.", documents: [{ label: "Incident record", content: record }] });
  if (r.status !== "OK" || !r.data) throw new ApiError("GTAI couldn't draft the review this time. You can write it yourself.", 502, "AI_NO_DRAFT");
  const fix = (s: string) => restorePii(s, r.piiMap);
  await auditPulse(dbClient.db, c, "incident.review_drafted_by_ai", { type: "incident", id }, { target: refOf(i.refNo), detail: "Draft only: not saved" });
  return { whatHappened: fix(r.data.whatHappened), impact: fix(r.data.impact), wentWell: fix(r.data.wentWell), toChange: fix(r.data.toChange), followUps: r.data.followUps.map((f) => ({ ...f, title: fix(f.title) })) };
}
