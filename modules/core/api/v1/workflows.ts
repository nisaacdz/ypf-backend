/**
 * /api/v1/core/workflows/*: approval policies (DoA), my approval tasks,
 * request details, withdrawals and out-of-office delegations.
 *
 * Approve/reject/return decisions are made through each module's own route
 * (e.g. POST /finance/payment-vouchers/:id/approve), because only the
 * module can supply the record's current facts to `decide()`.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, requestContextFrom } from "../../actor";
import { idempotent } from "../../idempotency/middleware";
import { getAuthState } from "../../identity/sessions";
import { CorePermissions } from "../../policy/corePolicies";
import { checkPermission, requirePermission } from "../../policy/middleware";
import { createDelegation, listMyDelegations, revokeDelegation } from "../../workflow/delegations";
import { canViewInstance, cancelApproval, getInstanceDetail, listMyTasks } from "../../workflow/engine";
import { activatePolicy, createPolicyDraft, listPolicies } from "../../workflow/policies";
import { getWorkflow, listWorkflows } from "../../workflow/registry";

const workflowsRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) =>
  res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);

// ─── Approval policies ──────────────────────────────────────────────────────

workflowsRouter.get(
  "/workflows/types",
  requirePermission(CorePermissions.APPROVAL_POLICY_READ),
  wrap(async (_req, res) => ok(res, listWorkflows())),
);

workflowsRouter.get(
  "/workflows/policies",
  requirePermission(CorePermissions.APPROVAL_POLICY_READ),
  validateQuery(z.object({ docType: z.string().max(80).optional() })),
  wrap(async (req, res) => ok(res, await listPolicies((req.Query as { docType?: string }).docType))),
);

workflowsRouter.post(
  "/workflows/policies",
  requirePermission(CorePermissions.APPROVAL_POLICY_MANAGE),
  idempotent(),
  validateBody(
    z.object({
      docType: z.string().min(3).max(80),
      rules: z.unknown(),
      note: z.string().trim().max(500).optional(),
    }),
  ),
  wrap(async (req, res) => {
    const row = await createPolicyDraft(req.Body as { docType: string; rules: unknown; note?: string }, actorFromRequest(req), requestContextFrom(req));
    ok(res, row, 201, "Draft saved. Someone else with approval-policy rights must activate it.");
  }),
);

workflowsRouter.post(
  "/workflows/policies/:id/activate",
  requirePermission(CorePermissions.APPROVAL_POLICY_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    const row = await activatePolicy((req.Params as { id: string }).id, actorFromRequest(req), requestContextFrom(req));
    ok(res, row, 200, `Version ${row.version} is now active. Requests already in progress keep their original rules.`);
  }),
);

// ─── Tasks and requests ─────────────────────────────────────────────────────

workflowsRouter.get(
  "/workflows/tasks",
  wrap(async (req, res) => {
    const tasks = await listMyTasks(actorFromRequest(req));
    ok(
      res,
      tasks.map((t) => ({
        instanceId: t.instance.id,
        docType: t.instance.docType,
        resourceType: t.instance.resourceType,
        resourceId: t.instance.resourceId,
        amount: (t.instance.facts as { amount?: unknown }).amount ?? null,
        submittedBy: t.instance.submittedBy,
        submittedAt: t.instance.submittedAt,
        step: { id: t.step.id, name: t.step.name, dueAt: t.step.dueAt, overdue: !!t.step.escalatedAt },
        onBehalfOf: t.onBehalfOf,
      })),
    );
  }),
);

workflowsRouter.get(
  "/workflows/instances/:id",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    const detail = await getInstanceDetail((req.Params as { id: string }).id);
    if (!detail) throw new ApiError("Approval request not found", 404);
    const allowed =
      (await canViewInstance(detail, actorFromRequest(req))) ||
      (await checkPermission(req, CorePermissions.WORKFLOW_READ_ALL)).allowed;
    if (!allowed) throw new ApiError("Approval request not found", 404); // don't reveal existence
    ok(res, detail);
  }),
);

workflowsRouter.post(
  "/workflows/instances/:id/cancel",
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    const detail = await getInstanceDetail((req.Params as { id: string }).id);
    const def = detail ? getWorkflow(detail.instance.docType) : undefined;
    if (def?.withdrawInModule) {
      throw new ApiError(`Withdraw this ${def.label.toLowerCase()} from ${def.module} so the document is withdrawn with it.`, 409, "WITHDRAW_IN_MODULE");
    }
    const row = await cancelApproval(
      (req.Params as { id: string }).id,
      (req.Body as { reason: string }).reason,
      actorFromRequest(req),
      requestContextFrom(req),
    );
    ok(res, row, 200, "Request withdrawn");
  }),
);

// ─── Delegations ────────────────────────────────────────────────────────────

workflowsRouter.get(
  "/workflows/delegations",
  wrap(async (req, res) => ok(res, await listMyDelegations(req.User!.constituentId))),
);

workflowsRouter.post(
  "/workflows/delegations",
  validateBody(
    z.object({
      delegateId: z.uuid(),
      permission: z.string().min(5).max(120).nullish(),
      validFrom: z.coerce.date().optional(),
      validUntil: z.coerce.date(),
      reason: z.string().trim().min(3).max(500),
    }),
  ),
  wrap(async (req, res) => {
    // Handing your approval authority to someone else needs an MFA-verified session.
    if (getAuthState(req).aal < 2) {
      throw new ApiError("This needs two-step sign-in. Verify with your authenticator app to continue.", 403, "MFA_REQUIRED");
    }
    const b = req.Body as { delegateId: string; permission?: string | null; validFrom?: Date; validUntil: Date; reason: string };
    const row = await createDelegation(b, actorFromRequest(req), requestContextFrom(req));
    ok(res, row, 201, "Delegation set up");
  }),
);

workflowsRouter.post(
  "/workflows/delegations/:id/revoke",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await revokeDelegation((req.Params as { id: string }).id, actorFromRequest(req), requestContextFrom(req));
    ok(res, null, 200, "Delegation ended");
  }),
);

export default workflowsRouter;
