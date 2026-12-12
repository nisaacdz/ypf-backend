/** Posts as the screens show them: channels, this round's reviews, comments, history and partner approvals gathered in a few queries. */
import { and, asc, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioPartnerApprovals, StudioPostChannels, StudioPostEvents, StudioReviewComments, StudioReviews, type ManualPackageJson } from "../../db/schema";
import { campaignNames } from "../work/campaigns";
import { namesOf } from "../work/people";
import type { PostRow } from "./access";
import { openToken } from "../library/tokens";

export const PARTNER_CONTEXT = "studio.partner_approval_token";

export interface PostDto {
  id: string;
  title: string;
  subject: { kind: "design" | "video" | "photo"; id: string };
  assetIds: string[];
  blurred: Record<string, string[]>;
  channels: {
    platform: string;
    caption: string;
    altText: string;
    status: string;
    url: string | null;
    publishedAt: string | null;
    error: string | null;
    /** A person has something to do by hand: post it ("post") or take it down ("remove"). */
    manual: { kind: "post" | "remove"; package: ManualPackageJson | null } | null;
  }[];
  status: PostRow["status"];
  declineReason: string | null;
  partnerApprovals: { token: string; partner: string; email: string; status: string; note: string; requestedBy: string; requestedAt: string; decidedAt: string | null; decidedBy: string | null }[];
  partnerRequired: boolean;
  history: { at: string; by: string; text: string }[];
  sensitive: string[];
  authorId: string;
  reviews: { by: string; decision: "approve" | "changes"; note: string; at: string }[];
  comments: { id: string; by: string; text: string; at: string; anchor: { x: number; y: number } | null; resolved: boolean }[];
  scheduledAt: string | null;
  createdAt: string;
  campaign: string | null;
  preview: string;
  aiLabels: string[];
}

const group = <T, K>(list: T[], key: (t: T) => K) => {
  const m = new Map<K, T[]>();
  for (const x of list) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return m;
};

export async function postDtos(rows: PostRow[], reader?: { hideLinks: boolean }): Promise<{ rows: PostDto[]; names: Record<string, string> }> {
  if (!rows.length) return { rows: [], names: {} };
  const ids = rows.map((r) => r.id);
  const db = dbClient.db;
  const [channels, reviews, comments, events, partners, campaigns] = await Promise.all([
    db.select().from(StudioPostChannels).where(inArray(StudioPostChannels.postId, ids)).orderBy(asc(StudioPostChannels.createdAt)),
    db.select().from(StudioReviews).where(and(inArray(StudioReviews.postId, ids), inArray(StudioReviews.decision, ["approve", "changes"]))).orderBy(asc(StudioReviews.at)),
    db.select().from(StudioReviewComments).where(inArray(StudioReviewComments.postId, ids)).orderBy(asc(StudioReviewComments.createdAt)),
    db.select().from(StudioPostEvents).where(inArray(StudioPostEvents.postId, ids)).orderBy(asc(StudioPostEvents.at)),
    db.select().from(StudioPartnerApprovals).where(inArray(StudioPartnerApprovals.postId, ids)).orderBy(asc(StudioPartnerApprovals.requestedAt)),
    campaignNames("post", ids),
  ]);
  const chBy = group(channels, (c) => c.postId);
  const rvBy = group(reviews, (c) => c.postId);
  const cmBy = group(comments, (c) => c.postId);
  const evBy = group(events, (c) => c.postId);
  const paBy = group(partners.filter((p) => !p.revokedAt), (c) => c.postId);
  const now = Date.now();

  const out: PostDto[] = await Promise.all(
    rows.map(async (p) => ({
      id: p.id,
      title: p.title,
      subject: { kind: p.subjectKind, id: p.subjectId },
      assetIds: p.assetIds,
      blurred: p.blurred,
      channels: (chBy.get(p.id) ?? []).map((c) => ({
        platform: c.platform,
        caption: c.caption,
        altText: c.altText,
        status: c.status,
        url: c.url,
        publishedAt: c.publishedAt?.toISOString() ?? null,
        error: c.error,
        manual: c.manualKind ? { kind: c.manualKind, package: c.manualPackage } : null,
      })),
      status: p.status,
      declineReason: p.declineReason,
      partnerApprovals: await Promise.all(
        (paBy.get(p.id) ?? []).map(async (a) => ({
          // The link can be copied again while it is waiting for an answer; afterwards it is only a label.
          token: a.status === "pending" && a.expiresAt.getTime() > now && !reader?.hideLinks ? await openToken(a.tokenEncrypted, PARTNER_CONTEXT).catch(() => `ended-${a.id}`) : `ended-${a.id}`,
          partner: a.partner,
          email: a.email,
          status: a.status,
          note: a.note,
          requestedBy: a.requestedBy,
          requestedAt: a.requestedAt.toISOString(),
          decidedAt: a.decidedAt?.toISOString() ?? null,
          decidedBy: a.decidedByName,
        })),
      ),
      partnerRequired: p.partnerRequired,
      history: (evBy.get(p.id) ?? []).map((e) => ({ at: e.at.toISOString(), by: e.byId ?? "system", text: e.text })),
      sensitive: p.sensitive,
      authorId: p.authorId,
      reviews: (rvBy.get(p.id) ?? []).filter((r) => r.round === p.reviewRound).map((r) => ({ by: r.reviewerId, decision: r.decision as "approve" | "changes", note: r.note, at: r.at.toISOString() })),
      comments: (cmBy.get(p.id) ?? []).map((c) => ({ id: c.id, by: c.authorId, text: c.body, at: c.createdAt.toISOString(), anchor: c.anchor, resolved: c.resolved })),
      scheduledAt: p.scheduledAt?.toISOString() ?? null,
      createdAt: p.createdAt.toISOString(),
      campaign: campaigns.get(p.id) ?? null,
      preview: p.preview,
      aiLabels: p.aiLabels,
    })),
  );
  const names = await namesOf(out.flatMap((p) => [p.authorId, ...p.reviews.map((r) => r.by), ...p.comments.map((c) => c.by), ...p.history.map((h) => h.by), ...p.partnerApprovals.map((a) => a.requestedBy)]).filter((x) => x !== "system"));
  return { rows: out, names };
}

export async function channelsOf(postId: string) {
  return dbClient.db.select().from(StudioPostChannels).where(eq(StudioPostChannels.postId, postId)).orderBy(asc(StudioPostChannels.createdAt));
}
