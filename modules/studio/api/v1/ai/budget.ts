/**
 * /api/v1/studio/ai: the AI budget.
 *
 *   GET  /ai/usage                        this month's spend, limits, prices, and (for oversight) everyone's use
 *   GET  /ai/prices                       the price of each AI action now
 *   PUT  /ai/budget                       { cap, perUser, reason, prices? }       (studio.ai.budget, fresh step-up)
 *   PUT  /ai/people/:userId/limit         { limit: "250.00" | null, reason }      (studio.ai.budget, fresh step-up)
 *   PUT  /ai/prices                       { prices, reason }                      (studio.ai.budget, fresh step-up)
 *   GET  /ai/spend-summary?month=YYYY-MM  the figures Finance receives            (studio.audit.read)
 */
import { Router } from "express";
import { z } from "zod";
import { idempotent, requirePermission } from "@/modules/core/public";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { StudioPermissions as P } from "../../../policies";
import { aiUsage, setBudget, setPersonLimit, setPrices } from "../../../services/ai/admin";
import { monthOf, priceList } from "../../../services/ai/budget";
import { spendSummary } from "../../../services/ai/report";
import "../../../services/ai/dashboardPart";
import { callerOf, ok, wrap } from "../../util";
import { STUDIO_PEOPLE, holdsAny, needAny } from "./access";

const router = Router();

const Money = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, "Enter amounts like 1500.00");
const Prices = z.record(z.string().max(40), z.string().max(12));
const Reason = z.string().max(500);

router.get(
  "/ai/usage",
  wrap(async (req, res) => {
    await needAny(req, STUDIO_PEOPLE);
    const org = (await holdsAny(req, [P.AUDIT_READ])).ok;
    ok(res, await aiUsage(callerOf(req).constituentId, org));
  }),
);

router.get(
  "/ai/prices",
  wrap(async (req, res) => {
    await needAny(req, STUDIO_PEOPLE);
    ok(res, await priceList());
  }),
);

router.put(
  "/ai/budget",
  requirePermission(P.AI_BUDGET),
  idempotent({ required: false }),
  validateBody(z.object({ cap: Money, perUser: Money, reason: Reason, prices: Prices.optional() })),
  wrap(async (req, res) => {
    const c = callerOf(req);
    const b = req.Body as { cap: string; perUser: string; reason: string; prices?: Record<string, string> };
    await setBudget({ actor: c.actor, request: c.request }, b);
    ok(res, { month: monthOf() }, 200, "Budget saved");
  }),
);

router.put(
  "/ai/people/:userId/limit",
  requirePermission(P.AI_BUDGET),
  idempotent({ required: false }),
  validateParams(z.object({ userId: z.uuid() }), 404),
  validateBody(z.object({ limit: Money.nullable(), reason: Reason })),
  wrap(async (req, res) => {
    const c = callerOf(req);
    const b = req.Body as { limit: string | null; reason: string };
    await setPersonLimit({ actor: c.actor, request: c.request }, req.params.userId as string, b.limit, b.reason);
    ok(res, null, 200, "Limit saved");
  }),
);

router.put(
  "/ai/prices",
  requirePermission(P.AI_BUDGET),
  idempotent({ required: false }),
  validateBody(z.object({ prices: Prices, reason: Reason })),
  wrap(async (req, res) => {
    const c = callerOf(req);
    const b = req.Body as { prices: Record<string, string>; reason: string };
    await setPrices({ actor: c.actor, request: c.request }, b.prices, b.reason);
    ok(res, await priceList(), 200, "Prices saved");
  }),
);

router.get(
  "/ai/spend-summary",
  requirePermission(P.AUDIT_READ),
  validateQuery(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use a month like 2026-12").optional() })),
  wrap(async (req, res) => {
    ok(res, await spendSummary((req.Query as { month?: string }).month ?? monthOf()));
  }),
);

export default router;
