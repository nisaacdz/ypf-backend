/**
 * Bank work: moving money between our own accounts, bank charges and
 * interest, paying withholding tax to GRA, banking collected cash, and
 * reconciling statements.
 *
 *   POST /bank/transfers                    Paystack ↔ bank ↔ MoMo (step-up)
 *   POST /bank/items                        a charge or interest the statement shows
 *   POST /bank/wht-remittances              WHT paid to GRA (step-up)
 *   GET  /bank/awaiting-deposit             cash and cheques not banked yet
 *   POST /bank/deposits                     bank them
 *   POST /bank/statements/match             suggest matches for statement lines
 *   GET  /bank/reconciliations              past reconciliations
 *   POST /bank/reconciliations              save one (prepared)
 *   POST /bank/reconciliations/:id/review   a second person signs it off (step-up)
 */
import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { actorFromRequest, getAuthState, idempotent, requestContextFrom } from "@/modules/core/public";
import { FinancePermissions as P } from "../../policies";
import {
  cashAwaitingDeposit,
  depositCash,
  listReconciliations,
  matchStatement,
  recordBankItem,
  remitWithholdingTax,
  reviewReconciliation,
  saveReconciliation,
  transferFunds,
} from "../../services/bank";
import { DateStr, Money, entityOf, need, ok, wrap } from "./http";

const bankRouter = Router();
const Place = z.enum(["PAYSTACK", "BANK", "MOMO"]);
const Signed = z.string().regex(/^-?\d{1,15}(\.\d{1,2})?$/, "Amounts are decimal strings, e.g. -12.50");
const StatementLine = z.object({ date: DateStr, description: z.string().trim().max(300), amount: Signed });

bankRouter.post(
  "/bank/transfers",
  need(P.CASH_TRANSFER),
  idempotent(),
  validateBody(z.object({ from: Place, to: Place, amount: Money, fee: Money.nullish(), date: DateStr, reference: z.string().trim().min(3).max(120) })),
  wrap(async (req, res) => ok(res, await transferFunds((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 201, "Transfer recorded")),
);

bankRouter.post(
  "/bank/items",
  need(P.BANK_RECORD),
  idempotent(),
  validateBody(z.object({ place: Place, kind: z.enum(["CHARGE", "INTEREST"]), amount: Money, date: DateStr, description: z.string().trim().max(200).nullish() })),
  wrap(async (req, res) => ok(res, await recordBankItem((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 201, "Recorded")),
);

bankRouter.post(
  "/bank/wht-remittances",
  need(P.CASH_TRANSFER),
  idempotent(),
  validateBody(z.object({ amount: Money, date: DateStr, from: z.enum(["BANK", "MOMO"]), reference: z.string().trim().min(3).max(120), period: z.string().trim().min(3).max(40) })),
  wrap(async (req, res) => ok(res, await remitWithholdingTax((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 201, "Payment to GRA recorded")),
);

bankRouter.get("/bank/awaiting-deposit", need(P.REPORT_READ), wrap(async (req, res) => ok(res, await cashAwaitingDeposit((await entityOf(req)).id))));

bankRouter.post(
  "/bank/deposits",
  need(P.BANK_RECORD),
  idempotent(),
  validateBody(z.object({ amount: Money, date: DateStr, into: z.enum(["BANK", "MOMO"]), reference: z.string().trim().min(3).max(120) })),
  wrap(async (req, res) => ok(res, await depositCash((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 201, "Deposit recorded")),
);

bankRouter.post(
  "/bank/statements/match",
  need(P.BANK_RECORD),
  validateBody(z.object({ place: Place, lines: z.array(StatementLine).min(1).max(2000) })),
  wrap(async (req, res) => {
    const b = req.Body as { place: "PAYSTACK" | "BANK" | "MOMO"; lines: { date: string; description: string; amount: string }[] };
    ok(res, await matchStatement((await entityOf(req)).id, b.place, b.lines));
  }),
);

bankRouter.get("/bank/reconciliations", need(P.REPORT_READ), wrap(async (req, res) => ok(res, await listReconciliations((await entityOf(req)).id))));

bankRouter.post(
  "/bank/reconciliations",
  need(P.BANK_RECORD),
  idempotent(),
  validateBody(
    z.object({
      place: Place,
      statementDate: DateStr,
      statementBalance: Signed,
      matchedKeys: z.array(z.uuid()).max(5000),
      unexplained: z.array(StatementLine).max(2000),
      notOnStatement: z.number().int().min(0),
      note: z.string().trim().max(1000).nullish(),
    }),
  ),
  wrap(async (req, res) => ok(res, await saveReconciliation((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 201, "Reconciliation saved; someone else must sign it off")),
);

bankRouter.post(
  "/bank/reconciliations/:id/review",
  need(P.BANK_REVIEW),
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) =>
    ok(res, await reviewReconciliation((req.Params as { id: string }).id, (await entityOf(req)).id, actorFromRequest(req), getAuthState(req), requestContextFrom(req)), 200, "Signed off"),
  ),
);

export default bankRouter;
