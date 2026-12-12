/**
 * What happens to a media request after it is raised: assigning, moving along the board,
 * linking the work made for it, comments, cancelling, declining and reopening.
 */
import { eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { loadSubject, publishEvent, type Tx } from "@/modules/core/public";
import { StudioDesignRequests, StudioRequestComments, StudioRequestLinks } from "../../db/schema";
import { BOARD_STATUSES, CLOSED, type RequestStatus } from "../../domain/requests";
import { StudioRoles } from "../../policies";
import { StudioEvents } from "../events";
import { auditStudio, canAssign, canMakeWork, hasStudioRole, notFound, scopeLimits, studioGrants, type Caller, type Viewer } from "./access";
import { namesOf } from "./people";
import { holdsOversight } from "../oversight";
import { addHistory, requireVisible } from "./requests";
import { workTarget, type WorkKind } from "./targets";
import { eventsByIds } from "./ums";

const touch = (tx: Tx, id: string, set: Partial<typeof StudioDesignRequests.$inferInsert>) =>
  tx.update(StudioDesignRequests).set({ ...set, updatedAt: new Date() }).where(eq(StudioDesignRequests.id, id));

const asker = (v: Viewer, requesterId: string) => requesterId === v.constituentId || canAssign(v.subject);

export async function cancelRequest(v: Viewer, caller: Caller, id: string, reason: string): Promise<void> {
  const r = await requireVisible(v, id);
  if (!asker(v, r.requesterId)) throw new ApiError("Only the person who asked, or the comms lead, can cancel it", 403);
  if (CLOSED.includes(r.status as RequestStatus)) throw new ApiError("It's already closed", 409);
  const why = reason.trim();
  await dbClient.db.transaction(async (tx) => {
    await touch(tx, id, { status: "cancelled" });
    await addHistory(tx, id, v.constituentId, "cancelled", `Cancelled${why ? `: ${why}` : ""}`, r.assigneeId);
    await auditStudio(tx, caller, "studio.request_cancelled", { type: "design_request", id }, { target: r.title, reason: why || null });
  });
}

export async function declineRequest(v: Viewer, caller: Caller, id: string, reason: string): Promise<void> {
  if (!canAssign(v.subject)) throw new ApiError("Only the comms lead can decline a request", 403);
  const why = reason.trim();
  if (why.length < 5) throw new ApiError("Say why, so they know what to do instead", 422);
  const r = await requireVisible(v, id);
  if (CLOSED.includes(r.status as RequestStatus)) throw new ApiError("It's already closed", 409);
  await dbClient.db.transaction(async (tx) => {
    await touch(tx, id, { status: "declined", declineReason: why });
    await addHistory(tx, id, v.constituentId, "declined", `Declined: ${why}`);
    await auditStudio(tx, caller, "studio.request_declined", { type: "design_request", id }, { target: r.title, reason: why });
  });
}

export async function reopenRequest(v: Viewer, caller: Caller, id: string): Promise<void> {
  const r = await requireVisible(v, id);
  if (!asker(v, r.requesterId)) throw new ApiError("Only the person who asked, or the comms lead, can reopen it", 403);
  if (!CLOSED.includes(r.status as RequestStatus)) throw new ApiError("It's still open", 409);
  await dbClient.db.transaction(async (tx) => {
    await touch(tx, id, { status: r.assigneeId ? "doing" : "todo", declineReason: null });
    await addHistory(tx, id, v.constituentId, "reopened", "Reopened", r.assigneeId);
    await auditStudio(tx, caller, "studio.request_reopened", { type: "design_request", id }, { target: r.title });
  });
}

export async function commentRequest(v: Viewer, id: string, text: string): Promise<void> {
  const t = text.trim();
  if (t.length < 2) throw new ApiError("Write a comment", 422);
  const r = await requireVisible(v, id);
  // The UMS super admin reads every request but never writes on one (unless they are its requester or maker).
  if (holdsOversight(v.subject) && !studioGrants(v.subject).length && r.requesterId !== v.constituentId && r.assigneeId !== v.constituentId) {
    throw new ApiError("Oversight is read-only: you can read this request but not comment on it.", 403, "OVERSIGHT_READ_ONLY");
  }
  await dbClient.db.insert(StudioRequestComments).values({ requestId: id, authorId: v.constituentId, text: t });
}

const STATUS_TEXT: Record<string, string> = { todo: "Moved back to To do", doing: "Work in progress", review: "Ready for your review", done: "Done" };

export async function moveRequest(v: Viewer, caller: Caller, id: string, status: RequestStatus): Promise<void> {
  if (!BOARD_STATUSES.includes(status as (typeof BOARD_STATUSES)[number])) throw new ApiError("Use cancel or decline to close a request", 422);
  const r = await requireVisible(v, id);
  if (r.assigneeId !== v.constituentId && !canAssign(v.subject)) throw new ApiError("Only the person doing it, or the comms lead, moves it", 403);
  if (r.status === "declined" || r.status === "cancelled") throw new ApiError("Reopen it first", 409);
  if (status !== "todo" && !r.assigneeId) throw new ApiError("Assign it to someone first", 409);
  if (r.status === status) return;
  await dbClient.db.transaction(async (tx) => {
    await touch(tx, id, { status });
    await addHistory(tx, id, v.constituentId, "status", STATUS_TEXT[status], r.assigneeId);
    await auditStudio(tx, caller, "studio.request_moved", { type: "design_request", id }, { target: r.title, detail: `${r.status} → ${status}` });
  });
}

/** Someone who can be given a request: comms lead, designer or volunteer designer (inside their scope). */
async function checkAssignee(assigneeId: string, eventId: string | null) {
  const subject = await loadSubject(assigneeId);
  if (!hasStudioRole(subject, StudioRoles.COMMS_LEAD, StudioRoles.DESIGNER, StudioRoles.VOLUNTEER)) {
    throw new ApiError("They aren't a designer on the Studio team", 422, "NOT_A_MAKER");
  }
  const limits = scopeLimits(subject);
  if (limits && eventId) {
    const ev = (await eventsByIds([eventId])).get(eventId);
    const ok = !!ev && ((!!ev.chapterId && limits.chapters.includes(ev.chapterId)) || (!!ev.projectId && limits.projects.includes(ev.projectId)));
    if (!ok) throw new ApiError(`They only work on their own chapter's or project's media, and this request is for ${ev?.chapter || "another chapter"}`, 422, "OUT_OF_SCOPE");
  }
}

export async function assignRequest(v: Viewer, caller: Caller, id: string, assigneeId: string): Promise<void> {
  if (!canAssign(v.subject)) throw new ApiError("Only the comms lead assigns requests", 403);
  const r = await requireVisible(v, id);
  if (CLOSED.includes(r.status as RequestStatus)) throw new ApiError("This request is closed. Reopen it first.", 409);
  await checkAssignee(assigneeId, r.umsEventId);
  const assignee = (await namesOf([assigneeId]))[assigneeId] ?? "a designer";
  await dbClient.db.transaction(async (tx) => {
    await touch(tx, id, { assigneeId, status: r.status === "todo" ? "doing" : r.status });
    await addHistory(tx, id, v.constituentId, "assigned", `Assigned to ${assignee}`, assigneeId);
    await auditStudio(tx, caller, "studio.request_assigned", { type: "design_request", id }, { target: r.title, detail: `to ${assigneeId}` });
    await publishEvent(tx, { type: StudioEvents.REQUEST_ASSIGNED, aggregate: { type: "design_request", id }, payload: { requestId: id, assigneeId, assignedBy: v.constituentId }, actor: caller.actor });
  });
}

/**
 * Records that a design, video or post was made for a request: the first design or video becomes the request's
 * "Make it" link, and a request still waiting moves to Doing (with the maker as its assignee if it had none).
 * Creative and Publishing call this when someone starts work "for a request"; they have checked who may.
 */
export async function linkRequestWork(requestId: string, kind: WorkKind, refId: string, title: string, byId: string, db: Tx | null = null): Promise<void> {
  const run = async (tx: Tx) => {
    const [r] = await tx.select().from(StudioDesignRequests).where(eq(StudioDesignRequests.id, requestId)).for("update");
    if (!r) throw notFound("Request");
    if (r.status === "declined" || r.status === "cancelled") throw new ApiError("This request is closed. Reopen it first.", 409);
    await tx
      .insert(StudioRequestLinks)
      .values({ requestId, kind, refId, title: title.trim().slice(0, 200) || "Linked work", linkedBy: byId })
      .onConflictDoUpdate({ target: [StudioRequestLinks.requestId, StudioRequestLinks.kind, StudioRequestLinks.refId], set: { title: sql`excluded.title` } });
    const set: Partial<typeof StudioDesignRequests.$inferInsert> = {};
    if (!r.linkedKind && kind !== "post") Object.assign(set, { linkedKind: kind, linkedId: refId });
    if (r.status === "todo") Object.assign(set, { status: "doing", assigneeId: r.assigneeId ?? byId });
    if (Object.keys(set).length) await touch(tx, requestId, set);
    const label = kind === "post" ? "Post" : kind === "video" ? "Video" : "Design";
    await addHistory(tx, requestId, byId, "linked", `${label} started: ${title.trim()}`);
  };
  if (db) return run(db);
  await dbClient.db.transaction(run);
}

export async function linkRequest(v: Viewer, caller: Caller, id: string, kind: WorkKind, refId: string, title: string): Promise<void> {
  if (!canMakeWork(v.subject)) throw new ApiError("You can't link work to a request", 403);
  const r = await requireVisible(v, id);
  const target = workTarget(kind);
  if (target.exists && !(await target.exists(refId))) throw new ApiError("That work doesn't exist", 404);
  await dbClient.db.transaction(async (tx) => {
    await linkRequestWork(id, kind, refId, title, v.constituentId, tx);
    await auditStudio(tx, caller, "studio.request_linked", { type: "design_request", id }, { target: r.title, detail: `${kind} ${title.trim()}` });
  });
}
