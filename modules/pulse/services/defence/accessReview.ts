/**
 * Quarterly access review. A campaign freezes the list of sensitive-role grants; reviewers keep or remove each
 * one (never their own), with a note; closing the campaign carries out the removals through core's role revoke,
 * audited one by one. Anything undecided when the campaign is due is flagged to the lead.
 */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { getRole, revokeRoleInTx, type Actor, type RequestContext } from "@/modules/core/public";
import { PulseAccessReviewItems, PulseAccessReviews } from "../../db/schema/security";
import { DAY, auditPulse, iso, namesOf, userId } from "./common";
import { sensitiveGrants } from "./access";

type Review = typeof PulseAccessReviews.$inferSelect;
type Item = typeof PulseAccessReviewItems.$inferSelect;

export interface ReviewView {
  id: string;
  title: string;
  status: "open" | "closed";
  dueAt: string;
  openedAt: string;
  closedAt: string | null;
  total: number;
  decided: number;
  toRemove: number;
  overdue: boolean;
}
const view = (r: Review, items: Item[]): ReviewView => ({ id: r.id, title: r.title, status: r.status as ReviewView["status"], dueAt: r.dueAt.toISOString(), openedAt: r.openedAt.toISOString(), closedAt: iso(r.closedAt), total: items.length, decided: items.filter((i) => i.decision).length, toRemove: items.filter((i) => i.decision === "remove" && !i.appliedAt).length, overdue: r.status === "open" && r.dueAt.getTime() < Date.now() });

export async function listReviews(): Promise<ReviewView[]> {
  const [reviews, items] = await Promise.all([dbClient.db.select().from(PulseAccessReviews).orderBy(desc(PulseAccessReviews.openedAt)).limit(40), dbClient.db.select().from(PulseAccessReviewItems)]);
  return reviews.map((r) => view(r, items.filter((i) => i.reviewId === r.id)));
}

export async function openReview(actor: Actor, input: { title: string; dueDays: number }, request?: RequestContext): Promise<ReviewView> {
  const [open] = await dbClient.db.select({ id: PulseAccessReviews.id }).from(PulseAccessReviews).where(eq(PulseAccessReviews.status, "open"));
  if (open) throw new ApiError("A review is already open. Finish and close it first.", 409);
  const grants = await sensitiveGrants();
  if (!grants.length) throw new ApiError("Nobody holds a sensitive role, so there is nothing to review.", 409);
  return dbClient.db.transaction(async (tx) => {
    const [r] = await tx.insert(PulseAccessReviews).values({ title: input.title.trim(), dueAt: new Date(Date.now() + input.dueDays * DAY), openedBy: userId(actor) }).returning();
    const items = await tx.insert(PulseAccessReviewItems).values(grants.map((g) => ({ reviewId: r.id, constituentId: g.constituent_id, assignmentId: g.assignment_id, role: g.role, scopeType: g.scope_type }))).returning();
    await auditPulse(tx, actor, "access_review.opened", { type: "access_review", id: r.id }, { metadata: { grants: items.length, dueAt: r.dueAt.toISOString() }, request });
    return view(r, items);
  });
}

export async function reviewDetail(id: string) {
  const [r] = await dbClient.db.select().from(PulseAccessReviews).where(eq(PulseAccessReviews.id, id));
  if (!r) throw new ApiError("Review not found", 404);
  const items = await dbClient.db.select().from(PulseAccessReviewItems).where(eq(PulseAccessReviewItems.reviewId, id));
  const facts = new Map((await sensitiveGrants(items.map((i) => i.constituentId))).map((g) => [g.assignment_id, g]));
  const people = await namesOf([...items.flatMap((i) => [i.constituentId, i.decidedBy])]);
  return {
    review: view(r, items),
    items: items
      .map((i) => ({ id: i.id, personId: i.constituentId, person: people[i.constituentId] ?? "Someone", role: i.role, label: getRole(i.role)?.label ?? i.role, scope: i.scopeType, decision: i.decision as "keep" | "remove" | null, decidedBy: i.decidedBy, decidedAt: iso(i.decidedAt), note: i.note, applied: !!i.appliedAt, stillHeld: facts.has(i.assignmentId), mfa: facts.get(i.assignmentId)?.mfa ?? null, lastSignIn: facts.get(i.assignmentId)?.last_sign_in ? new Date(facts.get(i.assignmentId)!.last_sign_in!).toISOString() : null }))
      .sort((a, b) => a.person.localeCompare(b.person) || a.role.localeCompare(b.role)),
    people,
  };
}

