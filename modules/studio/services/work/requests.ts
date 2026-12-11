/**
 * Media requests: who sees which, and asking for work, changing the brief.
 * What happens to a request afterwards (assign, move, close) is in requestFlow.ts.
 */
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { publishEvent, type Tx } from "@/modules/core/public";
import { StudioBlobs, StudioCampaigns, StudioDesignRequests, StudioRequestAttachments, StudioRequestHistory } from "../../db/schema";
import { isoDay, LEAD_DAYS, workingDaysUntil, type RequestType } from "../../domain/requests";
import { StudioEvents } from "../events";
import { auditStudio, canAssign, isStudioStaff, notFound, scopeLimits, type Caller, type Viewer } from "./access";
import { hydrate, loadRequests, requestRow, type DesignRequestDto } from "./requestDto";
import { eventIdsInScope, eventsByIds, requireEvent, type UmsEvent } from "./ums";

type RequestRow = typeof StudioDesignRequests.$inferSelect;

export interface RequestInput {
  from?: string;
  type: RequestType;
  title: string;
  brief: string;
  channels: string[];
  deadline: string;
  eventId: string | null;
  audience?: string;
  keyMessage?: string;
  mustInclude?: string;
  approver?: string;
  priority?: "normal" | "urgent";
  urgentReason?: string | null;
  attachments?: { id: string; name: string }[];
  campaign?: string | null;
}

export async function addHistory(tx: Tx, requestId: string, byId: string | null, kind: typeof StudioRequestHistory.$inferInsert.kind, text: string, subjectId?: string | null) {
  await tx.insert(StudioRequestHistory).values({ requestId, byId, kind, text, subjectId: subjectId ?? null });
}

/** Requester and assignee always see it; Studio staff see the board; volunteers see their chapters' and projects'. */
export async function canSeeRequest(v: Viewer, r: RequestRow): Promise<boolean> {
  if (r.requesterId === v.constituentId || r.assigneeId === v.constituentId) return true;
  if (!isStudioStaff(v.subject)) return false;
  const limits = scopeLimits(v.subject);
  if (!limits) return true;
  if (!r.umsEventId) return false;
  const ev = (await eventsByIds([r.umsEventId])).get(r.umsEventId);
  return !!ev && inScope(ev, limits);
}

const inScope = (ev: UmsEvent, limits: { chapters: string[]; projects: string[] }) =>
  (!!ev.chapterId && limits.chapters.includes(ev.chapterId)) || (!!ev.projectId && limits.projects.includes(ev.projectId));

export async function requireVisible(v: Viewer, id: string): Promise<RequestRow> {
  const r = await requestRow(id);
  if (!r || !(await canSeeRequest(v, r))) throw notFound("Request");
  return r;
}

/** The board: Studio staff see everything their scope allows; everyone else sees what they asked for. */
export async function listRequests(v: Viewer) {
  const mine: SQL[] = [eq(StudioDesignRequests.requesterId, v.constituentId), eq(StudioDesignRequests.assigneeId, v.constituentId)];
  if (isStudioStaff(v.subject)) {
    const limits = scopeLimits(v.subject);
    if (!limits) return loadRequests(undefined, 500);
    const ids = await eventIdsInScope(limits.chapters, limits.projects);
    if (ids.length) mine.push(inArray(StudioDesignRequests.umsEventId, ids));
  }
  return loadRequests(or(...mine), 500);
}

export const myRequests = (v: Viewer) => loadRequests(eq(StudioDesignRequests.requesterId, v.constituentId));

export async function getRequest(v: Viewer, id: string): Promise<{ request: DesignRequestDto & { canManage: boolean; canEdit: boolean; event: Omit<UmsEvent, "chapterId" | "projectId"> | null }; names: Record<string, string> }> {
  const row = await requireVisible(v, id);
  const { rows, names } = await hydrate([row]);
  const manage = canAssign(v.subject);
  const ev = row.umsEventId ? (await eventsByIds([row.umsEventId])).get(row.umsEventId) : undefined;
  const event = ev ? { id: ev.id, name: ev.name, date: ev.date, place: ev.place, chapter: ev.chapter, programme: ev.programme } : null;
  return { request: { ...rows[0], canManage: manage, canEdit: (row.requesterId === v.constituentId || manage) && row.status === "todo", event }, names };
}

