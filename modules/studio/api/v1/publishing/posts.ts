import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { ok, wrap } from "../../util";
import { callerOf, readerOf } from "../../../services/publishing/access";
import { viewerOf } from "../../../services/library/access";
import * as Posts from "../../../services/publishing/posts";
import * as Review from "../../../services/publishing/review";
import * as Pub from "../../../services/publishing/publish";
import * as Down from "../../../services/publishing/takedown";
import * as Partner from "../../../services/publishing/partner";
import { holds, P } from "./common";

const router = Router();
const Id = z.object({ id: z.uuid() });
const Comment = z.object({ id: z.uuid(), commentId: z.uuid() });
const Channel = z.object({ id: z.uuid(), platform: z.enum(["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "whatsapp"]) });
const Range = z.object({ from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() });
const idOf = (req: { Params?: unknown }) => (req.Params as z.infer<typeof Id>).id;

/** Reading needs a place on the Studio team (or board oversight); the services decide which posts. */
async function reading(req: Parameters<typeof callerOf>[0]) {
  const c = await callerOf(req);
  c.needAny([P.LIBRARY_READ, P.AUDIT_READ]);
  return { c, r: await readerOf(c.userId) };
}

router.get("/posts", validateQuery(Range), wrap(async (req, res) => {
  const { r } = await reading(req);
  const q = req.Query as z.infer<typeof Range>;
  ok(res, await Posts.listPosts(r, { from: q.from ? new Date(q.from) : undefined, to: q.to ? new Date(q.to) : undefined }));
}));

router.get("/posts/:id", validateParams(Id), wrap(async (req, res) => {
  const { r } = await reading(req);
  ok(res, await Posts.getPost(r, await viewerOf(req), idOf(req)));
}));

router.post("/posts", holds(P.EDIT), validateBody(Posts.CreatePost), wrap(async (req, res) => {
  const c = await callerOf(req);
  c.need(P.EDIT);
  ok(res, { id: await Posts.createPost(c, await readerOf(c.userId), req.Body as z.infer<typeof Posts.CreatePost>) }, 201);
}));

router.patch("/posts/:id", validateParams(Id), validateBody(Posts.UpdatePost), wrap(async (req, res) => {
  await Posts.updatePost(await callerOf(req), idOf(req), req.Body as z.infer<typeof Posts.UpdatePost>);
  ok(res, null);
}));

router.delete("/posts/:id", validateParams(Id), wrap(async (req, res) => {
  await Posts.deletePost(await callerOf(req), idOf(req));
  ok(res, null);
}));

router.post("/posts/:id/submit", validateParams(Id), validateBody(Review.Submit), wrap(async (req, res) => {
  await Review.submitPost(await callerOf(req), idOf(req), (req.Body as z.infer<typeof Review.Submit>).proposedAt);
  ok(res, null);
}));

router.post("/posts/:id/review", validateParams(Id), validateBody(Review.Decision), wrap(async (req, res) => {
  const b = req.Body as z.infer<typeof Review.Decision>;
  await Review.reviewPost(await callerOf(req), idOf(req), b.decision, b.note);
  ok(res, null);
}));

router.post("/posts/:id/comments", validateParams(Id), validateBody(Review.CommentBody), wrap(async (req, res) => {
  const c = await callerOf(req);
  const b = req.Body as z.infer<typeof Review.CommentBody>;
  ok(res, { id: await Review.commentOnPost(c, await readerOf(c.userId), idOf(req), b.text, b.anchor) }, 201);
}));

router.post("/posts/:id/comments/:commentId/resolve", validateParams(Comment), validateBody(z.object({ resolved: z.boolean().default(true) })), wrap(async (req, res) => {
  const c = await callerOf(req);
  const p = req.Params as z.infer<typeof Comment>;
  await Review.resolveComment(c, await readerOf(c.userId), p.id, p.commentId, (req.Body as { resolved: boolean }).resolved);
  ok(res, null);
}));

router.post("/posts/:id/partner-approvals", validateParams(Id), validateBody(Partner.PartnerAsk), wrap(async (req, res) => {
  const c = await callerOf(req);
  const b = req.Body as z.infer<typeof Partner.PartnerAsk>;
  ok(res, { token: await Partner.requestPartnerApproval(c, await readerOf(c.userId), idOf(req), b.partner, b.email) }, 201);
}));

router.post("/posts/:id/schedule", validateParams(Id), validateBody(Pub.When), wrap(async (req, res) => {
  await Pub.schedulePost(await callerOf(req), idOf(req), (req.Body as z.infer<typeof Pub.When>).when);
  ok(res, null);
}));

router.post("/posts/:id/publish", validateParams(Id), wrap(async (req, res) => {
  await Pub.publishNow(await callerOf(req), idOf(req));
  ok(res, null);
}));

router.post("/posts/:id/channels/:platform/posted", validateParams(Channel), validateBody(Pub.Posted), wrap(async (req, res) => {
  const p = req.Params as z.infer<typeof Channel>;
  await Pub.confirmPosted(await callerOf(req), p.id, p.platform, (req.Body as z.infer<typeof Pub.Posted>).url);
  ok(res, null);
}));

router.post("/posts/:id/channels/:platform/removed", validateParams(Channel), wrap(async (req, res) => {
  const p = req.Params as z.infer<typeof Channel>;
  await Down.confirmRemoved(await callerOf(req), p.id, p.platform);
  ok(res, null);
}));

router.post("/takedowns", holds(P.CONSENT_WITHDRAW), validateBody(Down.TakedownBody), wrap(async (req, res) => {
  const b = req.Body as z.infer<typeof Down.TakedownBody>;
  ok(res, await Down.takedown(await callerOf(req), b.ids, b.reason));
}));

export default router;