export async function decideItem(actor: Actor, itemId: string, decision: "keep" | "remove", note: string, request?: RequestContext): Promise<void> {
  const [item] = await dbClient.db.select().from(PulseAccessReviewItems).where(eq(PulseAccessReviewItems.id, itemId));
  if (!item) throw new ApiError("Item not found", 404);
  const [r] = await dbClient.db.select().from(PulseAccessReviews).where(eq(PulseAccessReviews.id, item.reviewId));
  if (r.status !== "open") throw new ApiError("This review is closed.", 409);
  if (item.constituentId === userId(actor)) throw new ApiError("You can't review your own access. Someone else decides it.", 403, "SOD_SELF");
  if (decision === "remove" && note.trim().length < 5) throw new ApiError("Say why the role should be removed.", 422);
  await dbClient.db.transaction(async (tx) => {
    await tx.update(PulseAccessReviewItems).set({ decision, decidedBy: userId(actor), decidedAt: new Date(), note: note.trim() || null }).where(eq(PulseAccessReviewItems.id, itemId));
    await auditPulse(tx, actor, "access_review.decided", { type: "access_review_item", id: itemId }, { metadata: { review: item.reviewId, person: item.constituentId, role: item.role, decision }, reason: note.trim() || undefined, request });
  });
}

/** Closes the campaign and carries out every "remove" through core. Returns how many roles were removed. */
export async function closeReview(actor: Actor, id: string, request?: RequestContext): Promise<{ removed: number; undecided: number }> {
  const [r] = await dbClient.db.select().from(PulseAccessReviews).where(eq(PulseAccessReviews.id, id));
  if (!r) throw new ApiError("Review not found", 404);
  if (r.status === "closed") throw new ApiError("This review is already closed.", 409);
  const items = await dbClient.db.select().from(PulseAccessReviewItems).where(eq(PulseAccessReviewItems.reviewId, id));
  const undecided = items.filter((i) => !i.decision).length;
  let removed = 0;
  await dbClient.db.transaction(async (tx) => {
    for (const i of items.filter((x) => x.decision === "remove" && !x.appliedAt)) {
      try {
        await revokeRoleInTx(tx, i.assignmentId, `Access review "${r.title}": ${i.note ?? "removed"}`, actor, request);
        removed++;
      } catch (e) {
        // Already gone (someone removed it meanwhile): fine, nothing to do. Anything else stops the close.
        if ((e as { statusCode?: number }).statusCode !== 404) throw e;
      }
      await tx.update(PulseAccessReviewItems).set({ appliedAt: new Date() }).where(eq(PulseAccessReviewItems.id, i.id));
    }
    await tx.update(PulseAccessReviews).set({ status: "closed", closedBy: userId(actor), closedAt: new Date() }).where(eq(PulseAccessReviews.id, id));
    await auditPulse(tx, actor, "access_review.closed", { type: "access_review", id }, { metadata: { removed, undecided, kept: items.filter((i) => i.decision === "keep").length }, request });
  });
  return { removed, undecided };
}

/** Open reviews past their due date with decisions still missing (for the lead's list). */
export async function overdueReviews(): Promise<{ id: string; title: string; dueAt: string; undecided: number }[]> {
  const rows = await dbClient.db
    .select({ id: PulseAccessReviews.id, title: PulseAccessReviews.title, dueAt: PulseAccessReviews.dueAt, undecided: sql<number>`count(${PulseAccessReviewItems.id}) filter (where ${PulseAccessReviewItems.decision} is null)::int` })
    .from(PulseAccessReviews)
    .innerJoin(PulseAccessReviewItems, eq(PulseAccessReviewItems.reviewId, PulseAccessReviews.id))
    .where(and(eq(PulseAccessReviews.status, "open"), sql`${PulseAccessReviews.dueAt} < now()`, isNull(PulseAccessReviews.closedAt)))
    .groupBy(PulseAccessReviews.id);
  return rows.filter((r) => r.undecided > 0).map((r) => ({ id: r.id, title: r.title, dueAt: r.dueAt.toISOString(), undecided: r.undecided }));
}