function checkLeadTime(type: RequestType, deadline: string, priority: "normal" | "urgent") {
  const have = workingDaysUntil(deadline);
  if (deadline < isoDay(new Date())) throw new ApiError("That date has passed. Choose when you need it.", 422, "DEADLINE_PAST");
  const lead = LEAD_DAYS[type];
  if (priority !== "urgent" && have < lead) {
    throw new ApiError(`A ${type === "photos" ? "photographer" : type} needs at least ${lead} working days (you've given ${have}). Choose a later date, or mark it urgent and say why.`, 422, "LEAD_TIME");
  }
}

async function campaignId(name: string | null | undefined): Promise<string | null> {
  if (!name) return null;
  const [c] = await dbClient.db.select({ id: StudioCampaigns.id }).from(StudioCampaigns).where(sql`lower(${StudioCampaigns.name}) = lower(${name.trim()})`);
  if (!c) throw new ApiError("That campaign doesn't exist", 422, "CAMPAIGN_NOT_FOUND");
  return c.id;
}

/** Files must be ones this person uploaded (or already on the request), so nobody attaches someone else's file. */
async function checkFiles(tx: Tx, files: { id: string; name: string }[], uploader: string, requestId?: string) {
  const ids = [...new Set(files.map((f) => f.id))];
  if (ids.length !== files.length) throw new ApiError("The same file is attached twice", 422);
  if (!ids.length) return;
  const found = await tx.select({ id: StudioBlobs.id, uploadedBy: StudioBlobs.uploadedBy }).from(StudioBlobs).where(inArray(StudioBlobs.id, ids));
  const attached = requestId
    ? new Set((await tx.select({ id: StudioRequestAttachments.blobId }).from(StudioRequestAttachments).where(eq(StudioRequestAttachments.requestId, requestId))).map((a) => a.id))
    : new Set<string>();
  for (const id of ids) {
    const b = found.find((x) => x.id === id);
    if (!b || (b.uploadedBy !== uploader && !attached.has(id))) throw new ApiError("One of the files wasn't uploaded properly. Attach it again.", 422, "FILE_NOT_FOUND");
  }
}

/** Anyone at YPF can ask the media team for something, from any YPF app. */
export async function createRequest(caller: Caller, input: RequestInput): Promise<string> {
  const priority = input.priority ?? "normal";
  if (priority === "urgent" && (input.urgentReason ?? "").trim().length < 5) throw new ApiError("Say why it's urgent", 422);
  checkLeadTime(input.type, input.deadline, priority);
  if (input.eventId) await requireEvent(input.eventId);
  const cid = await campaignId(input.campaign);

  return dbClient.db.transaction(async (tx) => {
    await checkFiles(tx, input.attachments ?? [], caller.constituentId);
    const [r] = await tx
      .insert(StudioDesignRequests)
      .values({
        fromApp: input.from ?? "studio",
        type: input.type,
        title: input.title.trim(),
        brief: input.brief.trim(),
        channels: [...new Set(input.channels)],
        deadline: input.deadline,
        umsEventId: input.eventId,
        requesterId: caller.constituentId,
        audience: input.audience?.trim() ?? "",
        keyMessage: input.keyMessage?.trim() ?? "",
        mustInclude: input.mustInclude?.trim() ?? "",
        approver: input.approver?.trim() ?? "",
        priority,
        urgentReason: priority === "urgent" ? input.urgentReason!.trim() : null,
        campaignId: cid,
      })
      .returning();
    if (input.attachments?.length) await tx.insert(StudioRequestAttachments).values(input.attachments.map((a) => ({ requestId: r.id, blobId: a.id, name: a.name.trim() })));
    await addHistory(tx, r.id, caller.constituentId, "created", "Requested");
    await auditStudio(tx, caller, "studio.request_created", { type: "design_request", id: r.id }, { target: r.title, detail: `${r.type} · due ${r.deadline}${priority === "urgent" ? " · urgent" : ""} · from ${r.fromApp}`, after: { type: r.type, deadline: r.deadline, from: r.fromApp } });
    await publishEvent(tx, { type: StudioEvents.REQUEST_CREATED, aggregate: { type: "design_request", id: r.id }, payload: { requestId: r.id, from: r.fromApp, type: r.type, urgent: priority === "urgent" }, actor: caller.actor });
    return r.id;
  });
}

