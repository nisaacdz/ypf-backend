/**
 * Review: sending a post for review, the reviewers' decisions, and comments pinned to the picture.
 *
 * Rules held here (and, for the last, by a database trigger too):
 *  · the author can never approve or review their own post;
 *  · a post with a sensitive tag (children is added automatically) needs two different approvers;
 *  · approval binds the exact content hash that was reviewed; if it changes later the post goes back to review;
 *  · the consent gate runs when it is sent and again when it is approved.
 */
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { StudioPosts, StudioReviewComments, StudioReviews } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { auditPost, mustSee, type Caller, type Reader } from "./access";
import { assertGate } from "./gate";
import { addEvent, hasDecisions, refreshSnapshot, resetPartnerApprovals } from "./lifecycle";
import { loadPost } from "./posts";
import { currentHash } from "./subject";

export const Decision = z.object({ decision: z.enum(["approve", "changes", "decline"]), note: z.string().trim().max(2000).default("") });
export const Submit = z.object({ proposedAt: z.iso.datetime({ offset: true }).nullable().default(null) });
export const CommentBody = z.object({
  text: z.string().trim().min(2, "Write a comment").max(2000),
  anchor: z.object({ x: z.number().min(0).max(100), y: z.number().min(0).max(100) }).nullable().default(null),
});

export const approvalsNeeded = (post: { sensitive: string[] }): number => (post.sensitive.length ? 2 : 1);

