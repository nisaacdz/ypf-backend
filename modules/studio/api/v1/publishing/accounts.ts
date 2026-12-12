import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { ok, wrap } from "../../util";
import { callerOf } from "../../../services/publishing/access";
import * as A from "../../../services/publishing/accounts";

const router = Router();
const Id = z.object({ id: z.uuid() });
const idOf = (req: { Params?: unknown }) => (req.Params as z.infer<typeof Id>).id;

router.get("/accounts", wrap(async (req, res) => ok(res, await A.listAccounts(await callerOf(req)))));
router.post("/accounts", validateBody(A.NewAccount), wrap(async (req, res) => {
  await A.addAccount(await callerOf(req), req.Body as z.infer<typeof A.NewAccount>);
  ok(res, null, 201);
}));
router.patch("/accounts/:id", validateParams(Id), validateBody(A.EditAccount), wrap(async (req, res) => {
  await A.updateAccount(await callerOf(req), idOf(req), req.Body as z.infer<typeof A.EditAccount>);
  ok(res, null);
}));
router.delete("/accounts/:id", validateParams(Id), wrap(async (req, res) => {
  await A.removeAccount(await callerOf(req), idOf(req));
  ok(res, null);
}));
router.post("/accounts/:id/connect", validateParams(Id), wrap(async (req, res) => {
  await A.connectAccount(await callerOf(req), idOf(req));
  ok(res, null);
}));
router.post("/accounts/:id/disconnect", validateParams(Id), wrap(async (req, res) => {
  await A.disconnectAccount(await callerOf(req), idOf(req));
  ok(res, null);
}));

export default router;
