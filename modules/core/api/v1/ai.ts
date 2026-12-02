/**
 * /api/v1/core/ai/*: AI availability, feature switches, usage reports and
 * answer feedback (thumbs up/down feeds the review queue and evals).
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import variables from "@/configs/env";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import type { ApiResponse } from "@/shared/types";
import { actorFromRequest, requestContextFrom } from "../../actor";
import { aiUsageSummary, getAiProvider, isAiFeatureEnabled, recordAiFeedback, setAiFeatureEnabled } from "../../ai/gateway";
import { listAiFeatures } from "../../ai/registry";
import { CorePermissions } from "../../policy/corePolicies";
import { requirePermission } from "../../policy/middleware";

const aiRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) =>
  res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);

/** Whether AI can be used at all, and which features are on (for showing/hiding UI). */
aiRouter.get(
  "/ai/status",
  wrap(async (_req, res) => {
    const features = await Promise.all(
      listAiFeatures().map(async (f) => ({ key: f.key, enabled: await isAiFeatureEnabled(f.key) })),
    );
    ok(res, {
      available: variables.services.ai.enabled && getAiProvider().isConfigured(),
      features,
    });
  }),
);

aiRouter.get(
  "/ai/features",
  requirePermission(CorePermissions.AI_MANAGE),
  wrap(async (_req, res) => {
    const rows = await Promise.all(
      listAiFeatures().map(async (f) => ({ ...f, enabled: await isAiFeatureEnabled(f.key) })),
    );
    ok(res, rows);
  }),
);

aiRouter.put(
  "/ai/features/:key",
  requirePermission(CorePermissions.AI_MANAGE),
  validateParams(z.object({ key: z.string().min(3).max(80) })),
  validateBody(z.object({ enabled: z.boolean(), reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    const { key } = req.Params as { key: string };
    const { enabled, reason } = req.Body as { enabled: boolean; reason: string };
    await setAiFeatureEnabled(key, enabled, reason, actorFromRequest(req), requestContextFrom(req));
    ok(res, { key, enabled }, 200, enabled ? "AI feature switched on" : "AI feature switched off");
  }),
);

aiRouter.get(
  "/ai/usage",
  requirePermission(CorePermissions.AI_MANAGE),
  validateQuery(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) })),
  wrap(async (req, res) => ok(res, await aiUsageSummary((req.Query as { days: number }).days))),
);

aiRouter.post(
  "/ai/interactions/:id/feedback",
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ rating: z.union([z.literal(1), z.literal(-1)]), comment: z.string().trim().max(2000).optional() })),
  wrap(async (req, res) => {
    const b = req.Body as { rating: 1 | -1; comment?: string };
    await recordAiFeedback((req.Params as { id: string }).id, req.User!.constituentId, b.rating, b.comment);
    ok(res, null, 200, "Thanks for the feedback");
  }),
);

export default aiRouter;
