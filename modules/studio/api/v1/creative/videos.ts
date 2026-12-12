import { Router } from "express";
import { z } from "zod";
import { validateParams } from "@/shared/middlewares/validate";
import { ok, wrap } from "../../util";
import { callerOf } from "../../../services/creative/access";
import { designsForRequest } from "../../../services/creative/designs";
import { creativeNames } from "../../../services/creative/names";
import * as V from "../../../services/creative/videos";
import { parseBody } from "../../../services/creative/validate";

const router = Router();
const Id = z.object({ id: z.uuid() });
const idOf = (req: { Params?: unknown }) => (req.Params as z.infer<typeof Id>).id;

router.get("/videos", wrap(async (req, res) => ok(res, await V.listVideos(await callerOf(req)))));
router.post("/videos", wrap(async (req, res) => ok(res, await V.createVideo(await callerOf(req), req.body), 201)));
router.get("/videos/:id", validateParams(Id), wrap(async (req, res) => ok(res, await V.getVideo(await callerOf(req), idOf(req)))));
router.patch("/videos/:id", validateParams(Id), wrap(async (req, res) => {
  await V.saveVideo(await callerOf(req), idOf(req), req.body);
  ok(res, null);
}));
router.post("/videos/:id/duplicate", validateParams(Id), wrap(async (req, res) => ok(res, await V.duplicateVideo(await callerOf(req), idOf(req)), 201)));
router.delete("/videos/:id", validateParams(Id), wrap(async (req, res) => {
  await V.deleteVideo(await callerOf(req), idOf(req));
  ok(res, null);
}));

router.get("/video-templates", wrap(async (req, res) => ok(res, await V.listVideoTemplates(await callerOf(req)))));
const FromVideo = z.object({ videoId: z.uuid(), name: z.string().trim().max(80), description: z.string().trim().max(300).default("") });
router.post("/video-templates", wrap(async (req, res) => {
  const b = parseBody(FromVideo, req.body);
  ok(res, await V.videoTemplateFrom(await callerOf(req), b.videoId, b.name, b.description), 201);
}));
router.delete("/video-templates/:id", validateParams(Id), wrap(async (req, res) => {
  await V.deleteVideoTemplate(await callerOf(req), idOf(req));
  ok(res, null);
}));

/** Designs and videos made for a media request (the Work area shows them under the request). */
router.get("/creative-links/:requestId", validateParams(z.object({ requestId: z.uuid() })), wrap(async (req, res) => {
  (await callerOf(req)).need("studio.library.read");
  const { requestId } = req.Params as { requestId: string };
  ok(res, [...(await designsForRequest(requestId)), ...(await V.videosForRequest(requestId))]);
}));


/** Names of people who appear in creative work, for the screens (ids: comma separated). */
router.get("/creative-names", wrap(async (req, res) => {
  const ids = z.string().max(4000).default("").parse(req.query.ids ?? "").split(",").filter((x) => z.uuid().safeParse(x).success);
  ok(res, await creativeNames(await callerOf(req), ids));
}));

export default router;
