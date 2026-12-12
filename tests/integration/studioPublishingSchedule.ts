/**
 * YPF Studio social accounts (comms lead only, step-up to connect, no secret ever shown) and scheduling:
 * the manual adapter, the scheduler running each channel once, and the consent gate again at publish time.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { OutboxEvents } from "@/modules/core/db/schema";
import { StudioConsents, StudioDesigns, StudioPostChannels, StudioSocialAccounts } from "@/modules/studio/db/schema";
import { isInLivePost } from "@/modules/studio/services/creative/hooks";
import { StudioEvents } from "@/modules/studio/services/events";
import { runChannel, runDue } from "@/modules/studio/services/publishing/publish";
import { type P, api, publishingWorld } from "../studioPublishingWorld";
import { inHours, refusedBy } from "../studioHelpers";

describe("YPF Studio publishing: accounts and scheduling", () => {
  const w = publishingWorld();
  const { channel, newDesign, makePost, getPost, submit, approved, audit, channelsOf } = w;
  let lead: P, staleLead: P, reviewer: P, designer: P, contributor: P, member: P, clearAsset: string, kidAsset: string, kidPerson: string;
  beforeAll(() => {
    ({ lead, staleLead, reviewer, designer, contributor, member, clearAsset, kidAsset, kidPerson } = w.who());
  });

  // ─── Accounts ─────────────────────────────────────────────────────────────
  describe("social accounts", () => {
    it("only the comms lead manages them; connecting needs a fresh authenticator step-up; no secret ever appears", async () => {
      await api(designer).post("/accounts", { platform: "instagram", name: "YPF Africa", handle: "@ypfafrica" }).expect(403);
      await api(lead).post("/accounts", { platform: "instagram", name: "x", handle: "@ypfafrica" }).expect(400);
      await api(lead).post("/accounts", { platform: "instagram", name: "YPF Africa", handle: "@ypfafrica" }).expect(201);
      await api(lead).post("/accounts", { platform: "instagram", name: "Again", handle: "@again" }).expect(409);
      await api(lead).post("/accounts", { platform: "linkedin", name: "YPF Africa", handle: "ypf-africa" }).expect(201);
      await api(lead).post("/accounts", { platform: "whatsapp", name: "YPF broadcast", handle: "+233 20 000 0000" }).expect(201);

      const list = (await api(designer).get("/accounts").expect(200)).body.data.rows;
      const ig = list.find((a: { platform: string }) => a.platform === "instagram");
      expect(ig).toMatchObject({ status: "not_connected", canDelete: false, connectedBy: null });
      expect(list.find((a: { platform: string }) => a.platform === "whatsapp").status).toBe("connected");
      expect(JSON.stringify(list)).not.toMatch(/token|secret|password/i);
      await api(member).get("/accounts").expect(403);

      await api(designer).post(`/accounts/${ig.id}/connect`).expect(403);
      expect((await api(staleLead).post(`/accounts/${ig.id}/connect`).expect(403)).body.code).toBe("STEP_UP_REQUIRED");
      await api(lead).post(`/accounts/${ig.id}/connect`).expect(200);
      const li = list.find((a: { platform: string }) => a.platform === "linkedin");
      await api(lead).post(`/accounts/${li.id}/connect`).expect(200);
      expect((await api(designer).get("/accounts").expect(200)).body.data.rows.find((a: { id: string }) => a.id === ig.id)).toMatchObject({ status: "connected", connectedBy: lead.id });
      const row = (await dbClient.db.select().from(StudioSocialAccounts).where(eq(StudioSocialAccounts.id, ig.id)))[0];
      expect(row).toMatchObject({ mode: "manual", tokenEncrypted: null, refreshEncrypted: null });
      expect((await audit("account.connected", ig.id))[0]).toMatchObject({ actorId: lead.id });

      await api(lead).patch(`/accounts/${ig.id}`, { name: "YPF Africa official", handle: "@ypfafrica" }).expect(200);
      await api(designer).patch(`/accounts/${ig.id}`, { name: "Hack", handle: "@hack" }).expect(403);
      expect((await audit("account.edited", ig.id)).length).toBe(1);
    });

    it("can't be removed while an approved or scheduled post uses it; disconnecting also needs step-up", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await approved(designer, d.id, { channels: [channel("x")] });
      await api(lead).post("/accounts", { platform: "x", name: "YPF on X", handle: "@our_ypf" }).expect(201);
      const x = (await api(lead).get("/accounts").expect(200)).body.data.rows.find((a: { platform: string }) => a.platform === "x");
      expect((await api(lead).del(`/accounts/${x.id}`).expect(409)).body.code).toBe("IN_USE");
      await api(designer).del(`/posts/${id}`).expect(200);
      expect((await api(staleLead).post(`/accounts/${x.id}/disconnect`).expect(403)).body.code).toBe("STEP_UP_REQUIRED");
      await api(lead).post(`/accounts/${x.id}/disconnect`).expect(200);
      await api(lead).del(`/accounts/${x.id}`).expect(200);
      expect((await audit("account.removed", x.id)).length).toBe(1);
    });
  });

  // ─── Scheduling and publishing ────────────────────────────────────────────
  describe("scheduling and the manual adapter", () => {
    it("scheduling needs the publish permission, an approved post, a connected account and a time that hasn't passed", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await makePost(designer, d.id, { channels: [channel("instagram"), channel("tiktok")] });
      await api(designer).post(`/posts/${id}/schedule`, { when: inHours(2) }).expect(409); // not approved yet
      await submit(designer, id).expect(200);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "approve" }).expect(200);
      await api(contributor).post(`/posts/${id}/schedule`, { when: inHours(2) }).expect(403);
      await api(designer).post(`/posts/${id}/schedule`, { when: "tomorrow" }).expect(400);
      await api(designer).post(`/posts/${id}/schedule`, { when: new Date(Date.now() - 3 * 3_600_000).toISOString() }).expect(422);
      const res = await api(designer).post(`/posts/${id}/schedule`, { when: inHours(2) }).expect(409); // tiktok has no account
      expect(res.body.code).toBe("ACCOUNT_NOT_CONNECTED");
      expect(res.body.message).toMatch(/TikTok/);
      await api(designer).patch(`/posts/${id}`, { channels: [channel("instagram")] }).expect(200);
      expect((await getPost(designer, id)).status).toBe("in_review"); // changed words: reviewed again
    });

    it("schedules every channel, moves it, and publishing it takes the schedule through the manual adapter", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await approved(designer, d.id, { channels: [channel("instagram"), channel("linkedin")] });
      const when = inHours(3);
      await api(designer).post(`/posts/${id}/schedule`, { when }).expect(200);
      let post = await getPost(designer, id);
      expect(post.status).toBe("scheduled");
      expect(post.scheduledAt).toBe(new Date(when).toISOString());
      expect(post.channels.map((c: { status: string }) => c.status)).toEqual(["scheduled", "scheduled"]);
      await api(designer).post(`/posts/${id}/schedule`, { when: inHours(5) }).expect(200);
      expect((await audit("post.scheduled", id)).length).toBe(2);

      // The scheduler isn't due yet, so nothing happens.
      expect(await runDue()).toBe(0);

      // Publishing now: no platform API exists, so each channel becomes a ready-to-post package.
      await api(lead).post(`/posts/${id}/publish`).expect(200);
      post = await getPost(designer, id);
      expect(post.status).toBe("scheduled");
      const ig = post.channels.find((c: { platform: string }) => c.platform === "instagram");
      expect(ig).toMatchObject({ status: "manual", url: null, manual: { kind: "post" } });
      expect(ig.manual.package).toMatchObject({ caption: "Our volunteers did it again.", altText: "Volunteers planting trees together", design: { kind: "design", id: d.id } });
      expect(ig.manual.package.files[0].assetId).toBe(clearAsset);
      expect(ig.manual.package.steps.length).toBeGreaterThan(2);

      // A person posts it and records the link; the links must be real links for that platform.
      await api(contributor).post(`/posts/${id}/channels/instagram/posted`, { url: "https://instagram.com/p/abc" }).expect(403);
      await api(lead).post(`/posts/${id}/channels/instagram/posted`, { url: null }).expect(422);
      await api(lead).post(`/posts/${id}/channels/instagram/posted`, { url: "http://instagram.com/p/abc" }).expect(422);
      await api(lead).post(`/posts/${id}/channels/instagram/posted`, { url: "https://evil.example/p/abc" }).expect(422);
      await api(lead).post(`/posts/${id}/channels/instagram/posted`, { url: "https://www.instagram.com/p/abc" }).expect(200);
      await api(lead).post(`/posts/${id}/channels/instagram/posted`, { url: "https://www.instagram.com/p/abc" }).expect(409);
      post = await getPost(designer, id);
      expect(post.status).toBe("scheduled"); // linkedin still waits for a person
      await api(lead).post(`/posts/${id}/channels/linkedin/posted`, { url: "https://www.linkedin.com/feed/update/1" }).expect(200);
      post = await getPost(designer, id);
      expect(post.status).toBe("published");
      expect(post.channels.every((c: { status: string; publishedAt: string }) => c.status === "published" && c.publishedAt)).toBe(true);
      const logged = await audit("post.published", id);
      expect(logged).toHaveLength(2);
      expect(logged[0]).toMatchObject({ actorId: lead.id });
      const published = await dbClient.db.select().from(OutboxEvents).where(and(eq(OutboxEvents.eventType, StudioEvents.POST_PUBLISHED), eq(OutboxEvents.aggregateId, id)));
      expect(published).toHaveLength(2);
      await api(designer).patch(`/posts/${id}`, { title: "Too late" }).expect(409);
    });

    it("the scheduler publishes due channels once (idempotent), and a channel isn't published twice", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await approved(designer, d.id, { channels: [channel("instagram")] });
      await api(designer).post(`/posts/${id}/schedule`, { when: inHours(1) }).expect(200);
      await dbClient.db.update(StudioPostChannels).set({ scheduledAt: new Date(Date.now() - 5000) }).where(eq(StudioPostChannels.postId, id));
      expect(await runDue()).toBe(1);
      const [ch] = await channelsOf(id);
      expect(ch).toMatchObject({ status: "manual", manualKind: "post" });
      expect(await runChannel(ch.id)).toBe("skipped");
      expect(await runDue()).toBe(0);
      expect(ch.publishKey).toBe(`studio:post:${id}:instagram`);
      await expect(dbClient.db.insert(StudioPostChannels).values({ postId: id, platform: "facebook", publishKey: ch.publishKey })).rejects.toThrow();
    });

    it("the consent gate runs at schedule time and inside publishing; the database trigger repeats it", async () => {
      const d = await newDesign(designer, [kidAsset]);
      const id = await approved(designer, d.id);
      // Not allowed to schedule while the post is only half approved (kids are sensitive).
      expect((await getPost(designer, id)).status).toBe("in_review");
      await api(lead).post(`/posts/${id}/review`, { decision: "approve" }).expect(200);

      // The person's consent is withdrawn behind our back: scheduling is refused with the gate's answer.
      await dbClient.db.update(StudioConsents).set({ withdrawnAt: new Date(), withdrawnBy: lead.id, withdrawReason: "Test" }).where(eq(StudioConsents.personId, kidPerson));
      const refused = await api(designer).post(`/posts/${id}/schedule`, { when: inHours(1) }).expect(409);
      expect(refused.body.code).toBe("CONSENT_GATE");
      expect(await dbClient.db.select().from(StudioPostChannels).where(and(eq(StudioPostChannels.postId, id), eq(StudioPostChannels.status, "scheduled")))).toHaveLength(0);

      // Nothing, not even a direct write, can put such a channel on the schedule or live.
      const [ch] = await channelsOf(id);
      expect(await refusedBy(dbClient.db.update(StudioPostChannels).set({ status: "scheduled" }).where(eq(StudioPostChannels.id, ch.id)))).toMatch(/CONSENT_GATE/);
      expect(await refusedBy(dbClient.db.update(StudioPostChannels).set({ status: "published" }).where(eq(StudioPostChannels.id, ch.id)))).toMatch(/CONSENT_GATE/);
      expect(await refusedBy(dbClient.db.insert(StudioPostChannels).values({ postId: id, platform: "facebook", publishKey: `k-${randomUUID()}`, status: "scheduled" }))).toMatch(/CONSENT_GATE/);
      // Review of an unclear post is refused too.
      const d2 = await newDesign(designer, [kidAsset]);
      const id2 = await makePost(designer, d2.id);
      await submit(designer, id2).expect(409);

      await dbClient.db.update(StudioConsents).set({ withdrawnAt: null, withdrawnBy: null, withdrawReason: null }).where(eq(StudioConsents.personId, kidPerson));
    });

    it("if consent fails between scheduling and the scheduler, the publish step stops and nothing goes out", async () => {
      const d = await newDesign(designer, [kidAsset]);
      const id = await makePost(designer, d.id);
      await submit(designer, id).expect(200);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "approve" }).expect(200);
      await api(lead).post(`/posts/${id}/review`, { decision: "approve" }).expect(200);
      await api(designer).post(`/posts/${id}/schedule`, { when: inHours(1) }).expect(200);
      await dbClient.db.update(StudioConsents).set({ withdrawnAt: new Date(), withdrawnBy: lead.id, withdrawReason: "Test" }).where(eq(StudioConsents.personId, kidPerson));
      await dbClient.db.update(StudioPostChannels).set({ scheduledAt: new Date(Date.now() - 1000) }).where(eq(StudioPostChannels.postId, id));
      const [ch] = await channelsOf(id);
      expect(await runChannel(ch.id)).toBe("blocked");
      const [after] = await channelsOf(id);
      expect(after.status).toBe("failed");
      expect(after.error).toMatch(/consent/i);
      expect((await getPost(designer, id)).status).toBe("changes");
      expect((await audit("post.publish_blocked", id)).length).toBe(1);
      await dbClient.db.update(StudioConsents).set({ withdrawnAt: null, withdrawnBy: null, withdrawReason: null }).where(eq(StudioConsents.personId, kidPerson));
    });

    it("what was approved is what goes out: a changed design returns the post to review instead of publishing", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await approved(designer, d.id);
      await api(designer).post(`/posts/${id}/schedule`, { when: inHours(1) }).expect(200);
      // Changed without Creative announcing it (a bug or a direct write): the publish step still notices.
      await dbClient.db.update(StudioDesigns).set({ title: "Swapped", contentHash: "swapped" }).where(eq(StudioDesigns.id, d.id));
      await dbClient.db.update(StudioPostChannels).set({ scheduledAt: new Date(Date.now() - 1000) }).where(eq(StudioPostChannels.postId, id));
      const [ch] = await channelsOf(id);
      expect(await runChannel(ch.id)).toBe("blocked");
      expect((await getPost(designer, id)).status).toBe("in_review");
      expect((await channelsOf(id))[0].status).toBe("pending");
      // Even by hand, publish-now says so.
      const d2 = await newDesign(designer, [clearAsset]);
      const id2 = await approved(designer, d2.id);
      await dbClient.db.update(StudioDesigns).set({ contentHash: "swapped-again" }).where(eq(StudioDesigns.id, d2.id));
      expect((await api(lead).post(`/posts/${id2}/publish`).expect(409)).body.code).toBe("CHANGED_AFTER_APPROVAL");
      expect((await getPost(designer, id2)).status).toBe("in_review");
    });

    it("the live-use guard registered for Creative sees designs in reviewed, scheduled or published posts", async () => {
      const d = await newDesign(designer, [clearAsset]);
      expect(await isInLivePost("design", d.id)).toBe(false);
      const id = await makePost(designer, d.id);
      expect(await isInLivePost("design", d.id)).toBe(false);
      await submit(designer, id).expect(200);
      expect(await isInLivePost("design", d.id)).toBe(true);
    });
  });
});
