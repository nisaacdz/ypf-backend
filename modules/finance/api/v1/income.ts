/**
 * Money in: dues, donations and shop sales (website and by hand).
 *
 *   GET  /income/members                   active members and this month's dues
 *   GET  /income/dues | /donations | /sales
 *   GET  /income/products                  what's for sale (in-person sales)
 *   POST /income/dues | /donations | /sales   record money paid by hand (step-up)
 *   POST /income/receipts/:id/void         undo one recorded by mistake (someone else, step-up)
 */
import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { actorFromRequest, getAuthState, idempotent, requestContextFrom } from "@/modules/core/public";
import { FinancePermissions as P } from "../../policies";
import { listDonations, listDues, listMembers, listProducts, listSales, recordDonation, recordDues, recordSale, voidIncome } from "../../services/income";
import { DateStr, Money, entityOf, need, ok, wrap } from "./http";

const incomeRouter = Router();
const Channel = z.enum(["MOMO", "BANK", "CASH", "CHEQUE", "PAYSTACK"]);
const Reference = z.string().trim().max(120);

incomeRouter.get("/income/members", need(P.REPORT_READ), wrap(async (req, res) => ok(res, await listMembers((await entityOf(req)).id))));
incomeRouter.get("/income/dues", need(P.REPORT_READ), wrap(async (req, res) => ok(res, await listDues((await entityOf(req)).id))));
incomeRouter.get("/income/donations", need(P.REPORT_READ), wrap(async (req, res) => ok(res, await listDonations((await entityOf(req)).id))));
incomeRouter.get("/income/sales", need(P.REPORT_READ), wrap(async (req, res) => ok(res, await listSales((await entityOf(req)).id))));
incomeRouter.get("/income/products", need(P.INCOME_RECORD), wrap(async (_req, res) => ok(res, await listProducts())));

incomeRouter.post(
  "/income/dues",
  need(P.INCOME_RECORD),
  idempotent(),
  validateBody(z.object({ memberId: z.uuid(), channel: Channel, reference: Reference, date: DateStr, note: z.string().trim().max(500).nullish() })),
  wrap(async (req, res) => ok(res, await recordDues((await entityOf(req)).id, req.Body, actorFromRequest(req), getAuthState(req)), 201, "Dues recorded")),
);

incomeRouter.post(
  "/income/donations",
  need(P.INCOME_RECORD),
  idempotent(),
  validateBody(
    z.object({
      donorType: z.enum(["INDIVIDUAL", "ORGANISATION", "ANONYMOUS"]),
      donorName: z.string().trim().max(200),
      donorEmail: z.string().trim().max(200).nullish(),
      amount: Money,
      projectId: z.uuid().nullable(),
      channel: Channel,
      reference: Reference,
      date: DateStr,
      message: z.string().trim().max(1000).nullish(),
    }),
  ),
  wrap(async (req, res) => ok(res, await recordDonation((await entityOf(req)).id, req.Body, actorFromRequest(req), getAuthState(req)), 201, "Donation recorded")),
);

incomeRouter.post(
  "/income/sales",
  need(P.INCOME_RECORD),
  idempotent(),
  validateBody(
    z.object({
      customerName: z.string().trim().max(200).nullish(),
      customerPhone: z.string().trim().max(40).nullish(),
      items: z.array(z.object({ sku: z.string().trim().min(1).max(80), variant: z.string().trim().max(40).nullable(), qty: z.number().int().min(0).max(1000) })).min(1).max(50),
      channel: Channel,
      reference: Reference,
      date: DateStr,
    }),
  ),
  wrap(async (req, res) => ok(res, await recordSale((await entityOf(req)).id, req.Body, actorFromRequest(req), getAuthState(req)), 201, "Sale recorded")),
);

incomeRouter.post(
  "/income/receipts/:id/void",
  need(P.INCOME_RECORD),
  idempotent(),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(5).max(1000) })),
  wrap(async (req, res) => {
    await voidIncome((await entityOf(req)).id, (req.Params as { id: string }).id, (req.Body as { reason: string }).reason, actorFromRequest(req), getAuthState(req), requestContextFrom(req));
    ok(res, null, 200, "Receipt voided and the books reversed");
  }),
);

export default incomeRouter;
