import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { ok, wrap } from "../../util";
import { callerOf } from "../../../services/creative/access";
import * as B from "../../../services/creative/brandKit";
import { StudioPermissions as P } from "../../../policies";

const router = Router();
const Id = z.object({ id: z.uuid() });
const KitChange = z.object({ kit: z.unknown(), reason: z.string().trim().max(500) });

router.get("/brand-kit", wrap(async (req, res) => {
  (await callerOf(req)).need(P.LIBRARY_READ);
  ok(res, await B.getBrandKit());
}));

router.put("/brand-kit", validateBody(KitChange), wrap(async (req, res) => {
  const b = req.Body as z.infer<typeof KitChange>;
  await B.saveBrandKit(await callerOf(req), b.kit, b.reason);
  ok(res, await B.getBrandKit(), 200, "Brand kit saved");
}));

router.get("/brand-proposals", wrap(async (req, res) => ok(res, await B.listBrandProposals(await callerOf(req)))));

router.post("/brand-proposals", validateBody(KitChange), wrap(async (req, res) => {
  const b = req.Body as z.infer<typeof KitChange>;
  ok(res, await B.proposeBrandKit(await callerOf(req), b.kit, b.reason), 201, "Sent to the comms lead");
}));

const Decide = z.object({ approve: z.boolean(), comment: z.string().trim().max(500).default("") });
router.post("/brand-proposals/:id/decide", validateParams(Id), validateBody(Decide), wrap(async (req, res) => {
  const b = req.Body as z.infer<typeof Decide>;
  await B.decideBrandProposal(await callerOf(req), (req.Params as z.infer<typeof Id>).id, b.approve, b.comment);
  ok(res, null);
}));

router.post("/brand-proposals/:id/withdraw", validateParams(Id), wrap(async (req, res) => {
  await B.withdrawBrandProposal(await callerOf(req), (req.Params as z.infer<typeof Id>).id);
  ok(res, null);
}));

export default router;