export type RequestPatch = Partial<Pick<RequestInput, "type" | "title" | "brief" | "channels" | "deadline" | "eventId" | "audience" | "keyMessage" | "mustInclude" | "approver" | "campaign">> & { attachments?: { id: string; name: string }[] };

/** The person who asked can change the brief until work starts; the comms lead can at any point while it's open. */
export async function updateRequest(v: Viewer, caller: Caller, id: string, patch: RequestPatch): Promise<void> {
  const r = await requireVisible(v, id);
  const lead = canAssign(v.subject);
  if (r.requesterId !== v.constituentId && !lead) throw new ApiError("Only the person who asked, or the comms lead, can change it", 403);
  if (["done", "declined", "cancelled"].includes(r.status)) throw new ApiError("This request is closed. Reopen it to change it.", 409);
  if (r.status !== "todo" && !lead) throw new ApiError("Work has started; add a comment instead so the designer sees it", 409);

  const type = (patch.type ?? r.type) as RequestType;
  const deadline = patch.deadline ?? r.deadline;
  if ((patch.type || patch.deadline) && !lead) checkLeadTime(type, deadline, r.priority as "normal" | "urgent");
  if (patch.eventId) await requireEvent(patch.eventId);
  const cid = patch.campaign === undefined ? undefined : await campaignId(patch.campaign);

  await dbClient.db.transaction(async (tx) => {
    if (patch.attachments) await checkFiles(tx, patch.attachments, caller.constituentId, id);
    const set: Partial<typeof StudioDesignRequests.$inferInsert> = { updatedAt: new Date() };
    if (patch.type) set.type = patch.type;
    if (patch.title !== undefined) set.title = patch.title.trim();
    if (patch.brief !== undefined) set.brief = patch.brief.trim();
    if (patch.channels) set.channels = [...new Set(patch.channels)];
    if (patch.deadline) set.deadline = patch.deadline;
    if (patch.eventId !== undefined) set.umsEventId = patch.eventId;
    if (patch.audience !== undefined) set.audience = patch.audience.trim();
    if (patch.keyMessage !== undefined) set.keyMessage = patch.keyMessage.trim();
    if (patch.mustInclude !== undefined) set.mustInclude = patch.mustInclude.trim();
    if (patch.approver !== undefined) set.approver = patch.approver.trim();
    if (cid !== undefined) set.campaignId = cid;
    await tx.update(StudioDesignRequests).set(set).where(eq(StudioDesignRequests.id, id));
    if (patch.attachments) {
      await tx.delete(StudioRequestAttachments).where(and(eq(StudioRequestAttachments.requestId, id)));
      if (patch.attachments.length) await tx.insert(StudioRequestAttachments).values(patch.attachments.map((a) => ({ requestId: id, blobId: a.id, name: a.name.trim() })));
    }
    await addHistory(tx, id, caller.constituentId, "updated", "Brief updated", r.assigneeId);
    await auditStudio(tx, caller, "studio.request_updated", { type: "design_request", id }, { target: patch.title?.trim() ?? r.title, detail: Object.keys(patch).join(", ") });
  });
}

/** Opens a file on a request, if the caller may see the request. */
export async function requestAttachment(v: Viewer, id: string, blobId: string) {
  await requireVisible(v, id);
  const [row] = await dbClient.db
    .select({ name: StudioRequestAttachments.name, mime: StudioBlobs.mime, data: StudioBlobs.data })
    .from(StudioRequestAttachments)
    .innerJoin(StudioBlobs, eq(StudioBlobs.id, StudioRequestAttachments.blobId))
    .where(and(eq(StudioRequestAttachments.requestId, id), eq(StudioRequestAttachments.blobId, blobId)));
  if (!row) throw notFound("File");
  return row;
}
