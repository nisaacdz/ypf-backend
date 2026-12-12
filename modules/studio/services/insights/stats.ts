/**
 * Numbers a person types in for a published channel ("record results"): reach, impressions, engagements,
 * views (and link clicks and shares) as the platform showed them on a day. They are running totals, so
 * the newest entry per channel is the one Insights counts; entering the same day again replaces it.
 * Nothing is fetched or estimated, and an empty box stays empty (it is not stored as zero).
 */
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { StudioPostChannels, StudioPostStats, StudioPosts, type PlatformName } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { auditPost, mustSee, type Caller, type Reader } from "../publishing/access";
import { namesOf } from "../work/people";

const count = z.number().int("Use a whole number").min(0, "Numbers can't be negative").max(2_000_000_000, "That number is too big").nullable().optional();
export const METRICS = ["reach", "impressions", "engagements", "views", "clicks", "shares"] as const;
export type Metric = (typeof METRICS)[number];

export const StatsBody = z
  .object({ date: z.iso.date("Choose the date the platform showed these numbers"), reach: count, impressions: count, engagements: count, views: count, clicks: count, shares: count })
  .refine((b) => METRICS.some((m) => typeof b[m] === "number"), { message: "Enter at least one number" })
  .refine((b) => typeof b.reach !== "number" || typeof b.impressions !== "number" || b.reach <= b.impressions, { message: "Reach can't be more than impressions", path: ["reach"] });
export type StatsInput = z.infer<typeof StatsBody>;

export interface StatEntry {
  date: string;
  reach: number | null;
  impressions: number | null;
  engagements: number | null;
  views: number | null;
  clicks: number | null;
  shares: number | null;
  enteredBy: string | null;
  updatedAt: string;
}

const entry = (r: typeof StudioPostStats.$inferSelect): StatEntry => ({
  date: r.statDate,
  reach: r.reach,
  impressions: r.impressions,
  engagements: r.engagements,
  views: r.views,
  clicks: r.clicks,
  shares: r.shares,
  enteredBy: r.enteredBy,
  updatedAt: r.updatedAt.toISOString(),
});

const today = () => new Date().toISOString().slice(0, 10);

async function channelOf(r: Reader, postId: string, platform: PlatformName) {
  const [post] = await dbClient.db.select().from(StudioPosts).where(eq(StudioPosts.id, postId));
  await mustSee(r, post);
  const [ch] = await dbClient.db.select().from(StudioPostChannels).where(and(eq(StudioPostChannels.postId, postId), eq(StudioPostChannels.platform, platform)));
  if (!ch) throw new ApiError("That channel isn't on this post", 404);
  return ch;
}

export async function listStats(r: Reader, postId: string, platform: PlatformName): Promise<{ rows: StatEntry[]; names: Record<string, string> }> {
  const ch = await channelOf(r, postId, platform);
  const rows = await dbClient.db.select().from(StudioPostStats).where(eq(StudioPostStats.postChannelId, ch.id)).orderBy(desc(StudioPostStats.statDate));
  return { rows: rows.map(entry), names: await namesOf(rows.map((x) => x.enteredBy)) };
}

export async function recordStats(c: Caller, r: Reader, postId: string, platform: PlatformName, input: StatsInput): Promise<StatEntry> {
  c.need(P.PUBLISH);
  const ch = await channelOf(r, postId, platform);
  if (ch.status !== "published" || !ch.publishedAt) throw new ApiError("Results can only be recorded for a channel that is live.", 409, "NOT_PUBLISHED");
  if (input.date > today()) throw new ApiError("That date is in the future.", 422, "FUTURE_DATE");
  if (input.date < ch.publishedAt.toISOString().slice(0, 10)) throw new ApiError("That date is before the post went out.", 422, "BEFORE_PUBLISHED");
  const numbers = Object.fromEntries(METRICS.map((m) => [m, typeof input[m] === "number" ? input[m] : null])) as Record<Metric, number | null>;
  return dbClient.db.transaction(async (tx) => {
    const [before] = await tx.select().from(StudioPostStats).where(and(eq(StudioPostStats.postChannelId, ch.id), eq(StudioPostStats.statDate, input.date))).for("update");
    let row: typeof StudioPostStats.$inferSelect;
    if (before) [row] = await tx.update(StudioPostStats).set({ ...numbers, enteredBy: c.userId, updatedAt: new Date() }).where(eq(StudioPostStats.id, before.id)).returning();
    else [row] = await tx.insert(StudioPostStats).values({ postChannelId: ch.id, statDate: input.date, ...numbers, enteredBy: c.userId }).returning();
    await auditPost(tx, c, "post.stats_recorded", postId, { platform, date: input.date, numbers, replaced: before ? Object.fromEntries(METRICS.map((m) => [m, before[m]])) : null });
    return entry(row);
  });
}

export async function deleteStats(c: Caller, r: Reader, postId: string, platform: PlatformName, date: string): Promise<void> {
  c.need(P.PUBLISH);
  const ch = await channelOf(r, postId, platform);
  await dbClient.db.transaction(async (tx) => {
    const [gone] = await tx.delete(StudioPostStats).where(and(eq(StudioPostStats.postChannelId, ch.id), eq(StudioPostStats.statDate, date))).returning();
    if (!gone) throw new ApiError("There are no numbers for that date", 404);
    await auditPost(tx, c, "post.stats_removed", postId, { platform, date });
  });
}
