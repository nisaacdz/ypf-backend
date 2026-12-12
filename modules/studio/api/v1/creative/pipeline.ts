/** Video pipeline routes: subtitles from speech, silence and highlight suggestions, server renders. */
import { Router } from "express";
import { z } from "zod";
import { validateParams } from "@/shared/middlewares/validate";
import { ok, wrap } from "../../util";
import { callerOf } from "../../../services/creative/access";
import { suggestHighlights, suggestSilenceCuts } from "../../../services/video/analysis";
import { cancelRender, getRender, recentRenders, rendersOf, requestRenders } from "../../../services/video/renders";
import { registerVideoSources } from "../../../services/video/sources";
import { videoToolStatus } from "../../../services/video/status";
import { latestTranscript, transcribeVideo } from "../../../services/video/transcripts";

registerVideoSources();

const router = Router();
const Id = z.object({ id: z.uuid() });
const idOf = (req: { Params?: unknown }) => (req.Params as z.infer<typeof Id>).id;

router.get("/video-tools/status", wrap(async (req, res) => {
  const c = await callerOf(req);
  if (!c.oversight) c.need("studio.media.edit");
  ok(res, await videoToolStatus());
}));

router.post("/videos/:id/transcribe", validateParams(Id), wrap(async (req, res) => ok(res, await transcribeVideo(await callerOf(req), idOf(req), req.body))));
router.get("/videos/:id/transcript", validateParams(Id), wrap(async (req, res) => ok(res, await latestTranscript(await callerOf(req), idOf(req)))));
router.post("/videos/:id/silence", validateParams(Id), wrap(async (req, res) => ok(res, await suggestSilenceCuts(await callerOf(req), idOf(req), req.body))));
router.post("/videos/:id/highlights", validateParams(Id), wrap(async (req, res) => ok(res, await suggestHighlights(await callerOf(req), idOf(req), req.body))));

router.post("/videos/:id/render", validateParams(Id), wrap(async (req, res) => ok(res, await requestRenders(await callerOf(req), idOf(req), req.body), 202)));
router.get("/videos/:id/renders", validateParams(Id), wrap(async (req, res) => ok(res, await rendersOf(await callerOf(req), idOf(req)))));
router.get("/video-renders", wrap(async (req, res) => ok(res, await recentRenders(await callerOf(req)))));
router.get("/video-renders/:id", validateParams(Id), wrap(async (req, res) => ok(res, await getRender(await callerOf(req), idOf(req)))));
router.post("/video-renders/:id/cancel", validateParams(Id), wrap(async (req, res) => ok(res, await cancelRender(await callerOf(req), idOf(req)))));

export default router;
