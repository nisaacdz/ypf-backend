/** What Publishing tells the other Studio areas: Creative's guards and edit listener, Work's targets, the home page. */
import { and, count, eq, gte, inArray, lte } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioPostChannels, StudioPosts } from "../../db/schema";
import { registerEditListener, registerLiveUseGuard } from "../creative/hooks";
import { registerDashboardPart } from "../dashboard";
import { registerWorkTarget } from "../work/targets";
import { readerFor, visiblePosts } from "./access";
import { postDtos } from "./dto";
import { hasDecisions, refreshSnapshot, resetPartnerApprovals, addEvent, sendBackToReview } from "./lifecycle";
import { postsByIds } from "./posts";

const OPEN = ["draft", "in_review", "changes", "approved", "scheduled"] as const;

export function registerIntegrations(): void {
  // A design or video that is in a post people are reviewing, or that is scheduled or live, can't be deleted.
  registerLiveUseGuard(async (kind, id) => {
    const [r] = await dbClient.db
      .select({ id: StudioPosts.id })
      .from(StudioPosts)
      .where(and(eq(StudioPosts.subjectKind, kind), eq(StudioPosts.subjectId, id), inArray(StudioPosts.status, ["in_review", "approved", "scheduled", "published"])))
      .limit(1);
    return !!r;
  });

  // Tampering control: any edit to what an approved post uses returns it to review as a new round.
  registerEditListener("publishing", async (e) => {
    const posts = await dbClient.db.select().from(StudioPosts).where(and(eq(StudioPosts.subjectKind, e.kind), eq(StudioPosts.subjectId, e.id), inArray(StudioPosts.status, [...OPEN])));
    for (const p of posts) {
      await dbClient.db.transaction(async (tx) => {
        const [post] = await tx.select().from(StudioPosts).where(eq(StudioPosts.id, p.id)).for("update");
        if (!post || !OPEN.includes(post.status as (typeof OPEN)[number])) return;
        const fresh = await refreshSnapshot(tx, post);
        const who = { actor: { type: "USER" as const, constituentId: e.by }, by: e.by };
        if (post.status === "approved" || post.status === "scheduled" || (post.status === "in_review" && (await hasDecisions(tx, post)))) {
          await sendBackToReview(tx, { ...fresh, status: post.status }, who, `The ${e.kind} was edited: needs review again`);
        } else {
          await resetPartnerApprovals(tx, post.id);
          await addEvent(tx, post.id, e.by, `The ${e.kind} was edited`);
        }
      });
    }
  });

  registerWorkTarget("post", {
    exists: async (id) => {
      const [r] = await dbClient.db.select({ id: StudioPosts.id }).from(StudioPosts).where(eq(StudioPosts.id, id));
      return !!r;
    },
    load: async (ids, viewer) => (await postsByIds(ids, readerFor(viewer))).rows,
  });

  registerDashboardPart("publishing", async (viewer) => {
    const reader = readerFor(viewer);
    const week = new Date(Date.now() + 7 * 86_400_000);
    const upcomingRows = await dbClient.db
      .select()
      .from(StudioPosts)
      .where(and(eq(StudioPosts.status, "scheduled"), lte(StudioPosts.scheduledAt, week)))
      .orderBy(StudioPosts.scheduledAt)
      .limit(100);
    const upcoming = (await postDtos((await visiblePosts(reader, upcomingRows)).slice(0, 20), reader)).rows;
    const reviewing = await dbClient.db.select().from(StudioPosts).where(eq(StudioPosts.status, "in_review"));
    const since = new Date(Date.now() - 30 * 86_400_000);
    const published = await dbClient.db
      .select({ postId: StudioPostChannels.postId, n: count() })
      .from(StudioPostChannels)
      .where(and(eq(StudioPostChannels.status, "published"), gte(StudioPostChannels.publishedAt, since)))
      .groupBy(StudioPostChannels.postId);
    const visible = reader.level === "all" ? null : new Set((await visiblePosts(reader, await dbClient.db.select().from(StudioPosts).where(inArray(StudioPosts.id, published.map((p) => p.postId).length ? published.map((p) => p.postId) : ["00000000-0000-0000-0000-000000000000"])))).map((p) => p.id));
    return {
      upcoming,
      inReview: (await visiblePosts(reader, reviewing)).length,
      published30: published.filter((p) => !visible || visible.has(p.postId)).reduce((n, p) => n + p.n, 0),
    };
  });
}

