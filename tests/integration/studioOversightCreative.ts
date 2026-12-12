/**
 * The UMS super admin (legacy role ADMIN.SUPER_ADMIN -> core.oversight_admin) in Studio's creative, publishing,
 * AI and insights areas: reads everything the comms lead reads (drafts and other people's work included),
 * never sees a partner's private link or anyone's assistant chats, and every write is refused with 403.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import { eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioAiChats, StudioAiUsage, StudioRenderJobs, StudioTranscripts, StudioVideoProjects } from "@/modules/studio/db/schema";
import { monthOf } from "@/modules/studio/services/ai/budget";
import { type P, api, ensureAccounts, publishingWorld, made, person } from "../studioPublishingWorld";
import { png, woff2 } from "../studioHelpers";

const kit = { colors: [{ name: "YPF purple", hex: "#4c1f78" }, { name: "Orange", hex: "#ff7f0b" }, { name: "White", hex: "#ffffff" }], fonts: [{ role: "Headings", family: "Playfair Display" }, { role: "Text", family: "Inter" }], tone: "Warm, hopeful and specific. Say young people.", banned: ["kids"] };
const clip = (assetId: string) => ({ id: "cl1", assetId, in: 0, out: 12, speed: 1, volume: 1 });
const videoDoc = (assetId: string) => ({
  clips: [clip(assetId)], subtitles: [], subtitleLanguage: "en", burnSubtitles: true, intro: true, outro: true, lowerThird: null, music: null, reframe: { "9:16": true, "1:1": false }, aspect: "9:16",
  overlays: [], audio: [], subtitleStyle: { preset: "bold", size: 4.6, color: "#ffffff", bg: null, position: "middle", uppercase: true }, canvasBg: "#000000", markers: [],
});

describe("YPF Studio oversight: creative, publishing, AI and insights are read-only for the UMS super admin", () => {
  const w = publishingWorld();
  let lead: P, designer: P, reviewer: P, board: P, root: P;
  let designId: string, videoId: string, templateId: string, videoTemplateId: string, proposalId: string, fontId: string, mediaId: string, postId: string, accountId: string, commentId: string, renderId: string, chatId: string;
  const uuid = () => randomUUID();
  const seen = (rows: { id: string }[], id: string) => rows.some((r) => r.id === id);

  beforeAll(async () => {
    ({ lead, designer, reviewer, board } = w.who());
    root = await person("root", { legacy: ["ADMIN.SUPER_ADMIN"] });
    await ensureAccounts(lead);
    accountId = ((await api(root).get("/accounts").expect(200)).body.data.rows as { id: string; platform: string }[]).find((a) => a.platform === "instagram")!.id;

    // Work that only its owner and the team would normally see: drafts, proposals, a pending partner link.
    const d = (await api(designer).post("/designs", { templateId: "blank", title: "Draft only the designer made", variants: [{ format: "ig_post", scene: [{ id: "t", type: "text", slot: "title", x: 5, y: 5, w: 80, h: 10, text: "Hi", font: "display", size: 6, color: "#ffffff" }] }] }).expect(201)).body.data;
    designId = d.id;
    commentId = (await api(lead).post(`/designs/${designId}/comments`, { text: "Move the title up", x: 10, y: 10, format: "ig_post", page: 0 }).expect(201)).body.data.at(-1).id;
    proposalId = (await api(designer).post("/brand-proposals", { kit: { ...kit, tone: "Plain and warm. Say young people." }, reason: "A plainer tone of voice" }).expect(201)).body.data.id;
    templateId = (await api(designer).post("/templates/from-design", { designId, name: "Designer draft", category: "Events", description: "", lockBrand: false }).expect(201)).body.data.id;
    fontId = (await api(designer).form("/fonts", await woff2(), "a.woff2", { name: `Oversight Sans ${randomUUID().slice(0, 6)}` }).expect(201)).body.data.id;
    mediaId = (await api(designer).form("/creative-media", await png(), "a.png").expect(201)).body.data.id;
    // A design that embeds that picture, so it can be opened through the file route.
    await api(designer).patch(`/designs/${designId}`, { variants: [{ format: "ig_post", scene: [{ id: "i", type: "image", x: 0, y: 0, w: 50, h: 50, src: `studio-media:${mediaId}` }] }] }).expect(200);
    videoId = (await api(designer).post("/videos", { title: "Designer's video", doc: videoDoc(uuid()) }).expect(201)).body.data.id;
    videoTemplateId = (await api(designer).post("/video-templates", { videoId, name: "Designer look", description: "Bold title" }).expect(201)).body.data.id;
    const [project] = await dbClient.db.select().from(StudioVideoProjects).where(eq(StudioVideoProjects.id, videoId));
    await dbClient.db.insert(StudioTranscripts).values({ videoId, language: "en", engine: "test", model: "tiny", durationS: "12", text: "Hello everyone", segments: [{ start: 0, end: 2, text: "Hello everyone" }], words: [{ start: 0, end: 1, text: "Hello" }], timelineHash: "h", createdBy: designer.id } as never);
    renderId = (await dbClient.db.insert(StudioRenderJobs).values({ videoId, aspect: "16:9", status: "done", title: project.title, doc: project.doc as Record<string, unknown>, contentHash: project.contentHash, requestedBy: designer.id }).returning())[0].id;

    const post = await w.newDesign(designer, [w.who().clearAsset]);
    postId = await w.makePost(designer, post.id);
    await api(lead).post(`/posts/${postId}/partner-approvals`, { partner: "Partner Org", email: "partner@example.org" }).expect(201);
    await dbClient.db.insert(StudioAiUsage).values({ userId: designer.id, featureKey: "studio.captions", costGhs: "0.40", subject: "A caption", month: monthOf() });
    chatId = (await dbClient.db.insert(StudioAiChats).values({ ownerId: designer.id, title: "Private planning" }).returning())[0].id;
  });

  afterAll(async () => {
    await dbClient.db.delete(StudioAiChats).where(eq(StudioAiChats.id, chatId));
    await dbClient.db.delete(StudioAiUsage).where(inArray(StudioAiUsage.userId, made));
    await dbClient.db.delete(StudioRenderJobs).where(eq(StudioRenderJobs.id, renderId));
    await dbClient.db.delete(StudioTranscripts).where(eq(StudioTranscripts.videoId, videoId));
  });

  // ─── Creative: reads ──────────────────────────────────────────────────────

  describe("creative reads", () => {
    it("sees the brand kit, everyone's brand proposals, fonts and their files, and embedded media", async () => {
      expect((await api(root).get("/brand-kit").expect(200)).body.data).toEqual((await api(lead).get("/brand-kit").expect(200)).body.data);
      expect(seen((await api(root).get("/brand-proposals").expect(200)).body.data, proposalId)).toBe(true);
      expect(seen((await api(root).get("/fonts").expect(200)).body.data, fontId)).toBe(true);
      expect((await api(root).get(`/fonts/${fontId}/file`).expect(200)).headers["content-type"]).toContain("font");
      expect((await api(root).get(`/creative-media/${mediaId}`).expect(200)).headers["content-type"]).toContain("image");
    });

    it("sees draft templates, other people's designs (with their comments) and the same shape the comms lead sees", async () => {
      expect(seen((await api(root).get("/templates").expect(200)).body.data, templateId)).toBe(true);
      const designs = (await api(root).get("/designs").expect(200)).body.data as { id: string }[];
      expect(seen(designs, designId)).toBe(true);
      const mine = (await api(root).get(`/designs/${designId}`).expect(200)).body.data;
      expect(mine.ownerId).toBe(designer.id);
      expect(mine.comments.map((c: { id: string }) => c.id)).toContain(commentId);
      expect(Object.keys(mine).sort()).toEqual(Object.keys((await api(lead).get(`/designs/${designId}`).expect(200)).body.data).sort());
      expect(seen((await api(root).get(`/creative-links/${uuid()}`).expect(200)).body.data, designId)).toBe(false);
      expect(Object.keys((await api(root).get(`/creative-names?ids=${designer.id}`).expect(200)).body.data)).toContain(designer.id);
    });

    it("sees videos, video templates, renders, transcripts and the tool status", async () => {
      expect(seen((await api(root).get("/videos").expect(200)).body.data, videoId)).toBe(true);
      expect((await api(root).get(`/videos/${videoId}`).expect(200)).body.data.ownerId).toBe(designer.id);
      expect(seen((await api(root).get("/video-templates").expect(200)).body.data, videoTemplateId)).toBe(true);
      expect(seen((await api(root).get(`/videos/${videoId}/renders`).expect(200)).body.data, renderId)).toBe(true);
      expect(seen((await api(root).get("/video-renders").expect(200)).body.data, renderId)).toBe(true);
      expect((await api(root).get(`/video-renders/${renderId}`).expect(200)).body.data.videoId).toBe(videoId);
      expect((await api(root).get(`/videos/${videoId}/transcript`).expect(200)).body.data.text).toBe("Hello everyone");
      expect((await api(root).get("/video-tools/status").expect(200)).body.data).toHaveProperty("ffmpeg");
    });
  });

  // ─── Creative: writes are refused ─────────────────────────────────────────

  describe("creative writes", () => {
    it("refuses every creative write with 403 and changes nothing", async () => {
      const edit = { title: "Taken over" };
      await api(root).put("/brand-kit", { kit, reason: "no" }).expect(403);
      await api(root).post("/brand-proposals", { kit, reason: "A try from oversight" }).expect(403);
      await api(root).post(`/brand-proposals/${proposalId}/decide`, { approve: true }).expect(403);
      await api(root).post(`/brand-proposals/${proposalId}/withdraw`).expect(404);
      await api(root).form("/fonts", await woff2(), "a.woff2", { name: "Nope" }).expect(403);
      await api(root).del(`/fonts/${fontId}`).expect(403);
      await api(root).form("/creative-media", await png(), "a.png").expect(403);
      await api(root).post("/templates/from-design", { designId, name: "Nope", category: "", description: "", lockBrand: false }).expect(403);
      await api(root).post("/templates/from-image", {}).expect(403);
      await api(root).post(`/templates/${templateId}/publish`).expect(403);
      await api(root).post(`/templates/${templateId}/retire`).expect(403);
      await api(root).del(`/templates/${templateId}`).expect(403);
      await api(root).post("/designs", { templateId: "blank", variants: [{ format: "ig_post", scene: [] }] }).expect(403);
      await api(root).patch(`/designs/${designId}`, edit).expect(403);
      await api(root).post(`/designs/${designId}/duplicate`).expect(403);
      await api(root).del(`/designs/${designId}`).expect(403);
      await api(root).post(`/designs/${designId}/comments`, { text: "A comment", x: 1, y: 1, format: "ig_post", page: 0 }).expect(403);
      await api(root).post(`/designs/${designId}/comments/${commentId}/resolve`, { resolved: true }).expect(403);
      await api(root).post(`/designs/${designId}/brand-check`).expect(403);
      await api(root).post(`/designs/${designId}/captions`, {}).expect(403);
      await api(root).post("/videos", { title: "x", doc: videoDoc(uuid()) }).expect(403);
      await api(root).patch(`/videos/${videoId}`, edit).expect(403);
      await api(root).post(`/videos/${videoId}/duplicate`).expect(403);
      await api(root).del(`/videos/${videoId}`).expect(403);
      await api(root).post("/video-templates", { videoId, name: "Oversight look", description: "" }).expect(403);
      await api(root).del(`/video-templates/${videoTemplateId}`).expect(403);
      for (const path of ["transcribe", "silence", "highlights"]) await api(root).post(`/videos/${videoId}/${path}`, { language: "en", seconds: 5 }).expect(403);
      await api(root).post(`/videos/${videoId}/render`, { aspects: ["16:9"] }).expect(403);
      await api(root).post(`/video-renders/${renderId}/cancel`).expect(403);

      expect((await api(designer).get(`/designs/${designId}`).expect(200)).body.data.title).toBe("Draft only the designer made");
      expect((await api(designer).get(`/videos/${videoId}`).expect(200)).body.data.title).toBe("Designer's video");
      expect((await api(designer).get("/brand-proposals").expect(200)).body.data.find((p: { id: string }) => p.id === proposalId).status).toBe("PENDING");
    });
  });

  // ─── Publishing ───────────────────────────────────────────────────────────

  describe("publishing", () => {
    it("lists every post (drafts too), the calendar, one post with reviews and comments, and the accounts without tokens", async () => {
      const list = (await api(root).get("/posts").expect(200)).body.data;
      expect(seen(list.rows, postId)).toBe(true);
      expect(seen((await api(root).get(`/posts?from=${new Date(Date.now() - 86_400_000).toISOString()}&to=${new Date(Date.now() + 86_400_000).toISOString()}`).expect(200)).body.data.rows, postId)).toBe(true);
      const mine = (await api(root).get(`/posts/${postId}`).expect(200)).body.data;
      const theirs = (await api(lead).get(`/posts/${postId}`).expect(200)).body.data;
      expect(Object.keys(mine.post).sort()).toEqual(Object.keys(theirs.post).sort());
      expect(mine.post).toMatchObject({ id: postId, authorId: designer.id, status: "draft" });
      expect(mine.post.reviews).toEqual(theirs.post.reviews);
      expect(mine.post.comments).toEqual(theirs.post.comments);
      const accounts = (await api(root).get("/accounts").expect(200)).body.data.rows;
      expect(accounts.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify(accounts)).not.toMatch(/token|secret/i);
    });

    it("sees that a partner was asked, but never the private approval link", async () => {
      const lookAt = async (who: P) => (await api(who).get(`/posts/${postId}`).expect(200)).body.data.post.partnerApprovals[0];
      const asLead = await lookAt(lead);
      expect(asLead.token.startsWith("pa")).toBe(true);
      const asRoot = await lookAt(root);
      expect(asRoot).toMatchObject({ partner: "Partner Org", status: "pending" });
      expect(asRoot.token).not.toBe(asLead.token);
      expect(JSON.stringify((await api(root).get("/posts").expect(200)).body.data)).not.toContain(asLead.token);
    });

    it("sees review results, post stats and insights, as the board still sees only what went out", async () => {
      const second = await w.newDesign(designer, [w.who().clearAsset], "Reviewed");
      const reviewed = await w.approved(designer, second.id);
      const rows = (await api(root).get(`/posts/${reviewed}`).expect(200)).body.data.post;
      expect(rows.status).toBe("approved");
      expect(rows.reviews).toHaveLength(1);
      expect((await api(root).get(`/posts/${postId}/channels/instagram/stats`).expect(200)).body.data.rows).toEqual([]);
      expect((await api(root).get("/insights?days=30").expect(200)).body.data).toBeTruthy();
      expect((await api(board).get("/posts").expect(200)).body.data.rows.some((p: { id: string }) => p.id === postId)).toBe(false);
      await api(board).get(`/posts/${postId}`).expect(404);
    });

    it("refuses every publishing write with 403", async () => {
      const channels = [w.channel()];
      await api(root).post("/posts", { title: "x", subject: { kind: "design", id: designId }, channels }).expect(403);
      await api(root).patch(`/posts/${postId}`, { title: "Changed" }).expect(403);
      await api(root).del(`/posts/${postId}`).expect(403);
      await api(root).post(`/posts/${postId}/submit`, { proposedAt: null }).expect(403);
      await api(root).post(`/posts/${postId}/review`, { decision: "approve", note: "" }).expect(403);
      await api(root).post(`/posts/${postId}/comments`, { text: "A comment", anchor: null }).expect(403);
      await api(root).post(`/posts/${postId}/comments/${uuid()}/resolve`, { resolved: true }).expect(403);
      await api(root).post(`/posts/${postId}/partner-approvals`, { partner: "Someone", email: "a@example.org" }).expect(403);
      await api(root).post(`/posts/${postId}/schedule`, { when: new Date(Date.now() + 3_600_000).toISOString() }).expect(403);
      await api(root).post(`/posts/${postId}/publish`).expect(403);
      await api(root).post(`/posts/${postId}/channels/instagram/posted`, { url: "https://www.instagram.com/p/abc" }).expect(403);
      await api(root).post(`/posts/${postId}/channels/instagram/removed`).expect(403);
      await api(root).post("/takedowns", { ids: [postId], reason: "Because oversight said so" }).expect(403);
      await api(root).post(`/posts/${postId}/channels/instagram/stats`, { date: "2026-01-01", reach: 1 }).expect(403);
      await api(root).del(`/posts/${postId}/channels/instagram/stats/2026-01-01`).expect(403);
      await api(root).post("/accounts", { platform: "x", name: "YPF Africa", handle: "@ypf" }).expect(403);
      await api(root).patch(`/accounts/${accountId}`, { name: "Renamed", handle: "@renamed" }).expect(403);
      await api(root).del(`/accounts/${accountId}`).expect(403);
      await api(root).post(`/accounts/${accountId}/connect`).expect(403);
      await api(root).post(`/accounts/${accountId}/disconnect`).expect(403);
      expect((await api(lead).get(`/posts/${postId}`).expect(200)).body.data.post).toMatchObject({ title: "Tree planting recap", status: "draft" });
    });
  });

  // ─── AI ───────────────────────────────────────────────────────────────────

  describe("AI", () => {
    it("sees everyone's AI usage, the prices and the spend summary, but not the assistant chats of other people", async () => {
      const usage = (await api(root).get("/ai/usage").expect(200)).body.data;
      expect(usage.budget.cap).toBeDefined();
      expect(usage.byUser.length).toBeGreaterThan(0);
      expect(usage.recent.some((u: { userId: string }) => u.userId === designer.id)).toBe(true);
      expect(Object.keys(usage).sort()).toEqual(Object.keys((await api(lead).get("/ai/usage").expect(200)).body.data).sort());
      expect((await api(root).get("/ai/prices").expect(200)).body.data).toEqual((await api(lead).get("/ai/prices").expect(200)).body.data);
      expect((await api(root).get(`/ai/spend-summary?month=${monthOf()}`).expect(200)).body.data).toBeTruthy();

      await api(root).get("/ai/assistant/chats").expect(403);
      expect((await api(root).get("/ai/assistant/shared").expect(200)).body.data).toEqual([]);
      await api(root).get(`/ai/assistant/chats/${chatId}`).expect(404);
      expect((await api(designer).get(`/ai/assistant/chats/${chatId}`).expect(200)).body.data).toBeTruthy();
    });

    it("refuses every AI write and anything that spends the budget with 403", async () => {
      await api(root).put("/ai/budget", { cap: "9999.00", perUser: "999.00", reason: "More please" }).expect(403);
      await api(root).put(`/ai/people/${designer.id}/limit`, { limit: "1.00", reason: "Less please" }).expect(403);
      await api(root).put("/ai/prices", { prices: { "studio.captions": "0.01" }, reason: "Cheaper" }).expect(403);
      await api(root).post("/ai/assistant/send", { chatId: null, text: "Plan a campaign" }).expect(403);
      await api(root).post(`/ai/assistant/chats/${chatId}/act`, { messageId: uuid(), cardIndex: 0, action: { type: "x" } }).expect(403);
      await api(root).post(`/ai/assistant/chats/${chatId}/share`, { userIds: [root.id] }).expect(403);
      await api(root).del(`/ai/assistant/chats/${chatId}`).expect(403);
      await api(root).post("/ai/gtai", { question: "What can you do?" }).expect(403);
      expect(await dbClient.db.select().from(StudioAiChats).where(eq(StudioAiChats.id, chatId))).toHaveLength(1);
    });
  });

  it("the comms lead and reviewer behave as before (reviewer still cannot read AI usage of everyone)", async () => {
    expect((await api(lead).get("/brand-proposals").expect(200)).body.data.length).toBeGreaterThan(0);
    expect((await api(reviewer).get("/ai/usage").expect(200)).body.data.byUser).toEqual([]);
  });
});
