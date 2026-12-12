/**
 * /api/v1/studio-public (publishing part): a partner's approval page, behind a private link.
 *
 *   GET  /partner/:token                        what the partner sees: this post only
 *   POST /partner/:token/decision               { decision: approved | changes, note, name }
 *   GET  /partner/:token/assets/:assetId/file | /poster     the picture (faces marked blur are blurred by the server)
 *   GET  /partner/:token/media/:mediaId         artwork a design embeds
 * Rate-limited, and every dead link gets the same answer.
 */
import { Router } from "express";
import { z } from "zod";
import { rateLimit } from "@/shared/middlewares/rateLimit";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { requestContextFrom } from "@/modules/core/public";
import { ok, wrap } from "../../util";
import * as Partner from "../../../services/publishing/partner";
import { sendBlob } from "../library/util";

const router = Router();
const Token = z.object({ token: z.string().trim().min(12).max(200) });
const AssetFile = z.object({ token: z.string().trim().min(12).max(200), assetId: z.uuid(), which: z.enum(["file", "poster"]) });
const Media = z.object({ token: z.string().trim().min(12).max(200), mediaId: z.uuid() });
const lookups = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 120 });
const decisions = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 20 });

router.get("/partner/:token", lookups, validateParams(Token, 404), wrap(async (req, res) => ok(res, await Partner.partnerView(req.Params.token))));
router.post("/partner/:token/decision", decisions, validateParams(Token, 404), validateBody(Partner.PartnerAnswer), wrap(async (req, res) => {
  await Partner.partnerDecide(req.Params.token, req.Body as z.infer<typeof Partner.PartnerAnswer>, requestContextFrom(req));
  ok(res, null);
}));
router.get("/partner/:token/assets/:assetId/:which", lookups, validateParams(AssetFile, 404), wrap(async (req, res) => {
  const p = req.Params as z.infer<typeof AssetFile>;
  sendBlob(req, res, await Partner.partnerFile(p.token, p.assetId, p.which), { cache: "no-store" });
}));
router.get("/partner/:token/media/:mediaId", lookups, validateParams(Media, 404), wrap(async (req, res) => {
  const p = req.Params as z.infer<typeof Media>;
  sendBlob(req, res, await Partner.partnerMedia(p.token, p.mediaId), { cache: "no-store" });
}));

export default router;
