/**
 * /api/v1/hr payroll, pay items, staff loans (mounted from ./index.ts).
 * Two-step sign-in; who may do what is decided in services/payroll.ts.
 *
 *   GET  /hr/pay-runs | /hr/pay-runs/:id
 *   POST /hr/pay-runs/:id/calculate
 *   POST /hr/pay-runs/:id/findings/:findingId   { outcome, note }
 *   POST /hr/pay-runs/:id/hr-approve | approve  (PIN)
 *   POST /hr/pay-runs/:id/paid                  { reference }: YPF Finance's payment reference
 *   GET  /hr/pay-runs/:id/statutory | cost-allocation
 *   POST /hr/pay-runs/:id/post                  cost journal into YPF Finance
 *   GET  /hr/payslips/mine | /hr/payslips/:id | /hr/employees/:id/payslips
 *   GET  /hr/pay-items | POST /hr/pay-items | POST /hr/pay-items/:id/decide (PIN)
 *   GET  /hr/loans ?scope | GET /hr/loans/limits | POST /hr/loans
 *   POST /hr/loans/:id/decide (PIN) | POST /hr/loans/:id/paid { reference }
 *   GET  /hr/leave-liability | /hr/payroll-config | /hr/payroll-tasks
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, getAuthState, requestContextFrom } from "@/modules/core/public";
import { needStaff, viewerFor } from "../../services/records";
import * as PR from "../../services/payroll";

const payrollRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) => {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);
};

const PATHS = /^\/(pay-runs|payslips|pay-items|loans|leave-liability|payroll-config|payroll-tasks|employees\/[0-9a-f-]{36}\/payslips)(\/|$)/;
payrollRouter.use((req, _res, next) => {
  if (!PATHS.test(req.path)) return next();
  if (getAuthState(req).aal < 2) return next(new ApiError("Sign in with two-step verification to use YPF People", 403, "MFA_REQUIRED"));
  next();
});

const viewer = (req: Request) => viewerFor(req.User!.constituentId, req.User!.roles);
const ctx = (req: Request) => ({ actor: actorFromRequest(req), auth: getAuthState(req), request: requestContextFrom(req) });
const Id = z.object({ id: z.uuid() });
const id = (req: Request) => req.params.id as string;
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM");
const Decide = z.object({ decision: z.enum(["APPROVE", "REJECT"]), note: z.string().max(1000).default(""), comment: z.string().max(1000).optional() });
const Reference = z.object({ reference: z.string().max(80) });

// ─── Pay runs ───────────────────────────────────────────────────────────────

payrollRouter.get("/pay-runs", wrap(async (req, res) => ok(res, await PR.payRuns(await viewer(req)))));
payrollRouter.get("/pay-runs/:id", validateParams(Id, 404), wrap(async (req, res) => ok(res, await PR.payRun(await viewer(req), id(req)))));
payrollRouter.post(
  "/pay-runs/:id/calculate",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await PR.calculateRun(await viewer(req), id(req), c.actor, c.request), 200, "Calculated");
  }),
);
payrollRouter.post(
  "/pay-runs/:id/findings/:findingId",
  validateParams(z.object({ id: z.uuid(), findingId: z.string().max(120) }), 404),
  validateBody(z.object({ outcome: z.enum(["ACCEPTED", "FIXED"]), note: z.string().max(1000) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await PR.resolveFinding(await viewer(req), id(req), req.params.findingId as string, req.Body.outcome, req.Body.note, c.actor, c.request);
    ok(res, null, 200, "Resolved");
  }),
);
payrollRouter.post(
  "/pay-runs/:id/hr-approve",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    await PR.hrApproveRun(await viewer(req), id(req), c.actor, c.auth, c.request);
    ok(res, null, 200, "Approved");
  }),
);
payrollRouter.post(
  "/pay-runs/:id/approve",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    await PR.approveRun(await viewer(req), id(req), c.actor, c.auth, c.request);
    ok(res, null, 200, "Approved");
  }),
);
payrollRouter.post(
  "/pay-runs/:id/paid",
  validateParams(Id, 404),
  validateBody(Reference),
  wrap(async (req, res) => {
    const c = ctx(req);
    await PR.recordRunPaid(await viewer(req), id(req), req.Body.reference, c.actor, c.request);
    ok(res, null, 200, "Payment recorded");
  }),
);
payrollRouter.get("/pay-runs/:id/statutory", validateParams(Id, 404), wrap(async (req, res) => ok(res, await PR.statutory(await viewer(req), id(req)))));
payrollRouter.get("/pay-runs/:id/cost-allocation", validateParams(Id, 404), wrap(async (req, res) => ok(res, await PR.costAllocation(await viewer(req), id(req)))));
payrollRouter.post(
  "/pay-runs/:id/post",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, { ref: await PR.postToFinance(await viewer(req), id(req), c.actor, c.request) }, 200, "Posted to YPF Finance");
  }),
);

// ─── Payslips ───────────────────────────────────────────────────────────────

payrollRouter.get("/payslips/mine", wrap(async (req, res) => ok(res, await PR.myPayslips(await viewer(req)))));
payrollRouter.get(
  "/payslips/:id",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await PR.payslip(await viewer(req), id(req), c.actor, c.request));
  }),
);
payrollRouter.get(
  "/employees/:id/payslips",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const v = await viewer(req);
    needStaff(v);
    ok(res, v.pay || v.employeeId === id(req) ? await PR.employeePayslips(id(req)) : []);
  }),
);

// ─── Pay items ──────────────────────────────────────────────────────────────

payrollRouter.get("/pay-items", wrap(async (req, res) => ok(res, await PR.payItems(await viewer(req)))));
payrollRouter.post(
  "/pay-items",
  validateBody(
    z.object({
      employeeId: z.uuid(),
      kind: z.enum(["BONUS", "OVERTIME", "ARREARS", "ONE_OFF_ALLOWANCE", "DEDUCTION", "ADVANCE_RECOVERY"]),
      description: z.string().max(300),
      amount: z.string().max(20).default(""),
      hours: z.number().min(0).max(80).nullable().default(null),
      period,
      until: period.nullable().default(null),
    }),
  ),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await PR.addPayItem(await viewer(req), req.Body, c.actor, c.request), 201, "Sent for approval");
  }),
);
payrollRouter.post(
  "/pay-items/:id/decide",
  validateParams(Id, 404),
  validateBody(Decide),
  wrap(async (req, res) => {
    const c = ctx(req);
    await PR.decidePayItem(await viewer(req), id(req), req.Body.decision, req.Body.comment ?? req.Body.note, c.actor, c.auth, c.request);
    ok(res, null, 200, "Done");
  }),
);

// ─── Loans ──────────────────────────────────────────────────────────────────

payrollRouter.get("/loans/limits", wrap(async (req, res) => ok(res, await PR.loanLimits(await viewer(req)))));
payrollRouter.get("/loans", wrap(async (req, res) => ok(res, await PR.loans(await viewer(req), req.query.scope === "all" ? "all" : "mine"))));
payrollRouter.post(
  "/loans",
  validateBody(z.object({ type: z.enum(["SALARY_ADVANCE", "STAFF_LOAN"]), amount: z.string().max(20), months: z.number().int().min(1).max(12).default(1), reason: z.string().max(500) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await PR.applyLoan(await viewer(req), req.Body, c.actor, c.request), 201, "Sent for approval");
  }),
);
payrollRouter.post(
  "/loans/:id/decide",
  validateParams(Id, 404),
  validateBody(Decide),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await PR.decideLoan(await viewer(req), id(req), req.Body.decision, req.Body.comment ?? req.Body.note, c.actor, c.auth, c.request));
  }),
);
payrollRouter.post(
  "/loans/:id/paid",
  validateParams(Id, 404),
  validateBody(Reference),
  wrap(async (req, res) => {
    const c = ctx(req);
    await PR.recordLoanPaid(await viewer(req), id(req), req.Body.reference, c.actor, c.request);
    ok(res, null, 200, "Payout recorded");
  }),
);

// ─── Reports and settings ───────────────────────────────────────────────────

payrollRouter.get("/leave-liability", wrap(async (req, res) => ok(res, await PR.leaveLiability(await viewer(req)))));
payrollRouter.get("/payroll-config", wrap(async (req, res) => ok(res, await PR.payrollConfig(await viewer(req)))));
payrollRouter.get("/payroll-tasks", wrap(async (req, res) => ok(res, await PR.payrollTasks(await viewer(req)))));

export default payrollRouter;
