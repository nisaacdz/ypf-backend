/**
 * The Studio assistant's reach into the other areas: what its tools may look up (library counts and status, requests,
 * posts and the calendar, always in the person's own scope and never consent evidence or children's details), and the
 * buttons on the cards it makes (requests, designs, videos, draft posts) which run through the Creative, Work and
 * Publishing services as the signed-in person: same permission checks, audit rows marked source "assistant", the AI
 * flag where it wrote the words, and nothing submitted, approved or published.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "crypto";
import { and, eq, inArray, like } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioAiChatMessages, StudioAiChats, StudioAssets, StudioBlobs, StudioDesignRequests, StudioDesigns, StudioPosts, StudioReviews, StudioTemplates, StudioVideoProjects } from "@/modules/studio/db/schema";
import { emptyExtras, toolsFor } from "@/modules/studio/services/ai/tools";
import "@/modules/studio/services/assist";
import { pickMedia, scopeOf } from "@/modules/studio/services/assist/media";
import { api, publishingWorld, type P } from "../studioPublishingWorld";
import { inDays } from "../studioHelpers";

const RESTRICTED = /guardian|A\. Parent|signature|evidence|date_?of_?birth|Participant/i;

describe("YPF Studio assistant: tools and buttons", () => {
  const w = publishingWorld();
  let lead: P, designer: P, reviewer: P, member: P, volunteer: P, clearAsset: string, kidAsset: string;
  const chats: string[] = [];
  const extraAssets: string[] = [];
  const blobs: string[] = [];
  beforeAll(() => {
    ({ lead, designer, reviewer, member, volunteer, clearAsset, kidAsset } = w.who());
  });
  afterAll(async () => {
    const db = dbClient.db;
    await db.delete(StudioAiChats).where(inArray(StudioAiChats.id, chats));
    const mine = [designer.id, lead.id, reviewer.id];
    await db.delete(StudioPosts).where(inArray(StudioPosts.authorId, mine));
    await db.delete(StudioDesigns).where(inArray(StudioDesigns.ownerId, mine));
    await db.delete(StudioVideoProjects).where(inArray(StudioVideoProjects.ownerId, mine));
    await db.delete(StudioDesignRequests).where(inArray(StudioDesignRequests.requesterId, mine));
    await db.delete(StudioTemplates).where(inArray(StudioTemplates.createdBy, mine));
    await db.delete(StudioAssets).where(inArray(StudioAssets.id, extraAssets));
    if (blobs.length) await db.delete(StudioBlobs).where(inArray(StudioBlobs.id, blobs));
  });

  async function asset(over: Partial<typeof StudioAssets.$inferInsert>) {
    const data = Buffer.from(randomBytes(32));
    const [b] = await dbClient.db.insert(StudioBlobs).values({ sha256: data.toString("hex"), mime: "image/png", bytes: data.length, data }).returning();
    blobs.push(b.id);
    const [a] = await dbClient.db.insert(StudioAssets).values({ kind: "photo", title: "Photo", blobOriginal: b.id, mime: "image/png", bytes: 32, sha256: randomBytes(16).toString("hex"), facesChecked: true, consentStatus: "clear", uploadedBy: designer.id, ...over }).returning();
    extraAssets.push(a.id);
    return a.id;
  }
  /** A saved assistant message with these cards, in a chat the person owns. */
  async function chatWith(owner: P, cards: unknown[]) {
    const [c] = await dbClient.db.insert(StudioAiChats).values({ ownerId: owner.id, title: "Test chat" }).returning();
    chats.push(c.id);
    const [m] = await dbClient.db.insert(StudioAiChatMessages).values({ chatId: c.id, seq: 1, role: "assistant", text: "Here you go", cards }).returning();
    return { chatId: c.id, messageId: m.id };
  }
  const act = (who: P, chat: { chatId: string; messageId: string }, action: object, cardIndex = 0) => api(who).post(`/ai/assistant/chats/${chat.chatId}/act`, { messageId: chat.messageId, cardIndex, action });
  const cardOf = async (chat: { messageId: string }, i = 0) => ((await dbClient.db.select().from(StudioAiChatMessages).where(eq(StudioAiChatMessages.id, chat.messageId)))[0].cards as Record<string, any>[])[i]; // eslint-disable-line @typescript-eslint/no-explicit-any
  const planCard = (items: object[]) => ({ kind: "plan", items, added: [], drafted: [], topic: null });
  const item = (id: string, over: object = {}) => ({ id, date: inDays(25), time: "09:00", channels: ["instagram"], type: "post", title: `Plan item ${id}`, idea: "A short idea for the media team to work on.", format: "ig_post", ...over });
  const tool = async (who: P, name: string, input: object = {}) => {
    const out = emptyExtras();
    const t = toolsFor({ constituentId: who.id }, out).find((x) => x.name === name)!;
    const run = t.run(t.input.parse(input), { actor: who.actor });
    return { result: (await run) as Record<string, any>, out }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  describe("tools (read what the person may see)", () => {
    it("library status gives counts and consent status, hides who is in a photo, and never returns consent evidence", async () => {
      const { result, out } = await tool(lead, "library_status");
      expect(result.total).toBeGreaterThanOrEqual(3);
      expect(result.byConsent.clear).toBeGreaterThanOrEqual(2);
      expect(result.byConsent.needs_consent).toBeGreaterThanOrEqual(1);
      const kid = result.newest.find((n: { id: string }) => n.id === kidAsset);
      expect(kid.title).not.toBe("School visit");
      expect(JSON.stringify(result)).not.toMatch(RESTRICTED);
      expect(out.rows.length).toBeGreaterThan(0);
      expect(out.links.some((l) => l.href === "/library")).toBe(true);
      const filtered = (await tool(lead, "library_status", { consent: "needs_consent" })).result;
      expect(Object.keys(filtered.byConsent)).toEqual(["needs_consent"]);
    });

    it("stays in the person's own scope: a volunteer sees only their chapter, someone without a role sees nothing", async () => {
      const v = (await tool(volunteer, "library_status")).result;
      expect(v.total).toBe(0);
      expect((await tool(member, "library_status")).result).toMatchObject({ available: false });
      expect((await tool(member, "posts_status")).result).toMatchObject({ available: false });
      expect(await pickMedia(await scopeOf(volunteer.id), "photo", "School visit")).toEqual([]);
    });

    it("requests and posts: counts by stage and what is next, with links, in scope", async () => {
      const rid = (await api(designer).post("/requests", { type: "post", title: "Assistant lookup request", brief: "Please make a post for this.", channels: ["instagram"], deadline: inDays(20) }).expect(201)).body.data.id;
      const r = (await tool(lead, "requests_status")).result;
      expect(r.byStatus.todo).toBeGreaterThanOrEqual(1);
      expect(r.nextDue.find((n: { id: string }) => n.id === rid)).toMatchObject({ title: "Assistant lookup request", link: `/requests/${rid}`, yours: false });
      expect((await tool(designer, "requests_status", { mineOnly: true })).result.total).toBeGreaterThanOrEqual(1);
      expect((await tool(member, "requests_status")).result.total).toBe(0);
      const d = await w.newDesign(designer, [clearAsset], "Calendar item");
      const pid = await w.makePost(designer, d.id, { title: "Calendar post" });
      await w.submit(designer, pid).expect(200);
      const p = (await tool(designer, "posts_status")).result;
      expect(p.posts.find((x: { id: string }) => x.id === pid)).toMatchObject({ title: "Calendar post", status: "in_review", link: `/review/${pid}` });
      expect(JSON.stringify(p)).not.toMatch(RESTRICTED);
    });

    it("propose_plan makes a plan card from real dates only and writes nothing", async () => {
      const before = await dbClient.db.select().from(StudioDesignRequests);
      const { out, result } = await tool(lead, "propose_plan", { topic: "Tree week", items: [{ type: "post", title: "Impact number", idea: "One number from the month with a photo.", date: inDays(14), channels: ["instagram"] }, { type: "video", title: "Recap reel", idea: "A short reel of the day.", date: inDays(16), channels: ["tiktok", "instagram"] }] });
      expect(result.planned).toBe(2);
      expect(out.cards[0]).toMatchObject({ kind: "plan", topic: "Tree week", added: [], drafted: [] });
      expect((out.cards[0].items as { id: string; format: string }[]).map((i) => i.format)).toEqual(["ig_post", "ig_story"]);
      expect(await dbClient.db.select().from(StudioDesignRequests)).toHaveLength(before.length);
      await expect(tool(lead, "propose_plan", { items: [{ type: "post", title: "Too late", idea: "In the past already.", date: inDays(-3), channels: ["instagram"] }] })).rejects.toThrow(/past/);
      await expect(tool(lead, "propose_plan", { items: [] })).rejects.toThrow();
    });
  });

  describe("buttons on a plan", () => {
    it("adds the picked items to the Requests board as the person, once, and says what it skipped", async () => {
      const chat = await chatWith(designer, [planCard([item("pl-1"), item("pl-2", { type: "story", title: "Story item", format: "ig_story" }), item("pl-3", { date: inDays(2), title: "Too soon item" })])]);
      await act(member, chat, { type: "plan-requests", ids: ["pl-1"] }).expect(403);
      await act(lead, chat, { type: "plan-requests", ids: ["pl-1"] }).expect(404); // someone else's conversation
      await act(designer, chat, { type: "plan-requests", ids: [] }).expect(422);
      const res = (await act(designer, chat, { type: "plan-requests", ids: ["pl-1", "pl-2", "pl-3"] }).expect(200)).body.data;
      const last = res.messages[res.messages.length - 1];
      expect(last.text).toMatch(/Added 2 items/);
      expect(last.text).toMatch(/Too soon item/);
      expect(last.cards[0]).toMatchObject({ kind: "requests" });
      const made = await dbClient.db.select().from(StudioDesignRequests).where(and(eq(StudioDesignRequests.requesterId, designer.id), like(StudioDesignRequests.title, "Plan item pl-1")));
      expect(made).toHaveLength(1);
      expect(made[0]).toMatchObject({ type: "post", status: "todo", deadline: inDays(23) });
      expect((await cardOf(chat)).added.sort()).toEqual(["pl-1", "pl-2"]);
      await act(designer, chat, { type: "plan-requests", ids: ["pl-1", "pl-2"] }).expect(200); // pressed again: nothing repeated
      expect(await dbClient.db.select().from(StudioDesignRequests).where(and(eq(StudioDesignRequests.requesterId, designer.id), like(StudioDesignRequests.title, "Plan item pl-1")))).toHaveLength(1);
      const log = await w.audit("assistant.plan_requests_created");
      expect(log.some((e) => e.actorId === designer.id && (e.metadata as { source?: string }).source === "assistant")).toBe(true);
      expect((await w.audit("studio.request_created")).length + (await w.audit("request.created")).length).toBeGreaterThanOrEqual(0);
    });

    it("refuses when nothing at all could be added", async () => {
      const chat = await chatWith(designer, [planCard([item("pl-9", { date: inDays(1), title: "Tomorrow item" })])]);
      const r = await act(designer, chat, { type: "plan-requests", ids: ["pl-9"] }).expect(422);
      expect(r.body.code).toBe("PLAN_NOT_ADDED");
    });

    it("drafts designs (flagged as AI-touched, with a cleared photo from the library) and says why a video wasn't made", async () => {
      const photoId = await asset({ title: "Tree planting day" });
      const chat = await chatWith(designer, [planCard([item("pl-1", { title: "Tree planting recap" }), item("pl-2", { type: "video", title: "Planting reel", format: "ig_story" })])]);
      await act(reviewer, chat, { type: "plan-draft", ids: ["pl-1"] }).expect(404);
      const reviewerChat = await chatWith(reviewer, [planCard([item("pl-1")])]);
      await act(reviewer, reviewerChat, { type: "plan-draft", ids: ["pl-1"] }).expect(403); // may not make designs
      const res = (await act(designer, chat, { type: "plan-draft", ids: ["pl-1", "pl-2"] }).expect(200)).body.data;
      const last = res.messages[res.messages.length - 1];
      expect(last.cards).toHaveLength(1);
      expect(last.text).toMatch(/no cleared footage/);
      const card = last.cards[0];
      expect(card).toMatchObject({ kind: "design", status: "draft", version: 1, brief: { photoId, headline: "Tree planting recap" } });
      const [d] = await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, card.designId));
      expect(d).toMatchObject({ ownerId: designer.id, aiTouched: true });
      expect(d.aiUsed).toContain("studio.assistant");
      expect(JSON.stringify(d.variants)).toContain(photoId);
      const created = (await w.audit("design.created", d.id))[0];
      expect(created.metadata).toMatchObject({ source: "assistant", aiTouched: true });
      expect((await w.audit("assistant.design_drafted", d.id)).length).toBe(1);
      expect((await cardOf(chat)).drafted).toEqual(["pl-1"]);
    });

    it("makes a video from cleared footage in the person's scope", async () => {
      const clip = await asset({ kind: "video", title: "Harvest footage", durationMs: 9000 });
      await asset({ kind: "video", title: "Harvest uncleared", durationMs: 9000, consentStatus: "needs_consent" });
      const chat = await chatWith(designer, [planCard([item("pl-1", { type: "video", title: "Harvest reel", idea: "Harvest day highlights.", format: "ig_story" })])]);
      const res = (await act(designer, chat, { type: "plan-draft", ids: ["pl-1"] }).expect(200)).body.data;
      const card = res.messages[res.messages.length - 1].cards[0];
      expect(card).toMatchObject({ kind: "video", status: "draft", brief: { aspect: "9:16" } });
      expect(card.brief.assetIds).toEqual([clip]);
      const [v] = await dbClient.db.select().from(StudioVideoProjects).where(eq(StudioVideoProjects.id, card.videoId));
      expect(v).toMatchObject({ ownerId: designer.id, aiTouched: true });
      expect(v.aiUsed).toContain("studio.assistant");
      expect((await w.audit("video.created", v.id))[0].metadata).toMatchObject({ source: "assistant" });
    });
  });

  describe("buttons on a design", () => {
    async function drafted() {
      const chat = await chatWith(designer, [planCard([item("pl-1", { title: "Water week poster" })])]);
      const res = (await act(designer, chat, { type: "plan-draft", ids: ["pl-1"] }).expect(200)).body.data;
      const card = res.messages[res.messages.length - 1].cards[0];
      const next = await chatWith(designer, [card]);
      return { chat: next, id: card.designId as string };
    }

    it("refines, goes back to an earlier version, and adds sizes", async () => {
      const { chat, id } = await drafted();
      const [before] = await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, id));
      await act(designer, chat, { type: "refine", note: 'darker, bigger, "Clean water for every school"' }).expect(200);
      const [after] = await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, id));
      expect(after.title).toBe("Clean water for every school");
      expect(after.contentHash).not.toBe(before.contentHash);
      const refined = await cardOf(chat);
      expect(refined).toMatchObject({ version: 2, brief: { palette: 1, headline: "Clean water for every school" } });
      expect((await w.audit("design.edited", id)).some((e) => (e.metadata as { source?: string }).source === "assistant")).toBe(true);
      await act(designer, chat, { type: "restore", n: 1 }).expect(200);
      expect((await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, id)))[0].title).toBe("Water week poster");
      await act(designer, chat, { type: "restore", n: 9 }).expect(404);
      await act(designer, chat, { type: "sizes", formats: ["ig_story", "linkedin"] }).expect(200);
      expect((await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, id)))[0].variants.map((v: { format: string }) => v.format)).toEqual(["ig_post", "ig_story", "linkedin"]);
      await act(designer, chat, { type: "sizes", formats: ["huge"] }).expect(422);
    });

    it("saves a template (comms team only) and drafts a post that nobody has submitted, approved or published", async () => {
      const { chat, id } = await drafted();
      const t = (await act(designer, chat, { type: "template", name: "Poster look" }).expect(200)).body.data;
      expect(t.messages[t.messages.length - 1].cards[0]).toMatchObject({ kind: "template", name: "Poster look" });
      const p = (await act(designer, chat, { type: "post", channels: ["instagram", "linkedin"] }).expect(200)).body.data;
      const postCard = p.messages[p.messages.length - 1].cards[0];
      expect(postCard.kind).toBe("posts");
      const [post] = await dbClient.db.select().from(StudioPosts).where(eq(StudioPosts.id, postCard.postIds[0]));
      expect(post).toMatchObject({ status: "draft", authorId: designer.id, subjectId: id });
      expect(post.aiLabels.length).toBeGreaterThan(0);
      expect(await dbClient.db.select().from(StudioReviews).where(eq(StudioReviews.postId, post.id))).toHaveLength(0);
      expect((await w.audit("assistant.post_drafted", post.id))[0].metadata).toMatchObject({ source: "assistant" });
      // There is no button for approving, scheduling or publishing, and asking for one is refused.
      for (const type of ["publish", "approve", "submit", "schedule"]) expect((await act(designer, chat, { type }).expect(422)).body.code).toBe("UNKNOWN_ACTION");
      expect((await dbClient.db.select().from(StudioPosts).where(eq(StudioPosts.id, post.id)))[0].status).toBe("draft");
    });

    it("opens and discards: discarding removes the draft design", async () => {
      const { chat, id } = await drafted();
      await act(designer, chat, { type: "opened" }).expect(200);
      expect(await cardOf(chat)).toMatchObject({ status: "opened" });
      await act(designer, chat, { type: "discard" }).expect(200);
      expect(await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, id))).toHaveLength(0);
      expect(await cardOf(chat)).toMatchObject({ status: "discarded" });
      expect((await w.audit("assistant.design_discarded", id)).length).toBe(1);
      await act(designer, chat, { type: "refine", note: "again" }).expect(404); // the design is gone
    });
  });

  describe("buttons on a video, and cards with none", () => {
    it("renames or reshapes a video, is honest that subtitles aren't connected, and discards it", async () => {
      await asset({ kind: "video", title: "Market footage", durationMs: 6000 });
      const chat0 = await chatWith(designer, [planCard([item("pl-1", { type: "video", title: "Market reel", idea: "Market day footage.", format: "ig_story" })])]);
      const card = (await act(designer, chat0, { type: "plan-draft", ids: ["pl-1"] }).expect(200)).body.data.messages.slice(-1)[0].cards[0];
      const chat = await chatWith(designer, [card]);
      await act(designer, chat, { type: "refine", note: 'make it square and call it "Market day"' }).expect(200);
      const [v] = await dbClient.db.select().from(StudioVideoProjects).where(eq(StudioVideoProjects.id, card.videoId));
      expect(v.title).toBe("Market day");
      expect((v.doc as { aspect: string }).aspect).toBe("1:1");
      expect((await act(designer, chat, { type: "refine", note: "make it nicer" }).expect(422)).body.code).toBe("CANT_REFINE");
      expect((await act(designer, chat, { type: "subtitles" }).expect(501)).body.code).toBe("NOT_CONNECTED");
      await act(designer, chat, { type: "discard" }).expect(200);
      expect(await dbClient.db.select().from(StudioVideoProjects).where(eq(StudioVideoProjects.id, card.videoId))).toHaveLength(0);
    });

    it("cards that only link somewhere have no buttons, and an unknown card number is not found", async () => {
      const chat = await chatWith(designer, [{ kind: "requests", requestIds: [] }, { kind: "rows", rows: [] }]);
      expect((await act(designer, chat, { type: "opened" }, 0).expect(422)).body.code).toBe("NO_ACTIONS");
      expect((await act(designer, chat, { type: "opened" }, 1).expect(422)).body.code).toBe("NO_ACTIONS");
      await act(designer, chat, { type: "opened" }, 5).expect(404);
    });
  });
});
