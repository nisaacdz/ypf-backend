/**
 * Campaigns, and tagging work with one.
 *
 *   GET    /studio/campaigns            all, with counts of the work in each
 *   GET    /studio/campaigns/:id        one, with its posts, designs, videos and requests
 *   POST   /studio/campaigns            create (comms lead, designer)
 *   PATCH  /studio/campaigns/:id        change
 *   DELETE /studio/campaigns/:id        delete (comms lead); the work stays, untagged
 *   PUT    /studio/campaign-tags        { kind: design|video|post|request, id, campaign: name|null }
 */
import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import * as svc from "../../../services/work/campaigns";
import { ok, wrap } from "../../util";
import { callerFor, day, IdParams, requireAal2, viewerOf } from "./common";

const router = Router();
router.use(requireAal2);

const Body = z.object({
  name: z.string().trim().min(3, "Name the campaign").max(80),
  start: day,
  end: day,
  goal: z.string().trim().max(500).default(""),
  description: z.string().trim().max(2000).default(""),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #4c1f78").default("#4c1f78"),
});

router.get("/campaigns", wrap(async (req, res) => ok(res, await svc.listCampaigns(await viewerOf(req)))));

router.get(
  "/campaigns/:id",
  validateParams(IdParams, 404),
  wrap(async (req, res) => ok(res, await svc.getCampaign(await viewerOf(req), (req.Params as { id: string }).id))),
);

router.post(
  "/campaigns",
  validateBody(Body),
  wrap(async (req, res) => ok(res, { id: await svc.saveCampaign(await viewerOf(req), callerFor(req), req.Body as z.infer<typeof Body>) }, 201, "Campaign saved")),
);

router.patch(
  "/campaigns/:id",
  validateParams(IdParams, 404),
  validateBody(Body),
  wrap(async (req, res) => {
    const id = await svc.saveCampaign(await viewerOf(req), callerFor(req), { ...(req.Body as z.infer<typeof Body>), id: (req.Params as { id: string }).id });
    ok(res, { id }, 200, "Campaign saved");
  }),
);

router.delete(
  "/campaigns/:id",
  validateParams(IdParams, 404),
  wrap(async (req, res) => {
    await svc.deleteCampaign(await viewerOf(req), callerFor(req), (req.Params as { id: string }).id);
    ok(res, null, 200, "Campaign deleted");
  }),
);

const Tag = z.object({ kind: z.enum(["design", "video", "post", "request"]), id: z.uuid(), campaign: z.string().trim().min(1).max(80).nullable() });
router.put(
  "/campaign-tags",
  validateBody(Tag),
  wrap(async (req, res) => {
    const b = req.Body as z.infer<typeof Tag>;
    await svc.setCampaign(await viewerOf(req), callerFor(req), b.kind, b.id, b.campaign);
    ok(res, null, 200, "Saved");
  }),
);

export default router;
