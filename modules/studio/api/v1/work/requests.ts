/**
 * Media requests (Epic G). Any signed-in YPF staff member can ask the media team for work from any app:
 *
 *   POST  /studio/requests            raise a request. `from` names the calling app (studio, people, finance, ums…).
 *   GET   /studio/requests            the board: Studio staff (volunteers: their scope) see all; everyone else their own
 *   GET   /studio/requests/mine       what I asked for
 *   GET   /studio/requests/:id        one request, with canManage / canEdit and its UMS event
 *   PATCH /studio/requests/:id        change the brief (requester while it's To do; the comms lead any time while open)
 *   POST  /studio/requests/:id/comments | cancel | reopen | status | links
 *   POST  /studio/requests/:id/assign | decline          comms lead (studio.requests.assign)
 *   GET   /studio/requests/:id/attachments/:blobId        a reference file, if you can see the request
 *
 * Attachments are `{ id, name }` where `id` is a Studio blob the caller already uploaded (the library's upload).
 */
import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { requirePermission } from "@/modules/core/public";
import { StudioPermissions } from "../../../policies";
import { BOARD_STATUSES, REQUEST_CHANNELS, REQUEST_TYPES } from "../../../domain/requests";
import { ok, wrap } from "../../util";
import * as flow from "../../../services/work/requestFlow";
import * as svc from "../../../services/work/requests";
import { blockOversightOnly, callerFor, day, IdParams, requireAal2, requireStaff, viewerOf } from "./common";

const router = Router();
router.use(requireAal2);

const text = (max: number) => z.string().trim().max(max);
const Files = z.array(z.object({ id: z.uuid(), name: z.string().trim().min(1).max(200) })).max(10);
const fields = {
  from: z.string().regex(/^[a-z][a-z0-9_-]{1,29}$/).optional(),
  type: z.enum(REQUEST_TYPES),
  title: z.string().trim().min(3, "Give the request a short title").max(160),
  brief: z.string().trim().min(10, "Describe what you need in a sentence or two").max(4000),
  channels: z.array(z.enum(REQUEST_CHANNELS)).min(1, "Choose where it will be used").max(9),
  deadline: day,
  eventId: z.uuid().nullable(),
  audience: text(500),
  keyMessage: text(500),
  mustInclude: text(1500),
  approver: text(160),
  priority: z.enum(["normal", "urgent"]),
  urgentReason: text(300).nullable(),
  attachments: Files,
  campaign: text(120).nullable(),
};
/** A new request needs the type, title, brief, channels and deadline; the rest is optional. */
const Create = z.object({ ...fields, eventId: fields.eventId.default(null) }).partial({ from: true, audience: true, keyMessage: true, mustInclude: true, approver: true, priority: true, urgentReason: true, attachments: true, campaign: true });
/** A change names only what it changes (a missing field stays as it is). */
const Patch = z.object(fields).omit({ from: true, priority: true, urgentReason: true }).partial();

/** Raising a request is open to staff of any app, not only Studio roles (not to board or oversight roles on their own). */
router.post(
  "/requests",
  requireStaff,
  blockOversightOnly,
  validateBody(Create),
  wrap(async (req, res) => {
    const id = await svc.createRequest(callerFor(req), req.Body as z.infer<typeof Create>);
    ok(res, { id }, 201, "Sent to the media team");
  }),
);

router.get("/requests", wrap(async (req, res) => ok(res, await svc.listRequests(await viewerOf(req)))));
router.get("/requests/mine", wrap(async (req, res) => ok(res, await svc.myRequests(await viewerOf(req)))));

router.get(
  "/requests/:id",
  validateParams(IdParams, 404),
  wrap(async (req, res) => ok(res, await svc.getRequest(await viewerOf(req), (req.Params as { id: string }).id))),
);

router.patch(
  "/requests/:id",
  validateParams(IdParams, 404),
  validateBody(Patch),
  wrap(async (req, res) => {
    await svc.updateRequest(await viewerOf(req), callerFor(req), (req.Params as { id: string }).id, req.Body as z.infer<typeof Patch>);
    ok(res, null, 200, "Request updated");
  }),
);

router.get(
  "/requests/:id/attachments/:blobId",
  validateParams(z.object({ id: z.uuid(), blobId: z.uuid() }), 404),
  wrap(async (req, res) => {
    const p = req.Params as { id: string; blobId: string };
    const file = await svc.requestAttachment(await viewerOf(req), p.id, p.blobId);
    res.setHeader("Content-Type", file.mime);
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.status(200).send(file.data);
  }),
);

/** A POST on one request: checks the id and body, runs the change, answers with a message. */
function act<T>(path: string, schema: z.ZodType<T>, run: (a: { v: Awaited<ReturnType<typeof viewerOf>>; c: ReturnType<typeof callerFor>; id: string; b: T }) => Promise<unknown>, message: string, guard?: ReturnType<typeof requirePermission>) {
  router.post(
    `/requests/:id/${path}`,
    ...(guard ? [guard] : []),
    validateParams(IdParams, 404),
    validateBody(schema),
    wrap(async (req, res) => {
      await run({ v: await viewerOf(req), c: callerFor(req), id: (req.Params as { id: string }).id, b: req.Body as T });
      ok(res, null, 200, message);
    }),
  );
}

const Reason = z.object({ reason: z.string().trim().max(500).default("") });
act("cancel", Reason, ({ v, c, id, b }) => flow.cancelRequest(v, c, id, b.reason), "Cancelled");
act("decline", Reason, ({ v, c, id, b }) => flow.declineRequest(v, c, id, b.reason), "Declined", requirePermission(StudioPermissions.REQUESTS_ASSIGN));
act("reopen", z.object({}), ({ v, c, id }) => flow.reopenRequest(v, c, id), "Reopened");
act("comments", z.object({ text: z.string().trim().min(2, "Write a comment").max(2000) }), ({ v, id, b }) => flow.commentRequest(v, id, b.text), "Comment added");
act("status", z.object({ status: z.enum(BOARD_STATUSES) }), ({ v, c, id, b }) => flow.moveRequest(v, c, id, b.status), "Updated");
act("assign", z.object({ assigneeId: z.uuid() }), ({ v, c, id, b }) => flow.assignRequest(v, c, id, b.assigneeId), "Assigned", requirePermission(StudioPermissions.REQUESTS_ASSIGN));
act("links", z.object({ kind: z.enum(["design", "video", "post"]), refId: z.uuid(), title: z.string().trim().min(1).max(200) }), ({ v, c, id, b }) => flow.linkRequest(v, c, id, b.kind, b.refId, b.title), "Linked");

export default router;
