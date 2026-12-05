/**
 * Reports for the committee, the board and the auditors.
 *
 *   GET /reports/dashboard                    totals for the home screen
 *   GET /reports/statements?from&to           activities, position, cash flow
 *   GET /reports/monthly-summary?month        the committee's month on a page
 *   GET /reports/monthly-trend?months         month by month, for charts
 *   GET /reports/programme-spending?from&to   spending by programme vs budget
 *   GET /reports/tax?from&to                  withholding tax held and paid
 *   GET /reports/funds                        received, spent, committed, left per fund
 */
import { Router } from "express";
import { z } from "zod";
import { validateQuery } from "@/shared/middlewares/validate";
import { FinancePermissions as P } from "../../policies";
import { dashboard, fundSummaries, monthlySummary, monthlyTrend, programmeSpending, statements, taxReport } from "../../services/statements";
import { DateStr, entityOf, need, ok, wrap } from "./http";

const reportsRouter = Router();
const Range = z.object({ entity: z.string().optional(), from: DateStr, to: DateStr });
type R = { from: string; to: string };

reportsRouter.get("/reports/dashboard", need(P.REPORT_READ), wrap(async (req, res) => ok(res, await dashboard((await entityOf(req)).id))));

reportsRouter.get(
  "/reports/statements",
  need(P.REPORT_READ),
  validateQuery(Range),
  wrap(async (req, res) => {
    const q = req.Query as R;
    ok(res, await statements((await entityOf(req)).id, q.from, q.to));
  }),
);

reportsRouter.get(
  "/reports/monthly-summary",
  need(P.REPORT_READ),
  validateQuery(z.object({ entity: z.string().optional(), month: z.string().regex(/^\d{4}-\d{2}$/, "Month must be YYYY-MM") })),
  wrap(async (req, res) => ok(res, await monthlySummary((await entityOf(req)).id, (req.Query as { month: string }).month))),
);

reportsRouter.get(
  "/reports/monthly-trend",
  need(P.REPORT_READ),
  validateQuery(z.object({ entity: z.string().optional(), months: z.coerce.number().int().min(1).max(36).optional() })),
  wrap(async (req, res) => ok(res, await monthlyTrend((await entityOf(req)).id, (req.Query as { months?: number }).months ?? 12))),
);

reportsRouter.get(
  "/reports/programme-spending",
  need(P.REPORT_READ),
  validateQuery(Range),
  wrap(async (req, res) => {
    const q = req.Query as R;
    ok(res, await programmeSpending((await entityOf(req)).id, q.from, q.to));
  }),
);

reportsRouter.get(
  "/reports/tax",
  need(P.REPORT_READ),
  validateQuery(Range),
  wrap(async (req, res) => {
    const q = req.Query as R;
    ok(res, await taxReport((await entityOf(req)).id, q.from, q.to));
  }),
);

reportsRouter.get("/reports/funds", need(P.REPORT_READ), wrap(async (req, res) => ok(res, await fundSummaries((await entityOf(req)).id))));

export default reportsRouter;
