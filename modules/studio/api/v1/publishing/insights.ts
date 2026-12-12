import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { ok, wrap } from "../../util";
import { callerOf, readerOf } from "../../../services/publishing/access";
import { insights } from "../../../services/insights/report";
import * as Stats from "../../../services/insights/stats";
import { holds, P } from "./common";

const router = Router();
const Channel = z.object({ id: z.uuid(), platform: z.enum(["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "whatsapp"]) });
const Day = Channel.extend({ date: z.iso.date() });
const Days = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });

async function reading(req: Parameters<typeof callerOf>[0]) {
  const c = await callerOf(req);
  c.needAny([P.LIBRARY_READ, P.AUDIT_READ]);
  return { c, r: await readerOf(c.userId) };
}

router.get("/insights", validateQuery(Days), wrap(async (req, res) => {
  const { r } = await reading(req);
  ok(res, await insights(r, (req.Query as z.infer<typeof Days>).days));
}));

router.get("/posts/:id/channels/:platform/stats", validateParams(Channel), wrap(async (req, res) => {
  const { r } = await reading(req);
  const p = req.Params as z.infer<typeof Channel>;
  ok(res, await Stats.listStats(r, p.id, p.platform));
}));

router.post("/posts/:id/channels/:platform/stats", holds(P.PUBLISH), validateParams(Channel), validateBody(Stats.StatsBody), wrap(async (req, res) => {
  const c = await callerOf(req);
  const p = req.Params as z.infer<typeof Channel>;
  ok(res, await Stats.recordStats(c, await readerOf(c.userId), p.id, p.platform, req.Body as Stats.StatsInput), 201);
}));

router.delete("/posts/:id/channels/:platform/stats/:date", holds(P.PUBLISH), validateParams(Day), wrap(async (req, res) => {
  const c = await callerOf(req);
  const p = req.Params as z.infer<typeof Day>;
  await Stats.deleteStats(c, await readerOf(c.userId), p.id, p.platform, p.date);
  ok(res, null);
}));

export default router;
