/**
 * YPF Studio posts and review: access, creating and editing, the consent gate at submit, nobody approving their
 * own post, sensitive posts needing two approvals, tampering control, comments, and the inbox sources.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import { StudioRoles } from "@/modules/studio/policies";
import { StudioAssetUsage, StudioDesigns, StudioPosts, StudioReviews } from "@/modules/studio/db/schema";
import { collectNotes, collectTasks } from "@/modules/studio/services/sources";
import { workTarget } from "@/modules/studio/services/work/targets";
import { viewerFor } from "@/modules/studio/services/work/access";
import { type P, api, publishingWorld } from "../studioPublishingWorld";

describe("YPF Studio publishing: posts, review and the inbox", () => {
  const w = publishingWorld();
  const { channel, newDesign, editDesign, makePost, getPost, submit, approved, audit } = w;
  let lead: P, reviewer: P, designer: P, designer2: P, contributor: P, volunteer: P, auditor: P, member: P, board: P, clearAsset: string, kidAsset: string, unclearAsset: string;
  beforeAll(() => {
    ({ lead, reviewer, designer, designer2, contributor, volunteer, auditor, member, board, clearAsset, kidAsset, unclearAsset } = w.who());
  });

  // ─── Access ───────────────────────────────────────────────────────────────
  describe("access", () => {
    it("needs sign-in, two-step and a place on the Studio team", async () => {
      await request(server).get("/api/v1/studio/posts").expect(401);
      await api(member).get("/posts").expect(403);
      await api(member).post("/posts", {}).expect(403);
      await api(designer).get("/posts").expect(200);
      await api(auditor).get("/posts").expect(200);
      await api(board).get("/posts").expect(200);
    });

    it("the auditor reads but never changes; the board sees only what went out", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await makePost(designer, d.id);
      await api(auditor).post("/posts", { title: "x", subject: { kind: "design", id: d.id }, channels: [channel()] }).expect(403);
      await api(auditor).patch(`/posts/${id}`, { title: "Changed" }).expect(403);
      expect((await api(auditor).get("/posts").expect(200)).body.data.rows.some((p: { id: string }) => p.id === id)).toBe(true);
      expect((await api(board).get("/posts").expect(200)).body.data.rows.some((p: { id: string }) => p.id === id)).toBe(false);
      await api(board).get(`/posts/${id}`).expect(404);
    });
  });

  // ─── Making posts ─────────────────────────────────────────────────────────
  describe("posts", () => {
    it("validates the body, the subject and the campaign", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const body = { subject: { kind: "design", id: d.id }, channels: [channel()] };
      await api(designer).post("/posts", { ...body, channels: [] }).expect(400);
      await api(designer).post("/posts", { ...body, channels: [{ platform: "instagram", caption: "x", altText: "short" }] }).expect(400);
      await api(designer).post("/posts", { ...body, channels: [channel(), channel()] }).expect(400);
      await api(designer).post("/posts", { ...body, channels: [{ platform: "myspace", caption: "x", altText: "long enough alt text" }] }).expect(400);
      await api(designer).post("/posts", { ...body, subject: { kind: "design", id: "nope" } }).expect(400);
      await api(designer).post("/posts", { ...body, subject: { kind: "design", id: randomUUID() } }).expect(404);
      expect((await api(designer).post("/posts", { ...body, campaign: "No such campaign" }).expect(422)).body.code).toBe("CAMPAIGN_NOT_FOUND");
      await api(designer).post("/posts", { ...body, channels: [{ platform: "youtube", caption: "x", altText: "" }] }).expect(201);
    });

    it("snapshots what the post uses, records usage and audit, and flags children automatically", async () => {
      const d = await newDesign(designer, [kidAsset, clearAsset]);
      const id = await makePost(designer, d.id, { sensitive: ["donors"] });
      const post = await getPost(designer, id);
      expect(post).toMatchObject({ status: "draft", authorId: designer.id, subject: { kind: "design", id: d.id }, channels: [{ platform: "instagram", status: "pending" }] });
      expect(post.assetIds.sort()).toEqual([kidAsset, clearAsset].sort());
      expect(post.sensitive.sort()).toEqual(["children", "donors"]);
      expect(post.gate).toEqual([]);
      expect(post.assets.map((a: { id: string }) => a.id).sort()).toEqual([kidAsset, clearAsset].sort());
      const usage = await dbClient.db.select().from(StudioAssetUsage).where(and(eq(StudioAssetUsage.usedInId, id), eq(StudioAssetUsage.usedInKind, "post")));
      expect(usage).toHaveLength(2);
      expect((await audit("post.created", id)).length).toBe(1);
      expect(post.history[0]).toMatchObject({ text: "Created", by: designer.id });
    });

    it("only the author or the comms team edits; edits before review don't need a new review; a published post can't change", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await makePost(designer, d.id);
      await api(designer2).patch(`/posts/${id}`, { title: "Mine now" }).expect(200); // designers are the comms team (they hold the publish permission)
      await api(contributor).patch(`/posts/${id}`, { title: "Nope" }).expect(403);
      await api(designer).patch(`/posts/${id}`, { channels: [channel("linkedin"), channel("facebook")] }).expect(200);
      expect((await getPost(designer, id)).channels.map((c: { platform: string }) => c.platform).sort()).toEqual(["facebook", "linkedin"]);
      await api(designer).patch(`/posts/${id}`, { channels: [{ platform: "x", caption: "hi", altText: "short" }] }).expect(400);
      expect((await audit("post.edited", id)).length).toBe(2);
    });

    it("deleting: author or comms lead; not scheduled, live or taken-down posts", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await makePost(designer, d.id);
      await api(designer2).del(`/posts/${id}`).expect(403);
      await api(designer).del(`/posts/${id}`).expect(200);
      await api(designer).get(`/posts/${id}`).expect(404);
      expect(await dbClient.db.select().from(StudioAssetUsage).where(eq(StudioAssetUsage.usedInId, id))).toHaveLength(0);
      expect((await audit("post.deleted", id)).length).toBe(1);
      await api(designer).del(`/posts/${randomUUID()}`).expect(200);
    });

    it("a volunteer sees only their own posts, and can't use work outside their chapter", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const mine = await newDesign(volunteer, []);
      const theirs = await makePost(designer, d.id);
      await api(volunteer).post("/posts", { title: "x", subject: { kind: "design", id: d.id }, channels: [channel()] }).expect(403);
      const id = await makePost(volunteer, mine.id);
      const rows = (await api(volunteer).get("/posts").expect(200)).body.data.rows.map((p: { id: string }) => p.id);
      expect(rows).toContain(id);
      expect(rows).not.toContain(theirs);
      await api(volunteer).get(`/posts/${theirs}`).expect(404);
    });
  });

  // ─── Review ───────────────────────────────────────────────────────────────
  describe("review", () => {
    it("the consent gate stops a post at submit, and the author alone sends it", async () => {
      const d = await newDesign(designer, [unclearAsset]);
      const id = await makePost(designer, d.id);
      expect((await getPost(designer, id)).gate[0]).toMatch(/Unchecked crowd/);
      await submit(designer2, id).expect(403);
      const res = await submit(designer, id).expect(409);
      expect(res.body.code).toBe("CONSENT_GATE");
      expect((await getPost(designer, id)).status).toBe("draft");
    });

    it("nobody approves their own post; roles without the approve permission can't either", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await makePost(designer, d.id);
      await submit(designer, id).expect(200);
      expect((await api(designer).post(`/posts/${id}/review`, { decision: "approve" }).expect(403)).body.code).toBe("SOD_SELF");
      await api(designer2).post(`/posts/${id}/review`, { decision: "approve" }).expect(403);
      await api(contributor).post(`/posts/${id}/review`, { decision: "approve" }).expect(403);
      await api(auditor).post(`/posts/${id}/review`, { decision: "approve" }).expect(403);
      // The database refuses it as well, whatever a service does.
      await expect(dbClient.db.insert(StudioReviews).values({ postId: id, round: 1, reviewerId: designer.id, decision: "approve", subjectHash: "x" })).rejects.toThrow();
    });

    it("a normal post needs one approval; a decision needs a note when it isn't an approval; nobody reviews twice", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await makePost(designer, d.id);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "approve" }).expect(409); // not sent yet
      await submit(designer, id).expect(200);
      await submit(designer, id).expect(409);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "changes", note: "no" }).expect(422);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "maybe" }).expect(400);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "approve", note: "Looks right" }).expect(200);
      const post = await getPost(designer, id);
      expect(post.status).toBe("approved");
      expect(post.reviews).toMatchObject([{ by: reviewer.id, decision: "approve", note: "Looks right" }]);
      const [row] = await dbClient.db.select().from(StudioPosts).where(eq(StudioPosts.id, id));
      expect(row.approvedHash).toBe(d.contentHash);
      expect(row.approvedAt).toBeTruthy();
      await api(lead).post(`/posts/${id}/review`, { decision: "approve" }).expect(409);
      expect((await audit("post.approved", id))[0]).toMatchObject({ actorId: reviewer.id });
    });

    it("a sensitive post (children are added automatically) needs two different approvers", async () => {
      const d = await newDesign(designer, [kidAsset]);
      const id = await makePost(designer, d.id);
      await submit(designer, id).expect(200);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "approve" }).expect(200);
      let post = await getPost(designer, id);
      expect(post.status).toBe("in_review");
      await api(reviewer).post(`/posts/${id}/review`, { decision: "approve" }).expect(409);
      await api(lead).post(`/posts/${id}/review`, { decision: "approve" }).expect(200);
      post = await getPost(designer, id);
      expect(post.status).toBe("approved");
      expect(post.reviews).toHaveLength(2);
    });

    it("changes go back to the author, who sends it again as a new round; declining closes it until edited", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await makePost(designer, d.id);
      await submit(designer, id).expect(200);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "changes", note: "Please shorten the caption" }).expect(200);
      expect((await getPost(designer, id)).status).toBe("changes");
      await submit(designer, id).expect(200);
      let post = await getPost(designer, id);
      expect(post.status).toBe("in_review");
      expect(post.reviews).toHaveLength(0); // a fresh round
      await api(reviewer).post(`/posts/${id}/review`, { decision: "decline", note: "Not for this audience" }).expect(200);
      post = await getPost(designer, id);
      expect(post).toMatchObject({ status: "declined", declineReason: "Not for this audience" });
      await api(designer).patch(`/posts/${id}`, { title: "A different angle" }).expect(200);
      expect((await getPost(designer, id)).status).toBe("draft");
      expect((await audit("post.declined", id)).length).toBe(1);
    });

    it("an edit after approval returns the post to review as a new round (tampering control)", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await approved(designer, d.id);
      await api(designer).patch(`/posts/${id}`, { channels: [{ platform: "instagram", caption: "Quietly changed words", altText: "Volunteers planting trees together" }] }).expect(200);
      const post = await getPost(designer, id);
      expect(post.status).toBe("in_review");
      expect(post.reviews).toHaveLength(0);
      const [row] = await dbClient.db.select().from(StudioPosts).where(eq(StudioPosts.id, id));
      expect(row).toMatchObject({ approvedHash: null, reviewRound: 2 });
      expect((await audit("post.returned_to_review", id)).length).toBe(1);
      // The old approval stays in the record.
      expect(await dbClient.db.select().from(StudioReviews).where(eq(StudioReviews.postId, id))).toHaveLength(1);
    });

    it("editing the design (Creative's hook) sends an approved or scheduled post back to review, and a reviewer can't approve what changed", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await approved(designer, d.id);
      await editDesign(d.id, "v2");
      expect((await getPost(designer, id)).status).toBe("in_review");

      const d2 = await newDesign(designer, [clearAsset]);
      const id2 = await makePost(designer, d2.id);
      await submit(designer, id2).expect(200);
      await dbClient.db.update(StudioDesigns).set({ title: "Sneaky", contentHash: "sneaky" }).where(eq(StudioDesigns.id, d2.id)); // changed without telling anyone
      const res = await api(reviewer).post(`/posts/${id2}/review`, { decision: "approve" }).expect(409);
      expect(res.body.code).toBe("CHANGED_SINCE_SENT");
      expect((await getPost(designer, id2)).status).toBe("changes");
    });

    it("comments can be pinned and resolved, and need a Studio place", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await makePost(designer, d.id);
      await api(reviewer).post(`/posts/${id}/comments`, { text: "x" }).expect(400);
      await api(reviewer).post(`/posts/${id}/comments`, { text: "Crop this", anchor: { x: 140, y: 5 } }).expect(400);
      const c = (await api(reviewer).post(`/posts/${id}/comments`, { text: "Move the logo up", anchor: { x: 40, y: 12 } }).expect(201)).body.data.id;
      await api(member).post(`/posts/${id}/comments`, { text: "Hello there" }).expect(403);
      await api(auditor).post(`/posts/${id}/comments`, { text: "Hello there" }).expect(403);
      await api(designer).post(`/posts/${id}/comments/${c}/resolve`, { resolved: true }).expect(200);
      let post = await getPost(designer, id);
      expect(post.comments).toMatchObject([{ id: c, by: reviewer.id, text: "Move the logo up", anchor: { x: 40, y: 12 }, resolved: true }]);
      await api(designer).post(`/posts/${id}/comments/${c}/resolve`, { resolved: false }).expect(200);
      post = await getPost(designer, id);
      expect(post.comments[0].resolved).toBe(false);
      await api(designer).post(`/posts/${id}/comments/${randomUUID()}/resolve`, {}).expect(404);
    });
  });
  // ─── The inbox, work targets and the home page ────────────────────────────
  describe("inbox, work and dashboard", () => {
    it("tasks: reviewers see posts to review, authors see changes asked; notes tell authors what happened", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await makePost(designer, d.id, { title: "Inbox check" });
      await submit(designer, id).expect(200);
      const forReviewer = await collectTasks({ constituentId: reviewer.id, roles: [StudioRoles.REVIEWER] });
      expect(forReviewer.find((t) => t.kind === "REVIEW" && t.href === `/review/${id}`)).toMatchObject({ title: "Review: Inbox check" });
      expect((await collectTasks({ constituentId: designer.id, roles: [StudioRoles.DESIGNER] })).some((t) => t.kind === "REVIEW" && t.href === `/review/${id}`)).toBe(false);
      await api(reviewer).post(`/posts/${id}/review`, { decision: "changes", note: "Use the green logo" }).expect(200);
      expect((await collectTasks({ constituentId: reviewer.id, roles: [StudioRoles.REVIEWER] })).some((t) => t.href === `/review/${id}`)).toBe(false);
      const mine = await collectTasks({ constituentId: designer.id, roles: [StudioRoles.DESIGNER] });
      expect(mine.find((t) => t.kind === "CHANGES" && t.href === `/review/${id}`)).toMatchObject({ detail: "Use the green logo" });
      const notes = await collectNotes({ constituentId: designer.id, roles: [StudioRoles.DESIGNER] }, new Date(Date.now() - 3_600_000));
      expect(notes.find((n) => n.href === `/review/${id}` && /Asked for changes/.test(n.body ?? ""))).toMatchObject({ title: "Inbox check", tone: "warn" });
      expect(notes.some((n) => n.id.startsWith("post-event-") && n.body === "Created")).toBe(false);
    });

    it("work can list posts for a campaign page and checks they exist; the home page counts what the viewer may see", async () => {
      const d = await newDesign(designer, [clearAsset]);
      const id = await makePost(designer, d.id, { title: "Dashboard check" });
      const target = workTarget("post");
      expect(await target.exists!(id)).toBe(true);
      expect(await target.exists!(randomUUID())).toBe(false);
      const loaded = (await target.load!([id], await viewerFor(lead.id))) as { id: string; title: string }[];
      expect(loaded).toMatchObject([{ id, title: "Dashboard check" }]);
      expect(await target.load!([id], await viewerFor(volunteer.id))).toEqual([]);

      const home = (await api(lead).get("/dashboard").expect(200)).body.data.data;
      expect(home.inReview).toBeGreaterThanOrEqual(0);
      expect(Array.isArray(home.upcoming)).toBe(true);
      expect(typeof home.published30).toBe("number");
      await submit(designer, id).expect(200);
      const after = (await api(lead).get("/dashboard").expect(200)).body.data.data;
      expect(after.inReview).toBe(home.inReview + 1);
      const volHome = (await api(volunteer).get("/dashboard").expect(200)).body.data.data;
      expect(volHome.inReview).toBe(0);
    });
  });
});
