/**
 * Donor funds, grant money arriving, budget moves and opening balances.
 *
 *   POST /funds                                add a fund
 *   PATCH /funds/:id                           change one
 *   POST /funds/:id/receipts                   donor money received (step-up)
 *   GET  /budget-virements?budgetId            budget moves
 *   POST /budget-virements                     ask to move money between lines
 *   POST /budget-virements/:id/decision        the Finance Director decides (step-up)
 *   POST /opening-balances                     day-one balances, sent for approval
 */
import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { actorFromRequest, getAuthState, idempotent, requestContextFrom } from "@/modules/core/public";
import { FinancePermissions as P } from "../../policies";
import { createOpeningBalances, decideVirement, listVirements, recordGrantReceipt, requestVirement, saveFund } from "../../services/funding";
import { DateStr, Money, entityOf, need, ok, wrap } from "./http";

const fundingRouter = Router();
const Id = z.object({ id: z.uuid() });

const FundBody = z.object({
  code: z.string().trim().min(2).max(20),
  name: z.string().trim().min(2).max(120),
  restriction: z.enum(["UNRESTRICTED", "TEMP_PURPOSE", "TEMP_TIME", "PERMANENT"]),
  donor: z.string().trim().max(200).nullish(),
  purpose: z.string().trim().max(500).nullish(),
  projectId: z.uuid().nullish(),
  pledged: z.string().trim().max(20).nullish(),
  startDate: DateStr.nullish(),
  endDate: DateStr.nullish(),
  active: z.boolean().optional(),
});

fundingRouter.post(
  "/funds",
  need(P.GRANT_MANAGE),
  idempotent(),
  validateBody(FundBody),
  wrap(async (req, res) => ok(res, await saveFund((await entityOf(req)).id, null, req.Body, actorFromRequest(req), requestContextFrom(req)), 201)),
);

fundingRouter.patch(
  "/funds/:id",
  need(P.GRANT_MANAGE),
  validateParams(Id),
  validateBody(FundBody),
  wrap(async (req, res) => ok(res, await saveFund((await entityOf(req)).id, (req.Params as { id: string }).id, req.Body, actorFromRequest(req), requestContextFrom(req)))),
);

fundingRouter.post(
  "/funds/:id/receipts",
  need(P.INCOME_RECORD),
  idempotent(),
  validateParams(Id),
  validateBody(z.object({ amount: Money, date: DateStr, into: z.enum(["BANK", "MOMO"]), reference: z.string().trim().min(3).max(120) })),
  wrap(async (req, res) =>
    ok(res, await recordGrantReceipt((await entityOf(req)).id, (req.Params as { id: string }).id, req.Body, actorFromRequest(req), getAuthState(req)), 201, "Money received recorded"),
  ),
);

fundingRouter.get(
  "/budget-virements",
  need(P.BUDGET_READ),
  validateQuery(z.object({ entity: z.string().optional(), budgetId: z.uuid().optional() })),
  wrap(async (req, res) => ok(res, await listVirements((await entityOf(req)).id, (req.Query as { budgetId?: string }).budgetId))),
);

fundingRouter.post(
  "/budget-virements",
  need(P.BUDGET_MANAGE),
  idempotent(),
  validateBody(z.object({ budgetId: z.uuid(), fromLineId: z.uuid(), toLineId: z.uuid(), amount: Money, reason: z.string().trim().min(5).max(1000) })),
  wrap(async (req, res) => ok(res, await requestVirement((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 201, "Sent to the Finance Director")),
);

fundingRouter.post(
  "/budget-virements/:id/decision",
  need(P.BUDGET_MOVE_APPROVE),
  idempotent(),
  validateParams(Id),
  validateBody(z.object({ decision: z.enum(["APPROVE", "REJECT"]), comment: z.string().trim().max(1000).optional() })),
  wrap(async (req, res) => {
    const b = req.Body as { decision: "APPROVE" | "REJECT"; comment?: string };
    const v = await decideVirement((await entityOf(req)).id, (req.Params as { id: string }).id, b.decision, b.comment ?? "", actorFromRequest(req), getAuthState(req), requestContextFrom(req));
    ok(res, v, 200, b.decision === "APPROVE" ? "Budget move approved" : "Budget move declined");
  }),
);

fundingRouter.post(
  "/opening-balances",
  need(P.JOURNAL_CREATE),
  idempotent(),
  validateBody(
    z.object({
      date: DateStr,
      lines: z.array(z.object({ accountId: z.uuid(), amount: z.string().trim().max(20) })).min(1).max(200),
      restricted: z.string().trim().max(20).nullish(),
      restrictedFundId: z.uuid().nullish(),
    }),
  ),
  wrap(async (req, res) => ok(res, await createOpeningBalances((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 201, "Sent to the Finance Director for approval")),
);

export default fundingRouter;
