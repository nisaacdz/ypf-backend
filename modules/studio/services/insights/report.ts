/**
 * Insights: how posts did. Published counts and timing come from the publishing tables; reach,
 * engagements and the rest come only from numbers a person entered for that channel (services/insights/stats.ts).
 * A channel with no numbers is still counted as published, adds nothing to any total, and is flagged `hasStats: false`.
 * Totals, rates and "best times" use only the posts that have the numbers they need. Campaigns are Work's campaign links.
 */
import { and, desc, gte, inArray, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioPostChannels, StudioPostStats, StudioPosts } from "../../db/schema";
import { visiblePosts, type Reader } from "../publishing/access";
import { campaignNames } from "../work/campaigns";
import { METRICS, type Metric } from "./stats";

const DAY = 86_400_000;
export const BLOCKS = ["6–9", "9–12", "12–15", "15–18", "18–21", "21–24"];
const KINDS = ["design", "photo", "video"] as const;

export interface InsightRow {
  id: string;
  title: string;
  platform: string;
  publishedAt: string;
  kind: string;
  campaign: string | null;
  url: string | null;
  studio: true;
  reach: number;
  impressions: number;
  engagements: number;
  views: number;
  clicks: number;
  shares: number;
  /** Which numbers were really entered (the ones above are 0 when not). */
  entered: Record<Metric, boolean>;
  hasStats: boolean;
  statsDate: string | null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const sum = (rows: InsightRow[], k: Metric) => rows.reduce((n, r) => n + (r.entered[k] ? r[k] : 0), 0);
/** Only the rows that have both numbers, so a rate never divides one post's reach by another's engagements. */
const rated = (rows: InsightRow[]) => rows.filter((r) => r.entered.reach && r.entered.engagements && r.reach > 0);
const rateOf = (rows: InsightRow[]) => {
  const rs = rated(rows);
  const reach = rs.reduce((n, r) => n + r.reach, 0);
  return reach ? round1((rs.reduce((n, r) => n + r.engagements, 0) / reach) * 100) : 0;
};
const totals = (rows: InsightRow[]) => ({ posts: rows.length, reach: sum(rows, "reach"), engagements: sum(rows, "engagements"), clicks: sum(rows, "clicks"), shares: sum(rows, "shares"), impressions: sum(rows, "impressions"), views: sum(rows, "views"), rate: rateOf(rows), withNumbers: rows.filter((r) => r.hasStats).length });

async function publishedRows(r: Reader, from: Date): Promise<InsightRow[]> {
  const chans = await dbClient.db
    .select()
    .from(StudioPostChannels)
    .where(and(eq(StudioPostChannels.status, "published"), gte(StudioPostChannels.publishedAt, from)))
    .orderBy(desc(StudioPostChannels.publishedAt))
    .limit(5000);
  if (!chans.length) return [];
  const posts = await visiblePosts(r, await dbClient.db.select().from(StudioPosts).where(inArray(StudioPosts.id, [...new Set(chans.map((c) => c.postId))])));
  const postById = new Map(posts.map((p) => [p.id, p]));
  const mine = chans.filter((c) => postById.has(c.postId));
  if (!mine.length) return [];
  const [stats, campaigns] = await Promise.all([
    dbClient.db.select().from(StudioPostStats).where(inArray(StudioPostStats.postChannelId, mine.map((c) => c.id))).orderBy(desc(StudioPostStats.statDate)),
    campaignNames("post", posts.map((p) => p.id)),
  ]);
  const latest = new Map<string, (typeof stats)[number]>();
  for (const s of stats) if (!latest.has(s.postChannelId)) latest.set(s.postChannelId, s);
  return mine.map((c) => {
    const p = postById.get(c.postId)!;
    const s = latest.get(c.id);
    const entered = Object.fromEntries(METRICS.map((m) => [m, typeof s?.[m] === "number"])) as Record<Metric, boolean>;
    const num = (m: Metric) => s?.[m] ?? 0;
    return {
      id: p.id, title: p.title, platform: c.platform, publishedAt: c.publishedAt!.toISOString(), kind: p.subjectKind, campaign: campaigns.get(p.id) ?? null, url: c.url, studio: true as const,
      reach: num("reach"), impressions: num("impressions"), engagements: num("engagements"), views: num("views"), clicks: num("clicks"), shares: num("shares"),
      entered, hasStats: !!s, statsDate: s?.statDate ?? null,
    };
  });
}

export async function insights(r: Reader, days: number) {
  const now = Date.now();
  const since = now - days * DAY;
  const all = await publishedRows(r, new Date(since - days * DAY));
  const inRange = all.filter((x) => Date.parse(x.publishedAt) >= since);
  const prev = all.filter((x) => Date.parse(x.publishedAt) < since);

  const byPlatform = [...new Set(inRange.map((x) => x.platform))]
    .map((platform) => {
      const rs = inRange.filter((x) => x.platform === platform);
      return { platform, posts: rs.length, withNumbers: rs.filter((x) => x.hasStats).length, reach: sum(rs, "reach"), engagements: sum(rs, "engagements"), rate: rateOf(rs) };
    })
    .sort((a, b) => b.reach - a.reach);
  const byKind = KINDS.map((kind) => {
    const rs = inRange.filter((x) => x.kind === kind);
    const withReach = rs.filter((x) => x.entered.reach);
    return { kind, posts: rs.length, rate: rateOf(rs), reach: withReach.length ? Math.round(sum(withReach, "reach") / withReach.length) : 0 };
  });
  const byCampaign = [...new Set(inRange.map((x) => x.campaign).filter((c): c is string => !!c))]
    .map((campaign) => {
      const rs = inRange.filter((x) => x.campaign === campaign);
      return { campaign, posts: rs.length, withNumbers: rs.filter((x) => x.hasStats).length, reach: sum(rs, "reach"), engagements: sum(rs, "engagements"), rate: rateOf(rs) };
    })
    .sort((a, b) => b.reach - a.reach || b.posts - a.posts);

  const weeks = Math.max(1, Math.ceil(days / 7));
  const weekly = Array.from({ length: weeks }, (_, i) => {
    const end = now - (weeks - 1 - i) * 7 * DAY;
    const rs = inRange.filter((x) => Date.parse(x.publishedAt) > end - 7 * DAY && Date.parse(x.publishedAt) <= end);
    return { week: new Date(end - 6 * DAY).toISOString().slice(0, 10), reach: sum(rs, "reach"), engagements: sum(rs, "engagements") };
  });

  // Best times: engagement rate by weekday and time block (Ghana time = UTC), from the posts that have reach and engagements.
  const cells = Array.from({ length: 7 }, () => BLOCKS.map(() => [] as InsightRow[]));
  for (const x of rated(all)) {
    const d = new Date(x.publishedAt);
    const bi = Math.floor((d.getUTCHours() - 6) / 3);
    if (bi >= 0 && bi < BLOCKS.length) cells[d.getUTCDay()][bi].push(x);
  }
  const heat = cells.map((row) => row.map((rs) => rateOf(rs)));
  const heatPosts = cells.map((row) => row.map((rs) => rs.length));

  const top = [...inRange].filter((x) => x.entered.engagements).sort((a, b) => b.engagements - a.engagements).slice(0, 8);
  return {
    days,
    totals: totals(inRange),
    previous: totals(prev),
    byPlatform, byKind, byCampaign, weekly, heat, heatPosts, blocks: BLOCKS, top,
    rows: inRange.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)),
  };
}
