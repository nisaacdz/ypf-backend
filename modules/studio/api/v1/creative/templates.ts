import { Router } from "express";
import { z } from "zod";
import { validateParams } from "@/shared/middlewares/validate";
import { ok, wrap } from "../../util";
import { callerOf } from "../../../services/creative/access";
import * as T from "../../../services/creative/templates";
import { parseBody } from "../../../services/creative/validate";

const router = Router();
const Id = z.object({ id: z.uuid() });
const idOf = (req: { Params?: unknown }) => (req.Params as z.infer<typeof Id>).id;

router.get("/templates", wrap(async (req, res) => ok(res, await T.listTemplates(await callerOf(req)))));

router.post("/templates/from-design", wrap(async (req, res) => {
  const { designId, ...rest } = parseBody(z.object({ designId: z.uuid() }).catchall(z.unknown()), req.body);
  ok(res, await T.templateFromDesign(await callerOf(req), designId, rest), 201);
}));

router.post("/templates/from-image", wrap(async (req, res) => ok(res, await T.templateFromImage(await callerOf(req), req.body), 201)));

router.post("/templates/:id/publish", validateParams(Id), wrap(async (req, res) => ok(res, await T.publishTemplate(await callerOf(req), idOf(req)))));
router.post("/templates/:id/retire", validateParams(Id), wrap(async (req, res) => ok(res, await T.retireTemplate(await callerOf(req), idOf(req)))));

router.delete("/templates/:id", validateParams(Id), wrap(async (req, res) => {
  await T.deleteTemplate(await callerOf(req), idOf(req));
  ok(res, null);
}));

export default router;
