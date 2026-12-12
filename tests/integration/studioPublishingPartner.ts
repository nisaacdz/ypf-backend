/**
 * YPF Studio partner approval by private link (blurred faces, expiry, asking for changes) and takedown,
 * including the withdrawn-consent flow that takes down live and scheduled posts.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes, randomUUID } from "crypto";
import sharp from "sharp";
import { and, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { OutboxEvents } from "@/modules/core/db/schema";
import { getHandler } from "@/modules/core/events/eventBus";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioPartnerApprovals, StudioTakedowns } from "@/modules/studio/db/schema";
import { livePostCount, livePosts } from "@/modules/studio/services/consent";
import { collectNotes, collectTasks } from "@/modules/studio/services/sources";
import { StudioEvents } from "@/modules/studio/services/events";
import { blurBoxes } from "@/modules/studio/services/publishing/partner";
import { runDue } from "@/modules/studio/services/publishing/publish";
import { type P, api, pub, ensureAccounts, publishingWorld } from "../studioPublishingWorld";
import { inHours } from "../studioHelpers";

describe("YPF Studio publishing: partner approval and takedown", () => {
  const w = publishingWorld();
  const { channel, newDesign, makePost, getPost, submit, approved, audit } = w;
  let lead: P, staleLead: P, reviewer: P, designer: P, contributor: P, safeguarding: P, clearAsset: string, kidAsset: string, kidPerson: string;
  beforeAll(async () => {
    ({ lead, staleLead, reviewer, designer, contributor, safeguarding, clearAsset, kidAsset, kidPerson } = w.who());
    await ensureAccounts(lead);
  });

  // ─── Partner approval ─────────────────────────────────────────────────────
  describe("partner approval", () => {
    it("a private link shows only the post; scheduling waits for the partner; edits ask them again", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await approved(designer, d.id, { channels: [channel("instagram")] });
      await api(contributor).post(`/posts/${id}/partner-approvals`, { partner: "Mastercard Foundation", email: "team@partner.test" }).expect(403);
      await api(designer).post(`/posts/${id}/partner-approvals`, { partner: "M", email: "team@partner.test" }).expect(400);
      await api(designer).post(`/posts/${id}/partner-approvals`, { partner: "Mastercard Foundation", email: "not-an-email" }).expect(400);
      const token = (await api(designer).post(`/posts/${id}/partner-approvals`, { partner: "Mastercard Foundation", email: "team@partner.test" }).expect(201)).body.data.token as string;

      // Only the hash is stored; the team can copy the link again while it waits.
      const [row] = await dbClient.db.select().from(StudioPartnerApprovals).where(eq(StudioPartnerApprovals.postId, id));
      expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(row)).not.toContain(token);
      expect((await getPost(designer, id)).partnerApprovals[0]).toMatchObject({ token, partner: "Mastercard Foundation", status: "pending" });
      expect((await getPost(designer, id)).partnerRequired).toBe(true);

      const blocked = await api(designer).post(`/posts/${id}/schedule`, { when: inHours(2) }).expect(409);
      expect(blocked.body.code).toBe("PARTNER_PENDING");
      expect(blocked.body.message).toMatch(/Mastercard Foundation/);

      // The partner's page: no sign-in, this post only, nothing about the library or YPF's people.
      const view = (await pub.get(`/partner/${token}`).expect(200)).body.data;
      expect(Object.keys(view).sort()).toEqual(["approval", "assets", "design", "post"]);
      expect(view.post).toMatchObject({ id, title: "Tree planting recap", channels: [{ platform: "instagram", caption: "Our volunteers did it again." }] });
      expect(view.approval).toMatchObject({ partner: "Mastercard Foundation", status: "pending", email: "", requestedBy: "" });
      expect(view.assets).toHaveLength(1);
      expect(view.assets[0]).toMatchObject({ title: "Photo", src: expect.stringContaining(`/partner/${token}/assets/`), uploadedBy: "", credit: "", tags: [], usedIn: [] });
      expect(view.design.ownerId).toBe("");
      expect(JSON.stringify(view)).not.toContain(designer.id);

      // Dead links all look the same.
      const unknown = await pub.get("/partner/pa-this-token-never-existed-0000").expect(404);
      expect((await pub.get(`/partner/${token.slice(0, -2)}xx`).expect(404)).body.message).toBe(unknown.body.message);
      await pub.get("/partner/short").expect(404);

      await pub.post(`/partner/${token}/decision`, { decision: "changes", note: "no", name: "Efua" }).expect(422);
      await pub.post(`/partner/${token}/decision`, { decision: "approved", name: "E" }).expect(400);
      await pub.post(`/partner/${token}/decision`, { decision: "approved", note: "Thank you", name: "Efua Owusu" }).expect(200);
      expect((await audit("partner.decided", id))[0]).toMatchObject({ actorType: "SYSTEM" });
      expect((await getPost(designer, id)).partnerApprovals[0]).toMatchObject({ status: "approved", decidedBy: "Efua Owusu", note: "Thank you" });
      await api(designer).post(`/posts/${id}/schedule`, { when: inHours(2) }).expect(200);

      // Changed words after the partner said yes: they are asked again, and it goes back to review.
      await api(designer).patch(`/posts/${id}`, { channels: [{ platform: "instagram", caption: "Fresh words", altText: "Volunteers planting trees together" }] }).expect(200);
      const post = await getPost(designer, id);
      expect(post.status).toBe("in_review");
      expect(post.partnerApprovals[0].status).toBe("pending");
    });

    it("a partner asking for changes pulls an approved post back to review; expired or revoked links stop working", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await approved(designer, d.id);
      const token = (await api(lead).post(`/posts/${id}/partner-approvals`, { partner: "Ashesi University", email: "comms@ashesi.test" }).expect(201)).body.data.token as string;
      await pub.post(`/partner/${token}/decision`, { decision: "changes", note: "Please use our new logo", name: "Kwame" }).expect(200);
      expect((await getPost(designer, id)).status).toBe("in_review");
      await dbClient.db.update(StudioPartnerApprovals).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(StudioPartnerApprovals.postId, id));
      await pub.get(`/partner/${token}`).expect(404);
      await pub.post(`/partner/${token}/decision`, { decision: "approved", name: "Kwame Boateng" }).expect(404);
      expect((await getPost(designer, id)).partnerApprovals[0].token).toMatch(/^ended-/);
    });

    it("pictures with blurred faces are blurred by the server before a partner can fetch them", async () => {
      const raw = await sharp(randomBytes(200 * 200 * 3), { raw: { width: 200, height: 200, channels: 3 } }).png().toBuffer();
      const out = await blurBoxes(raw, [{ x: 25, y: 25, w: 40, h: 40 }]);
      const a = await sharp(raw).removeAlpha().raw().toBuffer();
      const b = await sharp(out).removeAlpha().raw().toBuffer();
      const px = (buf: Buffer, x: number, y: number) => buf.subarray((y * 200 + x) * 3, (y * 200 + x) * 3 + 3).join(",");
      expect(px(b, 80, 80)).not.toBe(px(a, 80, 80)); // inside the face
      expect(px(b, 5, 5)).toBe(px(a, 5, 5)); // outside it
    });
  });

  // ─── Takedown and consent withdrawal ──────────────────────────────────────
  describe("takedown", () => {
    async function livePost(owner: P, platforms: string[] = ["instagram", "linkedin"], asset = clearAsset) {
      const d = await newDesign(owner, [asset]);
      const id = await makePost(owner, d.id, { channels: platforms.map(channel) });
      await submit(owner, id).expect(200);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "approve" }).expect(200);
      if (asset === kidAsset) await api(lead).post(`/posts/${id}/review`, { decision: "approve" }).expect(200);
      await api(lead).post(`/posts/${id}/publish`).expect(200);
      const urls: Record<string, string> = { instagram: "https://www.instagram.com/p/1", linkedin: "https://www.linkedin.com/feed/update/1" };
      for (const p of platforms) await api(lead).post(`/posts/${id}/channels/${p}/posted`, { url: urls[p] }).expect(200);
      return id;
    }

    it("needs the comms or safeguarding lead and a fresh step-up, and says why", async () => {
      const id = await livePost(designer);
      await api(designer).post("/takedowns", { ids: [id], reason: "Parent asked" }).expect(403);
      await api(reviewer).post("/takedowns", { ids: [id], reason: "Parent asked" }).expect(403);
      expect((await api(staleLead).post("/takedowns", { ids: [id], reason: "Parent asked" }).expect(403)).body.code).toBe("STEP_UP_REQUIRED");
      await api(lead).post("/takedowns", { ids: [id], reason: "no" }).expect(400);
      await api(lead).post("/takedowns", { ids: [randomUUID()], reason: "Parent asked" }).expect(404);
      const draft = await makePost(designer, (await newDesign(designer, [clearAsset])).id);
      expect((await api(lead).post("/takedowns", { ids: [draft], reason: "Parent asked" }).expect(409)).body.code).toBe("NOT_LIVE");
    });

    it("removes a post from every channel in one action: manual channels become tasks, each logged, and a person closes them", async () => {
      const id = await livePost(designer);
      const res = await api(safeguarding).post("/takedowns", { ids: [id], reason: "Parent asked by phone on 22 Nov" }).expect(200);
      expect(res.body.data).toEqual([
        { post: "Tree planting recap", platform: "instagram", result: "Manual task created" },
        { post: "Tree planting recap", platform: "linkedin", result: "Manual task created" },
      ]);
      const post = await getPost(designer, id);
      expect(post.status).toBe("taken_down");
      expect(post.channels.every((c: { status: string; manual: { kind: string } }) => c.status === "manual" && c.manual.kind === "remove")).toBe(true);
      expect(post.channels[0].error).toMatch(/by hand/);
      const rows = await dbClient.db.select().from(StudioTakedowns).where(eq(StudioTakedowns.postId, id));
      expect(rows.map((r) => r.result)).toEqual(["manual_task", "manual_task"]);
      expect(rows[0]).toMatchObject({ reasonKind: "other", requestedBy: safeguarding.id });
      expect((await audit("post.taken_down", id))[0]).toMatchObject({ actorId: safeguarding.id, reason: "Parent asked by phone on 22 Nov" });
      expect((await api(lead).post("/takedowns", { ids: [id], reason: "Again please" }).expect(200)).body.data).toEqual([]);

      const tasks = await collectTasks({ constituentId: lead.id, roles: [StudioRoles.COMMS_LEAD] });
      expect(tasks.filter((t) => t.kind === "TAKEDOWN" && t.href === `/review/${id}`)).toHaveLength(2);
      await api(designer).post(`/posts/${id}/channels/instagram/removed`).expect(403);
      await api(lead).post(`/posts/${id}/channels/instagram/removed`).expect(200);
      await api(lead).post(`/posts/${id}/channels/instagram/removed`).expect(409);
      expect((await getPost(designer, id)).channels.find((c: { platform: string }) => c.platform === "instagram").status).toBe("taken_down");
      expect((await dbClient.db.select().from(StudioTakedowns).where(and(eq(StudioTakedowns.postId, id), eq(StudioTakedowns.result, "manual_task")))).filter((r) => r.doneAt)).toHaveLength(1);
      await api(designer).del(`/posts/${id}`).expect(409); // kept for the record
    });

    it("scheduled channels are cancelled before they go out", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await approved(designer, d.id, { channels: [channel("instagram")] });
      await api(designer).post(`/posts/${id}/schedule`, { when: inHours(4) }).expect(200);
      const res = await api(lead).post("/takedowns", { ids: [id], reason: "Wrong date on the flyer" }).expect(200);
      expect(res.body.data).toEqual([{ post: "Tree planting recap", platform: "instagram", result: "Cancelled before publishing" }]);
      expect(await runDue()).toBe(0);
    });

    it("a withdrawn consent takes down live and scheduled posts that use the media, blocks the rest, and the register sees them", async () => {
      const live = await livePost(designer, ["instagram"], kidAsset);
      const dScheduled = await newDesign(designer, [kidAsset]);
      const scheduled = await makePost(designer, dScheduled.id);
      await submit(designer, scheduled).expect(200);
      await api(reviewer).post(`/posts/${scheduled}/review`, { decision: "approve" }).expect(200);
      await api(lead).post(`/posts/${scheduled}/review`, { decision: "approve" }).expect(200);
      await api(designer).post(`/posts/${scheduled}/schedule`, { when: inHours(6) }).expect(200);
      const dReview = await newDesign(designer, [kidAsset]);
      const inReview = await makePost(designer, dReview.id);
      await submit(designer, inReview).expect(200);
      const dUnrelated = await newDesign(designer, [clearAsset]);
      const unrelated = await livePost(designer, ["instagram"]);
      void dUnrelated;

      // What the consent register sees before the withdrawal.
      expect(await livePostCount([kidAsset])).toBeGreaterThanOrEqual(2);
      expect((await livePosts([kidAsset])).map((p) => p.id)).toEqual(expect.arrayContaining([live, scheduled, inReview]));

      // The library withdraws the consent; Publishing's subscription handles the event it publishes.
      const res = await api(safeguarding).post(`/library/people/${kidPerson}/withdraw`, { reason: "Parent asked by phone on 22 Nov" }).expect(200);
      expect(res.body.data.posts.map((p: { id: string }) => p.id)).toEqual(expect.arrayContaining([live, scheduled, inReview]));
      const [event] = await dbClient.db.select().from(OutboxEvents).where(and(eq(OutboxEvents.eventType, StudioEvents.CONSENT_WITHDRAWN), eq(OutboxEvents.aggregateId, kidPerson)));
      const handler = getHandler("studio.publishing.consent-withdrawn");
      expect(handler).toBeTruthy();
      await dbClient.db.transaction((tx) => handler!.handler({ id: event.id, type: event.eventType, aggregateType: event.aggregateType, aggregateId: event.aggregateId, payload: event.payload, actorId: event.actorId, occurredAt: event.occurredAt }, tx));

      const a = await getPost(lead, live);
      expect(a.status).toBe("taken_down");
      expect(a.channels[0]).toMatchObject({ status: "manual", manual: { kind: "remove" } });
      const b = await getPost(lead, scheduled);
      expect(b.status).toBe("taken_down");
      expect(b.channels.every((c: { status: string }) => c.status === "taken_down")).toBe(true);
      const c = await getPost(lead, inReview);
      expect(c.status).toBe("changes");
      expect(c.history.at(-1).text).toMatch(/consent was withdrawn/);
      expect((await getPost(lead, unrelated)).status).toBe("published");

      const rows = await dbClient.db.select().from(StudioTakedowns).where(inArray(StudioTakedowns.postId, [live, scheduled]));
      expect(rows.map((r) => [r.reasonKind, r.result]).sort()).toEqual([["consent_withdrawn", "cancelled"], ["consent_withdrawn", "manual_task"]]);
      expect(rows[0].requestedBy).toBe(safeguarding.id);
      expect((await audit("post.taken_down", live))[0]).toMatchObject({ actorId: safeguarding.id, reason: "Parent asked by phone on 22 Nov" });
      expect((await audit("post.blocked_consent", inReview)).length).toBe(1);
      expect(await livePostCount([kidAsset])).toBe(0);
      const notes = await collectNotes({ constituentId: designer.id, roles: [StudioRoles.DESIGNER] }, new Date(Date.now() - 3_600_000));
      expect(notes.some((n) => n.href === `/review/${live}` && /Taken down/.test(n.body ?? ""))).toBe(true);
    });
  });
});
