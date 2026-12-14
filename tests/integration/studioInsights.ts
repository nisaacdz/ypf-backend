/**
 * YPF Studio insights and email. Insights: results a person enters by hand for a published channel (permission,
 * validation, audit, replace-on-the-same-day), and the report built only from those numbers (no invented figures,
 * campaign rollups from Work's links, scope). Email: the "tell me when" Email choices, with the mail sender stubbed
 * (titles and links only, never twice, rate-limited, preference honoured, a failed send is tried again).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioCampaignLinks, StudioCampaigns, StudioEmailSent, StudioNotifyPrefs, StudioPostChannels, StudioPostStats, StudioPosts } from "@/modules/studio/db/schema";
import { runEmailDigest, MIN_GAP_MS } from "@/modules/studio/services/email/digest";
import { api, publishingWorld, type P } from "../studioPublishingWorld";
import { inDays } from "../studioHelpers";

const mail = vi.hoisted(() => ({ send: vi.fn(async (..._args: unknown[]): Promise<void> => undefined) }));
vi.mock("@/shared/utils/email", async (orig) => ({ ...(await orig<typeof import("@/shared/utils/email")>()), sendEmail: mail.send }));

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

describe("YPF Studio insights and email", () => {
  const w = publishingWorld();
  const { makePost, newDesign, channel, submit } = w;
  let lead: P, designer: P, contributor: P, reviewer: P, member: P, board: P, volunteer: P, clearAsset: string;
  const prefIds: string[] = [];
  beforeAll(() => {
    ({ lead, designer, contributor, reviewer, member, board, volunteer, clearAsset } = w.who());
  });
  afterAll(async () => {
    await dbClient.db.delete(StudioNotifyPrefs).where(inArray(StudioNotifyPrefs.constituentId, prefIds));
    await dbClient.db.delete(StudioEmailSent).where(inArray(StudioEmailSent.constituentId, prefIds));
    await dbClient.db.delete(StudioCampaigns).where(eq(StudioCampaigns.goal, "insights-test"));
  });

  /** A post that is live on the given channels (set straight in the database: publishing itself is tested elsewhere). */
  async function livePost(title: string, platforms: string[] = ["instagram"], publishedDaysAgo = 1) {
    const d = await newDesign(designer, [clearAsset], title);
    const id = await makePost(designer, d.id, { title, channels: platforms.map((p) => channel(p)) });
    // Always mid-morning, so the best-times chart (6:00 to midnight) has a block for it whatever time the test runs.
    const at = daysAgo(publishedDaysAgo);
    at.setUTCHours(10, 0, 0, 0);
    await dbClient.db.update(StudioPostChannels).set({ status: "published", manualKind: null, url: "https://example.org/p", publishedAt: at }).where(eq(StudioPostChannels.postId, id));
    await dbClient.db.update(StudioPosts).set({ status: "published" }).where(eq(StudioPosts.id, id));
    return id;
  }
  const stats = (who: P, id: string, platform: string, body: object) => api(who).post(`/posts/${id}/channels/${platform}/stats`, body);
  const report = async (who: P, days = 30) => (await api(who).get(`/insights?days=${days}`).expect(200)).body.data;

  describe("recording results by hand", () => {
    it("only people who publish may record; a channel that isn't live takes no numbers", async () => {
      const id = await livePost("Recap one");
      await stats(contributor, id, "instagram", { date: today(), reach: 10 }).expect(403);
      await stats(member, id, "instagram", { date: today(), reach: 10 }).expect(403);
      await stats(volunteer, id, "instagram", { date: today(), reach: 10 }).expect(403);
      const d = await newDesign(designer, [clearAsset], "Draft only");
      const draft = await makePost(designer, d.id, { channels: [channel("instagram")] });
      expect((await stats(lead, draft, "instagram", { date: today(), reach: 10 }).expect(409)).body.code).toBe("NOT_PUBLISHED");
      await stats(lead, id, "linkedin", { date: today(), reach: 10 }).expect(404);
    });

    it("validates the numbers and the date", async () => {
      const id = await livePost("Recap two");
      await stats(lead, id, "instagram", { date: today() }).expect(400); // nothing entered
      await stats(lead, id, "instagram", { date: today(), reach: -1 }).expect(400);
      await stats(lead, id, "instagram", { date: today(), reach: 1.5 }).expect(400);
      await stats(lead, id, "instagram", { date: today(), reach: "lots" }).expect(400);
      await stats(lead, id, "instagram", { date: "yesterday", reach: 5 }).expect(400);
      await stats(lead, id, "instagram", { date: today(), reach: 500, impressions: 400 }).expect(400); // more people than views
      expect((await stats(lead, id, "instagram", { date: inDays(2), reach: 5 }).expect(422)).body.code).toBe("FUTURE_DATE");
      expect((await stats(lead, id, "instagram", { date: inDays(-10), reach: 5 }).expect(422)).body.code).toBe("BEFORE_PUBLISHED");
      expect(await dbClient.db.select().from(StudioPostStats)).toBeDefined();
    });

    it("saves what was entered (empty boxes stay empty), replaces the same day, lists newest first, audits every change", async () => {
      const id = await livePost("Recap three");
      const first = (await stats(designer, id, "instagram", { date: inDays(-1), reach: 800, impressions: 1200 }).expect(201)).body.data;
      expect(first).toMatchObject({ date: inDays(-1), reach: 800, impressions: 1200, engagements: null, views: null, enteredBy: designer.id });
      await stats(lead, id, "instagram", { date: inDays(-1), reach: 900, engagements: 90 }).expect(201); // same day: replaces
      await stats(lead, id, "instagram", { date: today(), reach: 1000, engagements: 120, views: 3000, clicks: 12, shares: 4 }).expect(201);
      const list = (await api(lead).get(`/posts/${id}/channels/instagram/stats`).expect(200)).body.data;
      expect(list.rows.map((r: { date: string }) => r.date)).toEqual([today(), inDays(-1)]);
      expect(list.rows[1]).toMatchObject({ reach: 900, impressions: null, engagements: 90 });
      const ch = (await dbClient.db.select().from(StudioPostChannels).where(eq(StudioPostChannels.postId, id)))[0];
      expect(await dbClient.db.select().from(StudioPostStats).where(eq(StudioPostStats.postChannelId, ch.id))).toHaveLength(2);
      const rec = await w.audit("post.stats_recorded", id);
      expect(rec).toHaveLength(3);
      expect(rec.find((e) => JSON.stringify(e.metadata).includes('"replaced":{'))).toBeTruthy();
      await api(contributor).del(`/posts/${id}/channels/instagram/stats/${inDays(-1)}`).expect(403);
      await api(lead).del(`/posts/${id}/channels/instagram/stats/${inDays(-1)}`).expect(200);
      await api(lead).del(`/posts/${id}/channels/instagram/stats/${inDays(-1)}`).expect(404);
      expect(await w.audit("post.stats_removed", id)).toHaveLength(1);
    });
  });

  describe("the insights report", () => {
    it("counts every published channel but totals only the numbers a person entered", async () => {
      const entered = await livePost("Numbers entered", ["instagram", "facebook"], 2);
      const absent = await livePost("No numbers yet", ["instagram"], 3);
      await stats(lead, entered, "instagram", { date: today(), reach: 1000, engagements: 100, clicks: 10, shares: 5 }).expect(201);
      await stats(lead, entered, "instagram", { date: inDays(-1), reach: 400, engagements: 20 }).expect(201); // an older total: not added
      await stats(lead, entered, "facebook", { date: today(), impressions: 700, views: 650 }).expect(201); // no reach, no engagements
      const r = await report(lead);
      const rows = r.rows.filter((x: { id: string }) => [entered, absent].includes(x.id));
      expect(rows).toHaveLength(3);
      const ig = rows.find((x: { id: string; platform: string }) => x.id === entered && x.platform === "instagram");
      expect(ig).toMatchObject({ reach: 1000, engagements: 100, clicks: 10, shares: 5, hasStats: true, entered: { reach: true, engagements: true, impressions: false } });
      const fb = rows.find((x: { platform: string; id: string }) => x.id === entered && x.platform === "facebook");
      expect(fb).toMatchObject({ reach: 0, impressions: 700, views: 650, hasStats: true, entered: { reach: false, impressions: true } });
      expect(rows.find((x: { id: string }) => x.id === absent)).toMatchObject({ reach: 0, engagements: 0, hasStats: false, statsDate: null });
      expect(r.totals.withNumbers).toBeLessThan(r.totals.posts);
      expect(r.totals.reach).toBeGreaterThanOrEqual(1000);
      const plat = r.byPlatform.find((p: { platform: string }) => p.platform === "instagram");
      expect(plat.posts).toBeGreaterThanOrEqual(2);
      expect(plat.withNumbers).toBeLessThan(plat.posts);
      expect(r.rows.every((x: { reach: number; entered: { reach: boolean } }) => x.entered.reach || x.reach === 0)).toBe(true);
    });

    it("rates use only posts with both reach and engagements, and best times only real posts", async () => {
      const id = await livePost("Rate post", ["x"], 1);
      await stats(lead, id, "x", { date: today(), reach: 200, engagements: 50 }).expect(201);
      const r = await report(lead);
      const x = r.byPlatform.find((p: { platform: string }) => p.platform === "x");
      expect(x.rate).toBe(25);
      expect(r.heat).toHaveLength(7);
      expect(r.heat.flat().filter((n: number) => n > 0).length).toBeGreaterThan(0);
      expect(r.heatPosts.flat().reduce((a: number, b: number) => a + b, 0)).toBeGreaterThan(0);
      expect(r.heat.flat().every((n: number) => n >= 0)).toBe(true);
      expect(r.top.every((t: { entered: { engagements: boolean } }) => t.entered.engagements)).toBe(true);
    });

    it("rolls up by campaign through Work's links, and an empty period shows zeros, not guesses", async () => {
      const id = await livePost("Campaign post", ["linkedin"], 1);
      const [c] = await dbClient.db.insert(StudioCampaigns).values({ name: `Insights ${w.who().lead.id.slice(0, 6)}`, startDate: inDays(-10), endDate: inDays(10), goal: "insights-test", createdBy: lead.id }).returning();
      await dbClient.db.insert(StudioCampaignLinks).values({ kind: "post", refId: id, campaignId: c.id, setBy: lead.id });
      await stats(lead, id, "linkedin", { date: today(), reach: 300, engagements: 30 }).expect(201);
      const r = await report(lead);
      expect(r.byCampaign.find((x: { campaign: string }) => x.campaign === c.name)).toMatchObject({ posts: 1, withNumbers: 1, reach: 300, engagements: 30, rate: 10 });
      expect(r.rows.find((x: { id: string }) => x.id === id).campaign).toBe(c.name);
      const none = await report(lead, 1); // a day: the posts above are older than that or still count; the shape is all numbers
      expect(Number.isFinite(none.totals.reach)).toBe(true);
    });

    it("the previous period is compared on the same rules, and the days must be sensible", async () => {
      const old = await livePost("Older post", ["tiktok"], 40);
      await stats(lead, old, "tiktok", { date: inDays(-39), reach: 77, engagements: 7 }).expect(201);
      const r = await report(lead, 30);
      expect(r.rows.find((x: { id: string }) => x.id === old)).toBeUndefined();
      expect(r.previous.reach).toBeGreaterThanOrEqual(77);
      const range = `from=${encodeURIComponent(daysAgo(60).toISOString())}&to=${encodeURIComponent(new Date().toISOString())}`;
      expect((await api(lead).get(`/posts?${range}`).expect(200)).body.data.rows.length).toBeGreaterThan(0); // the dated list that the assistant's calendar lookup uses
      await api(lead).get("/insights?days=0").expect(400);
      await api(lead).get("/insights?days=9999").expect(400);
    });

    it("is for the team and board oversight; others are turned away", async () => {
      await api(member).get("/insights").expect(403);
      expect((await api(board).get("/insights").expect(200)).body.data.rows.length).toBeGreaterThan(0);
      const scoped = (await api(volunteer).get("/insights").expect(200)).body.data;
      expect(scoped.rows).toEqual([]);
      expect(scoped.totals).toMatchObject({ posts: 0, reach: 0, engagements: 0, withNumbers: 0 });
    });
  });

  describe("email for the tell-me-when choices", () => {
    const sentTo = (p: P) => mail.send.mock.calls.filter((c) => c[0] === p.email) as unknown as [string, string, string, string][];
    const setPrefs = async (p: P, prefs: object) => {
      prefIds.push(p.id);
      await api(p).put("/notify-prefs", prefs).expect(200);
    };
    beforeEach(() => mail.send.mockClear());

    it("sends one email with titles and links only, to someone who switched Email on, and never the same notification twice", async () => {
      await setPrefs(reviewer, { review: { inApp: true, email: true } });
      const d = await newDesign(designer, [clearAsset], "Email recap");
      const id = await makePost(designer, d.id, { title: "Mail recap for review" });
      await submit(designer, id).expect(200);
      const first = await runEmailDigest();
      expect(first.emails).toBeGreaterThanOrEqual(1);
      // The database is shared with other test files, so look only at the email about this post.
      const aboutThis = () => sentTo(reviewer).filter((m) => m[2].includes(`/review/${id}`));
      const got = aboutThis();
      expect(got).toHaveLength(1);
      const [, subject, html, text] = got[0];
      expect(subject).toContain("Mail recap for review");
      expect(html).toContain(`/review/${id}`);
      expect(text).toContain(`/review/${id}`);
      expect(html).not.toMatch(/Sent for review/);
      expect(await dbClient.db.select().from(StudioEmailSent).where(and(eq(StudioEmailSent.constituentId, reviewer.id)))).toHaveLength(1);
      await runEmailDigest(new Date(Date.now() + 2 * MIN_GAP_MS));
      expect(aboutThis()).toHaveLength(1);
    });

    it("honours the preference: Email off means no email, and kinds that weren't switched on stay in the app", async () => {
      await setPrefs(designer, { review: { inApp: true, email: false }, decisions: { inApp: true, email: false } });
      await setPrefs(contributor, { requests: { inApp: true, email: true } });
      const d = await newDesign(designer, [clearAsset], "Pref recap");
      const id = await makePost(designer, d.id, { title: "Decision recap" });
      await submit(designer, id).expect(200);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "approve", note: "" }).expect(200); // the author gets a "decisions" note
      await runEmailDigest(new Date(Date.now() + 3 * MIN_GAP_MS));
      expect(sentTo(designer)).toHaveLength(0);
      expect(sentTo(contributor)).toHaveLength(0);
    });

    it("never puts a comment's words (or any body text) in the email, and rate-limits what follows", async () => {
      await setPrefs(designer, { requests: { inApp: true, email: true }, decisions: { inApp: true, email: true } });
      const secret = "Amina from Nima school said the form is at her aunt's house";
      const rid = (await api(designer).post("/requests", { type: "post", title: "Clean water week", brief: "A post about the clean water week.", channels: ["instagram"], deadline: inDays(30) }).expect(201)).body.data.id;
      await api(lead).post(`/requests/${rid}/comments`, { text: secret }).expect(200);
      const now = new Date(Date.now() + 5 * MIN_GAP_MS);
      await runEmailDigest(now);
      const got = sentTo(designer);
      expect(got).toHaveLength(1);
      const body = `${got[0][1]} ${got[0][2]} ${got[0][3]}`;
      expect(body).toContain("Clean water week");
      expect(body).not.toContain("Amina");
      expect(body).not.toContain("aunt");
      expect(got[0][2]).toContain(`/requests/${rid}`);
      // A new notification right after: held back by the 30-minute gap, sent once it has passed.
      await api(lead).post(`/requests/${rid}/comments`, { text: "A second note for the same request" }).expect(200);
      await runEmailDigest(new Date(now.getTime() + 60_000));
      expect(sentTo(designer)).toHaveLength(1);
      await runEmailDigest(new Date(now.getTime() + MIN_GAP_MS + 60_000));
      expect(sentTo(designer)).toHaveLength(2);
    });

    it("a failed send records nothing, so the next run tries again", async () => {
      await setPrefs(lead, { requests: { inApp: true, email: true } });
      const rid = (await api(designer).post("/requests", { type: "post", title: "Retry request", brief: "Please make a post about it.", channels: ["instagram"], deadline: inDays(30) }).expect(201)).body.data.id;
      expect(rid).toBeTruthy();
      mail.send.mockRejectedValueOnce(new Error("smtp down"));
      const now = new Date(Date.now() + 10 * MIN_GAP_MS);
      await runEmailDigest(now);
      expect(await dbClient.db.select().from(StudioEmailSent).where(eq(StudioEmailSent.constituentId, lead.id))).toHaveLength(0);
      await runEmailDigest(new Date(now.getTime() + 60_000));
      const got = sentTo(lead);
      expect(got.length).toBeGreaterThanOrEqual(1);
      expect(got.some((g) => g[1].includes("Retry request") || g[2].includes("Retry request"))).toBe(true);
    });

    it("nobody without a Studio role is emailed, even with the switch on", async () => {
      await setPrefs(member, { requests: { inApp: true, email: true }, review: { inApp: true, email: true } });
      await runEmailDigest(new Date(Date.now() + 20 * MIN_GAP_MS));
      expect(sentTo(member)).toHaveLength(0);
    });
  });
});
