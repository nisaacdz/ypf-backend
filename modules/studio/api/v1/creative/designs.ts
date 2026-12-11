import { Router } from "express";
import { z } from "zod";
import { validateParams } from "@/shared/middlewares/validate";
import { ok, wrap } from "../../util";
import { callerOf } from "../../../services/creative/access";
import { brandCheckDesign } from "../../../services/creative/brandCheck";
import { writeCaptions } from "../../../services/creative/captions";
import * as D from "../../../services/creative/designs";
import { parseBody } from "../../../services/creative/validate";

const router = Router();
const Id = z.object({ id: z.uuid() });
const Sub = z.object({ id: z.uuid(), commentId: z.uuid() });
const idOf = (req: { Params?: unknown }) => (req.Params as z.infer<typeof Id>).id;

router.get("/designs", wrap(async (req, res) => ok(res, await D.listDesigns(await callerOf(req)))));
router.post("/designs", wrap(async (req, res) => ok(res, await D.createDesign(await callerOf(req), req.body), 201)));
router.get("/designs/:id", validateParams(Id), wrap(async (req, res) => ok(res, await D.getDesign(await callerOf(req), idOf(req)))));
router.patch("/designs/:id", validateParams(Id), wrap(async (req, res) => {
  await D.saveDesign(await callerOf(req), idOf(req), req.body);
  ok(res, null);
}));
router.post("/designs/:id/duplicate", validateParams(Id), wrap(async (req, res) => ok(res, await D.duplicateDesign(await callerOf(req), idOf(req)), 201)));
router.delete("/designs/:id", validateParams(Id), wrap(async (req, res) => {
  await D.deleteDesign(await callerOf(req), idOf(req));
  ok(res, null);
}));

router.post("/designs/:id/comments", validateParams(Id), wrap(async (req, res) => ok(res, await D.commentDesign(await callerOf(req), idOf(req), req.body), 201)));
router.post("/designs/:id/comments/:commentId/resolve", validateParams(Sub), wrap(async (req, res) => {
  const p = req.Params as z.infer<typeof Sub>;
  const resolved = parseBody(z.object({ resolved: z.boolean().default(true) }), req.body ?? {}).resolved;
  await D.resolveDesignComment(await callerOf(req), p.id, p.commentId, resolved);
  ok(res, null);
}));

router.post("/designs/:id/brand-check", validateParams(Id), wrap(async (req, res) => ok(res, await brandCheckDesign(await callerOf(req), idOf(req)))));
router.post("/designs/:id/captions", validateParams(Id), wrap(async (req, res) => ok(res, await writeCaptions(await callerOf(req), idOf(req), req.body))));

export default router;
