/** Small state changes several flows share: history lines, sending a post back to review, keeping what a post uses in step. */
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { Tx } from "@/modules/core/public";
import { StudioPartnerApprovals, StudioPostChannels, StudioPostEvents, StudioPosts, StudioReviews } from "../../db/schema";
import { setAssetUsage } from "../library/usage";
import { auditPost, type PostRow } from "./access";
import { readSubject } from "./subject";

export const addEvent = (tx: Tx, postId: string, by: string | null, text: string) => tx.insert(StudioPostEvents).values({ postId, byId: by, text });

/** Asks partners to look again: their earlier answer was about words and pictures that have since changed. */
export async function resetPartnerApprovals(tx: Tx, postId: string): Promise<number> {
  const rows = await tx
    .update(StudioPartnerApprovals)
    .set({ status: "pending", note: "", decidedAt: null, decidedByName: null })
    .where(and(eq(StudioPartnerApprovals.postId, postId), ne(StudioPartnerApprovals.status, "pending"), sql`${StudioPartnerApprovals.revokedAt} IS NULL`))
    .returning({ id: StudioPartnerApprovals.id });
  return rows.length;
}

/** Channels that were waiting to go out go back to "waiting"; nothing that is already live is touched. */
export async function unscheduleChannels(tx: Tx, postId: string): Promise<void> {
  await tx
    .update(StudioPostChannels)
    .set({ status: "pending", manualKind: null, manualPackage: null, error: null, attempts: 0, nextAttemptAt: null, scheduledAt: null, updatedAt: new Date() })
    .where(and(eq(StudioPostChannels.postId, postId), inArray(StudioPostChannels.status, ["scheduled", "failed"])));
  await tx
    .update(StudioPostChannels)
    .set({ status: "pending", manualKind: null, manualPackage: null, error: null, updatedAt: new Date() })
    .where(and(eq(StudioPostChannels.postId, postId), eq(StudioPostChannels.status, "manual"), eq(StudioPostChannels.manualKind, "post")));
}

/**
 * Tampering control: once what reviewers approved has changed, approval is void. The post goes back
 * to review as a new round, its schedule is cancelled and partners are asked again.
 */
export async function sendBackToReview(tx: Tx, post: PostRow, who: { by: string | null; actor: Parameters<typeof auditPost>[1]["actor"]; request?: Parameters<typeof auditPost>[1]["request"] }, text: string): Promise<void> {
  await unscheduleChannels(tx, post.id);
  await tx
    .update(StudioPosts)
    .set({ status: "in_review", reviewRound: post.reviewRound + 1, approvedHash: null, approvedVersionIds: [], approvedAt: null, updatedAt: new Date() })
    .where(eq(StudioPosts.id, post.id));
  await resetPartnerApprovals(tx, post.id);
  await addEvent(tx, post.id, who.by, text);
  await auditPost(tx, who, "post.returned_to_review", post.id, { reason: text, previousStatus: post.status, round: post.reviewRound + 1 });
}

/** Brings a post's snapshot of its subject (assets, preview, labels, hash) up to date and refreshes where the media is used. */
export async function refreshSnapshot(tx: Tx, post: PostRow): Promise<PostRow> {
  const s = await readSubject(post.subjectKind, post.subjectId, tx);
  const [row] = await tx
    .update(StudioPosts)
    .set({ assetIds: s.assetIds, subjectHash: s.hash, preview: s.preview, aiLabels: s.aiLabels, blurred: s.blurred, updatedAt: new Date() })
    .where(eq(StudioPosts.id, post.id))
    .returning();
  await setAssetUsage("post", post.id, post.title, s.assetIds, tx);
  return row;
}

/** Whether anyone has answered in this post's current review round. */
export async function hasDecisions(tx: Tx, post: PostRow): Promise<boolean> {
  const [r] = await tx.select({ id: StudioReviews.id }).from(StudioReviews).where(and(eq(StudioReviews.postId, post.id), eq(StudioReviews.round, post.reviewRound))).limit(1);
  return !!r;
}
