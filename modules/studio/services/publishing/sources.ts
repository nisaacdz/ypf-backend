/**
 * What Publishing puts in the shared inbox (computed when asked, nothing is stored):
 *  · tasks: posts waiting for your review, posts sent back to you with changes, posts to remove by hand;
 *  · notifications: what happened to your posts (reviews, decisions, partner answers, ready to post, comments)
 *    and, for reviewers, posts sent for review.
 */
import { and, desc, eq, gte, inArray, isNull, ne } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioPostChannels, StudioPostEvents, StudioPosts, StudioReviewComments, StudioReviews, StudioTakedowns } from "../../db/schema";
import { StudioRoles } from "../../policies";
import { registerNoteSource, registerTaskSource, type StudioNote, type StudioTaskItem } from "../sources";
import { PLATFORM_LABEL } from "./adapters";
import { namesOf } from "../work/people";

const REVIEWERS: string[] = [StudioRoles.COMMS_LEAD, StudioRoles.REVIEWER];
const REMOVERS: string[] = [StudioRoles.COMMS_LEAD, StudioRoles.SAFEGUARDING];

const toneOf = (text: string): StudioNote["tone"] => (/^(Approved|Published|Posted)/.test(text) ? "good" : /^(Declined|Stopped|Blocked|Taken down)/.test(text) ? "bad" : /^(Asked for changes|Changed|Edited)/.test(text) || /asked for changes/.test(text) ? "warn" : "info");

let registered = false;
export function registerPublishingSources(): void {
  if (registered) return;
  registered = true;

  registerTaskSource("publishing", async (v) => {
    const out: StudioTaskItem[] = [];
    if (v.roles.some((r) => REVIEWERS.includes(r))) {
      const rows = await dbClient.db.select().from(StudioPosts).where(and(eq(StudioPosts.status, "in_review"), ne(StudioPosts.authorId, v.constituentId))).orderBy(desc(StudioPosts.updatedAt)).limit(50);
      const mine = rows.length ? await dbClient.db.select({ postId: StudioReviews.postId, round: StudioReviews.round }).from(StudioReviews).where(and(inArray(StudioReviews.postId, rows.map((r) => r.id)), eq(StudioReviews.reviewerId, v.constituentId))) : [];
      const names = await namesOf(rows.map((r) => r.authorId));
      const channels = rows.length ? await dbClient.db.select({ postId: StudioPostChannels.postId, platform: StudioPostChannels.platform }).from(StudioPostChannels).where(inArray(StudioPostChannels.postId, rows.map((r) => r.id))) : [];
      for (const p of rows) {
        if (mine.some((m) => m.postId === p.id && m.round === p.reviewRound)) continue;
        const where = channels.filter((c) => c.postId === p.id).map((c) => c.platform).join(", ");
        out.push({ id: `review-${p.id}`, kind: "REVIEW", title: `Review: ${p.title}`, detail: `${names[p.authorId] ?? "A teammate"} · ${where}${p.sensitive.length ? ` · ${p.sensitive.join(", ")}` : ""}`, href: `/review/${p.id}`, at: p.updatedAt.toISOString() });
      }
    }
    const sentBack = await dbClient.db.select().from(StudioPosts).where(and(eq(StudioPosts.authorId, v.constituentId), eq(StudioPosts.status, "changes"))).orderBy(desc(StudioPosts.updatedAt)).limit(50);
    if (sentBack.length) {
      const notes = await dbClient.db.select().from(StudioReviews).where(and(inArray(StudioReviews.postId, sentBack.map((p) => p.id)), eq(StudioReviews.decision, "changes"))).orderBy(desc(StudioReviews.at));
      for (const p of sentBack) {
        const last = notes.find((n) => n.postId === p.id);
        out.push({ id: `changes-${p.id}`, kind: "CHANGES", title: `Changes asked: ${p.title}`, detail: last?.note ?? "", href: `/review/${p.id}`, at: (last?.at ?? p.updatedAt).toISOString() });
      }
    }
    if (v.roles.some((r) => REMOVERS.includes(r))) {
      const open = await dbClient.db
        .select({ id: StudioTakedowns.id, postId: StudioTakedowns.postId, reason: StudioTakedowns.reason, at: StudioTakedowns.createdAt, title: StudioPosts.title, platform: StudioPostChannels.platform })
        .from(StudioTakedowns)
        .innerJoin(StudioPosts, eq(StudioPosts.id, StudioTakedowns.postId))
        .innerJoin(StudioPostChannels, eq(StudioPostChannels.id, StudioTakedowns.postChannelId))
        .where(and(eq(StudioTakedowns.result, "manual_task"), isNull(StudioTakedowns.doneAt)))
        .orderBy(desc(StudioTakedowns.createdAt))
        .limit(50);
      for (const t of open) out.push({ id: `takedown-${t.id}`, kind: "TAKEDOWN", title: `Remove by hand: ${t.title}`, detail: `${PLATFORM_LABEL[t.platform]} · ${t.reason.slice(0, 120)}`, href: `/review/${t.postId}`, at: t.at.toISOString() });
    }
    return out;
  });

  registerNoteSource("publishing", async (v, since) => {
    const out: StudioNote[] = [];
    const mine = await dbClient.db.select({ id: StudioPosts.id, title: StudioPosts.title }).from(StudioPosts).where(eq(StudioPosts.authorId, v.constituentId));
    const titles = new Map(mine.map((p) => [p.id, p.title]));
    if (mine.length) {
      const events = await dbClient.db.select().from(StudioPostEvents).where(and(inArray(StudioPostEvents.postId, mine.map((p) => p.id)), gte(StudioPostEvents.at, since))).orderBy(desc(StudioPostEvents.at)).limit(60);
      for (const e of events) {
        if (e.byId === v.constituentId || e.text === "Created") continue;
        out.push({ id: `post-event-${e.id}`, at: e.at.toISOString(), title: titles.get(e.postId) ?? "Your post", body: e.text.slice(0, 240), href: `/review/${e.postId}`, tone: toneOf(e.text) });
      }
      const comments = await dbClient.db.select().from(StudioReviewComments).where(and(inArray(StudioReviewComments.postId, mine.map((p) => p.id)), ne(StudioReviewComments.authorId, v.constituentId), gte(StudioReviewComments.createdAt, since))).orderBy(desc(StudioReviewComments.createdAt)).limit(30);
      for (const c of comments) out.push({ id: `post-comment-${c.id}`, at: c.createdAt.toISOString(), title: `Comment on ${titles.get(c.postId) ?? "your post"}`, body: c.body.slice(0, 200), href: `/review/${c.postId}`, tone: "info" });
    }
    if (v.roles.some((r) => REVIEWERS.includes(r))) {
      const sent = await dbClient.db
        .select({ id: StudioPostEvents.id, at: StudioPostEvents.at, postId: StudioPostEvents.postId, title: StudioPosts.title })
        .from(StudioPostEvents)
        .innerJoin(StudioPosts, eq(StudioPosts.id, StudioPostEvents.postId))
        .where(and(eq(StudioPostEvents.text, "Sent for review"), gte(StudioPostEvents.at, since), ne(StudioPosts.authorId, v.constituentId)))
        .orderBy(desc(StudioPostEvents.at))
        .limit(30);
      for (const e of sent) out.push({ id: `post-sent-${e.id}`, at: e.at.toISOString(), title: `To review: ${e.title}`, body: null, href: `/review/${e.postId}`, tone: "info" });
    }
    return out;
  });
}
