/** Loading media requests with everything the screens show (files, comments, history, links) in a few queries. */
import { asc, desc, eq, inArray, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioBlobs } from "../../db/schema";
import {
  StudioCampaigns,
  StudioDesignRequests,
  StudioRequestAttachments,
  StudioRequestComments,
  StudioRequestHistory,
  StudioRequestLinks,
} from "../../db/schema";
import { namesOf } from "./people";

type RequestRow = typeof StudioDesignRequests.$inferSelect;

export interface RequestFileDto {
  id: string;
  name: string;
  /** Path under /api/v1/studio; the session cookie authorises it. */
  url: string;
  size: number;
  type: string;
}

export interface DesignRequestDto {
  id: string;
  from: string;
  type: RequestRow["type"];
  title: string;
  brief: string;
  channels: string[];
  deadline: string;
  eventId: string | null;
  requesterId: string;
  assigneeId: string | null;
  status: RequestRow["status"];
  linked: { kind: "design" | "video"; id: string } | null;
  audience: string;
  keyMessage: string;
  mustInclude: string;
  approver: string;
  priority: "normal" | "urgent";
  urgentReason: string | null;
  attachments: RequestFileDto[];
  comments: { id: string; by: string; text: string; at: string }[];
  history: { at: string; by: string; text: string }[];
  declineReason: string | null;
  links: { kind: "design" | "video" | "post"; id: string; title: string }[];
  campaign: string | null;
  createdAt: string;
}

const iso = (d: Date) => d.toISOString();

/** Builds the full shape for these rows, newest first. Also returns the names of the people on them. */
export async function hydrate(rows: RequestRow[]): Promise<{ rows: DesignRequestDto[]; names: Record<string, string> }> {
  if (!rows.length) return { rows: [], names: {} };
  const ids = rows.map((r) => r.id);
  const db = dbClient.db;
  const [files, comments, history, links, campaigns] = await Promise.all([
    db
      .select({ requestId: StudioRequestAttachments.requestId, blobId: StudioRequestAttachments.blobId, name: StudioRequestAttachments.name, bytes: StudioBlobs.bytes, mime: StudioBlobs.mime })
      .from(StudioRequestAttachments)
      .innerJoin(StudioBlobs, eq(StudioBlobs.id, StudioRequestAttachments.blobId))
      .where(inArray(StudioRequestAttachments.requestId, ids))
      .orderBy(asc(StudioRequestAttachments.createdAt)),
    db.select().from(StudioRequestComments).where(inArray(StudioRequestComments.requestId, ids)).orderBy(asc(StudioRequestComments.createdAt)),
    db.select().from(StudioRequestHistory).where(inArray(StudioRequestHistory.requestId, ids)).orderBy(asc(StudioRequestHistory.at)),
    db.select().from(StudioRequestLinks).where(inArray(StudioRequestLinks.requestId, ids)).orderBy(asc(StudioRequestLinks.createdAt)),
    (() => {
      const cids = [...new Set(rows.map((r) => r.campaignId).filter((x): x is string => !!x))];
      return cids.length ? db.select({ id: StudioCampaigns.id, name: StudioCampaigns.name }).from(StudioCampaigns).where(inArray(StudioCampaigns.id, cids)) : Promise.resolve([]);
    })(),
  ]);
  const campaignName = new Map(campaigns.map((c) => [c.id, c.name]));
  const by = <T extends { requestId: string }>(list: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of list) m.set(x.requestId, [...(m.get(x.requestId) ?? []), x]);
    return m;
  };
  const f = by(files), c = by(comments), h = by(history), l = by(links);
  const names = await namesOf([...rows.flatMap((r) => [r.requesterId, r.assigneeId]), ...comments.map((x) => x.authorId), ...history.map((x) => x.byId)]);
  return {
    names,
    rows: rows.map((r) => ({
      id: r.id,
      from: r.fromApp,
      type: r.type,
      title: r.title,
      brief: r.brief,
      channels: r.channels,
      deadline: r.deadline,
      eventId: r.umsEventId,
      requesterId: r.requesterId,
      assigneeId: r.assigneeId,
      status: r.status,
      linked: r.linkedKind && r.linkedId ? { kind: r.linkedKind as "design" | "video", id: r.linkedId } : null,
      audience: r.audience,
      keyMessage: r.keyMessage,
      mustInclude: r.mustInclude,
      approver: r.approver,
      priority: r.priority as "normal" | "urgent",
      urgentReason: r.urgentReason,
      attachments: (f.get(r.id) ?? []).map((a) => ({ id: a.blobId, name: a.name, url: `/requests/${r.id}/attachments/${a.blobId}`, size: a.bytes, type: a.mime })),
      comments: (c.get(r.id) ?? []).map((x) => ({ id: x.id, by: x.authorId, text: x.text, at: iso(x.createdAt) })),
      history: (h.get(r.id) ?? []).map((x) => ({ at: iso(x.at), by: x.byId ?? "system", text: x.text })),
      declineReason: r.declineReason,
      links: (l.get(r.id) ?? []).map((x) => ({ kind: x.kind as "design" | "video" | "post", id: x.refId, title: x.title })),
      campaign: r.campaignId ? (campaignName.get(r.campaignId) ?? null) : null,
      createdAt: iso(r.createdAt),
    })),
  };
}

export async function loadRequests(where: SQL | undefined, limit = 300) {
  const rows = await dbClient.db.select().from(StudioDesignRequests).where(where).orderBy(desc(StudioDesignRequests.createdAt)).limit(limit);
  return hydrate(rows);
}

export async function requestRow(id: string): Promise<RequestRow | null> {
  const [r] = await dbClient.db.select().from(StudioDesignRequests).where(eq(StudioDesignRequests.id, id)).limit(1);
  return r ?? null;
}
