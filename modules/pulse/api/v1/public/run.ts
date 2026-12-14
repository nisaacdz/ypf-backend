/**
 * The run area's public routes (mounted by ../public.ts at /api/v1/pulse-public). Each returns the least it can.
 *
 *   GET  /pulse-public/status[?app=Finance]   component states, people-written updates on public posts, planned maintenance.
 *                                             No addresses, versions, errors or secrets. Apps read it to show their banner.
 *   POST /pulse-public/checkin/:key           a scheduled job says it ran. Header `x-checkin-secret`; body { ok?, data? }.
 *   POST /pulse-public/deploys                CI says a release went out. Signed: see services/run/deploys.ts.
 */
import { Router } from "express";
import { z } from "zod";
import { rateLimit } from "@/shared/middlewares/rateLimit";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { checkin, CheckinBody } from "../../../services/run/heartbeats";
import { ingestDeploy } from "../../../services/run/deploys";
import { publicStatus } from "../../../services/run/status";
import { ApiError } from "@/shared/types";
import { ok, wrap } from "../../util";

const router = Router();

router.get("/status", rateLimit({ windowMs: 60_000, maxRequests: 120 }), wrap(async (req, res) => {
  const app = typeof req.query.app === "string" && /^[A-Za-z]{2,12}$/.test(req.query.app) ? req.query.app : undefined;
  res.setHeader("Cache-Control", "public, max-age=15");
  ok(res, await publicStatus({ app }));
}));

router.post("/checkin/:key", rateLimit({ windowMs: 60_000, maxRequests: 30 }), validateParams(z.object({ key: z.string().regex(/^[a-z0-9][a-z0-9:._-]{1,80}$/i) }), 404), validateBody(CheckinBody), wrap(async (req, res) => {
  const secret = req.get("x-checkin-secret");
  if (!secret) throw new ApiError("Not allowed.", 401, "BAD_SECRET");
  await checkin((req.Params as { key: string }).key, secret, req.Body as z.infer<typeof CheckinBody>);
  ok(res, null, 200, "Thanks");
}));

router.post("/deploys", rateLimit({ windowMs: 60_000, maxRequests: 30 }), wrap(async (req, res) => {
  const r = await ingestDeploy({ raw: req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {})), body: req.body, timestamp: req.get("x-pulse-timestamp"), signature: req.get("x-pulse-signature"), ip: req.ip });
  ok(res, r, r.recorded ? 201 : 200);
}));

export default router;