export async function submitPost(c: Caller, id: string, proposedAt: string | null): Promise<void> {
  const before = await loadPost(id);
  if (before.authorId !== c.userId && !c.isLead) throw new ApiError("Only the author sends it for review", 403, "NOT_AUTHOR");
  await dbClient.db.transaction(async (tx) => {
    const [post] = await tx.select().from(StudioPosts).where(eq(StudioPosts.id, id)).for("update");
    if (post.status !== "draft" && post.status !== "changes") throw new ApiError("It's already in review", 409, "NOT_EDITABLE");
    const fresh = await refreshSnapshot(tx, post);
    const [{ n }] = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM studio.post_channels WHERE post_id = ${id}`);
    if (!n) throw new ApiError("Choose at least one channel", 422);
    await assertGate(fresh, tx);
    const round = (await hasDecisions(tx, post)) ? post.reviewRound + 1 : post.reviewRound;
    await tx.update(StudioPosts).set({ status: "in_review", reviewRound: round, scheduledAt: proposedAt ? new Date(proposedAt) : null, declineReason: null, updatedAt: new Date() }).where(eq(StudioPosts.id, id));
    // A new round asks partners again; their earlier answer is final only for the round it was given in.
    if (round > post.reviewRound) await resetPartnerApprovals(tx, id);
    await addEvent(tx, id, c.userId, "Sent for review");
    await auditPost(tx, c, "post.submitted", id, { round, proposedAt, sensitive: post.sensitive, hash: fresh.subjectHash });
  });
}

export async function reviewPost(c: Caller, id: string, decision: z.infer<typeof Decision>["decision"], noteIn: string): Promise<void> {
  const note = noteIn.trim();
  const before = await loadPost(id);
  if (before.authorId === c.userId) throw new ApiError("You can't approve your own post", 403, "SOD_SELF");
  c.need(P.APPROVE, { resource: { createdBy: before.authorId } });
  if (decision !== "approve" && note.length < 5) throw new ApiError(decision === "changes" ? "Say what to change" : "Say why it won't go out", 422);

  let stale = false;
  await dbClient.db.transaction(async (tx) => {
    const [post] = await tx.select().from(StudioPosts).where(eq(StudioPosts.id, id)).for("update");
    if (post.status !== "in_review") throw new ApiError("This isn't waiting for review", 409, "NOT_IN_REVIEW");
    const [mine] = await tx.select({ id: StudioReviews.id }).from(StudioReviews).where(and(eq(StudioReviews.postId, id), eq(StudioReviews.round, post.reviewRound), eq(StudioReviews.reviewerId, c.userId)));
    if (mine) throw new ApiError("You've already reviewed this", 409, "ALREADY_REVIEWED");

    if (decision === "approve") {
      const now = await currentHash(post.subjectKind, post.subjectId, tx);
      if (now !== post.subjectHash) {
        // What was sent is no longer what is there: nobody can approve content they didn't see.
        await tx.update(StudioPosts).set({ status: "changes", updatedAt: new Date() }).where(eq(StudioPosts.id, id));
        await addEvent(tx, id, c.userId, "Changed after it was sent: sent back to the author");
        await auditPost(tx, c, "post.review_stale", id, { expected: post.subjectHash, found: now });
        stale = true;
        return;
      }
      await assertGate(post, tx);
    }

    await tx.insert(StudioReviews).values({ postId: id, round: post.reviewRound, reviewerId: c.userId, decision, note, subjectHash: post.subjectHash });

    if (decision === "decline") {
      await tx.update(StudioPosts).set({ status: "declined", declineReason: note, updatedAt: new Date() }).where(eq(StudioPosts.id, id));
      await addEvent(tx, id, c.userId, `Declined: ${note}`);
      await auditPost(tx, c, "post.declined", id, { round: post.reviewRound }, note);
      return;
    }
    if (decision === "changes") {
      await tx.update(StudioPosts).set({ status: "changes", updatedAt: new Date() }).where(eq(StudioPosts.id, id));
      await addEvent(tx, id, c.userId, `Asked for changes: ${note}`);
      await auditPost(tx, c, "post.changes_requested", id, { round: post.reviewRound }, note);
      return;
    }
    const rows = await tx.select({ by: StudioReviews.reviewerId }).from(StudioReviews).where(and(eq(StudioReviews.postId, id), eq(StudioReviews.round, post.reviewRound), eq(StudioReviews.decision, "approve")));
    const approvals = new Set(rows.map((r) => r.by)).size;
    const needed = approvalsNeeded(post);
    if (approvals >= needed) {
      const versionIds = post.subjectKind === "photo" && post.preview ? [post.preview] : [];
      await tx.update(StudioPosts).set({ status: "approved", approvedHash: post.subjectHash, approvedVersionIds: versionIds, approvedAt: new Date(), updatedAt: new Date() }).where(eq(StudioPosts.id, id));
      await addEvent(tx, id, c.userId, needed > 1 ? "Approved (second approval)" : "Approved");
    } else {
      await addEvent(tx, id, c.userId, "Approved (a second reviewer is needed)");
    }
    await auditPost(tx, c, "post.approved", id, { round: post.reviewRound, approvals, needed, hash: post.subjectHash, versions: post.preview }, note || undefined);
  });
  if (stale) throw new ApiError("It changed after it was sent for review, so it has gone back to its author.", 409, "CHANGED_SINCE_SENT");
}

const commenters = (c: Caller) => c.needAny([P.EDIT, P.APPROVE, P.PUBLISH]);

export async function commentOnPost(c: Caller, r: Reader, id: string, text: string, anchor: { x: number; y: number } | null): Promise<string> {
  commenters(c);
  const post = await mustSee(r, await loadPost(id));
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx.insert(StudioReviewComments).values({ postId: id, authorId: c.userId, body: text, anchor }).returning({ id: StudioReviewComments.id });
    await auditPost(tx, c, "post.commented", id, { title: post.title, pinned: !!anchor });
    return row.id;
  });
}

export async function resolveComment(c: Caller, r: Reader, id: string, commentId: string, resolved: boolean): Promise<void> {
  commenters(c);
  await mustSee(r, await loadPost(id));
  const [row] = await dbClient.db
    .update(StudioReviewComments)
    .set(resolved ? { resolved: true, resolvedBy: c.userId, resolvedAt: new Date() } : { resolved: false, resolvedBy: null, resolvedAt: null })
    .where(and(eq(StudioReviewComments.id, commentId), eq(StudioReviewComments.postId, id)))
    .returning({ id: StudioReviewComments.id });
  if (!row) throw new ApiError("Comment not found", 404);
}
