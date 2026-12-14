/**
 * Posture and the board summary.
 *
 *   GET  /pulse/posture/facts                        facts measured by every area, each labelled with where it came from (pulse.health.read)
 *   GET  /pulse/integrations                     what is connected and how to connect the rest (no secrets)
 *   GET  /pulse/summaries                        published months; the team also gets this month's draft (pulse.summary.read)
 *   POST /pulse/summaries/:month/draft           { useAi? } work the numbers out again and write the words (the team)
 *   POST /pulse/summaries/:month/publish         { text } the lead publishes; afterwards it can't be changed (pulse.summary.publish)
 */
import { Router } from "express";
import { z } from "zod";
import { idempotent, requirePermission } from "@/modules/core/public";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { PulsePermissions } from "../../../policies";
import { collectPosture } from "../../../services/postureHub";
import "../../../services/respond/incidents/posture";
import { integrations } from "../../../services/respond/integrations";
import { draftSummary, listSummaries, publishSummary } from "../../../services/respond/summary/store";
import { ok, wrap } from "../../util";
import { callerFor, requireAal2, viewerOf } from "./common";

const router = Router();
const Month = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM") });

router.get("/posture/facts", requirePermission(PulsePermissions.HEALTH_READ), wrap(async (_req, res) => { res.setHeader("Cache-Control", "no-store"); ok(res, await collectPosture()); }));
router.get("/integrations", requirePermission(PulsePermissions.HEALTH_READ), wrap(async (_req, res) => ok(res, await integrations())));
router.get("/summaries", requireAal2, wrap(async (req, res) => { res.setHeader("Cache-Control", "no-store"); ok(res, await listSummaries(await viewerOf(req))); }));
router.post("/summaries/:month/draft", requireAal2, validateParams(Month), validateBody(z.object({ useAi: z.boolean().default(false) })), wrap(async (req, res) => {
  ok(res, await draftSummary(callerFor(req), await viewerOf(req), (req.Params as { month: string }).month, (req.Body as { useAi: boolean }).useAi));
}));
router.post("/summaries/:month/publish", requirePermission(PulsePermissions.SUMMARY_PUBLISH), idempotent({ required: false }), validateParams(Month), validateBody(z.object({ text: z.string().trim().min(1).max(6000) })), wrap(async (req, res) => {
  ok(res, await publishSummary(callerFor(req), await viewerOf(req), (req.Params as { month: string }).month, (req.Body as { text: string }).text), 200, "Published");
}));

export default router;
