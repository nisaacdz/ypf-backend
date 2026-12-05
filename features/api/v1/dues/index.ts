import { Request, Response, NextFunction, Router } from "express";
import { authenticate, authorize } from "@/shared/middlewares/auth";
import {
  validateBody,
  validateQuery,
  validateParams,
} from "@/shared/middlewares/validate";
import {
  InitiateDuesPaymentSchema,
  GetMemberDuesPaymentsQuerySchema,
  GetDuesQuerySchema,
  RecordOfflineDuesPaymentSchema,
  SetDuesPolicySchema,
  DuesDebtorsQuerySchema,
  TriggerDuesReminderSchema,
} from "./schemas";
import * as duesHandler from "./duesHandler";
import * as duesService from "@/shared/services/duesService";
import {
  canAccessFinance,
  canManageFinance,
} from "@/shared/services/workspaceAccessService";
import { Visitors } from "@/configs/authorizer";
import { ADMIN } from "@/configs/authorizer/roles";
import z from "zod";
import { ApiError } from "@/shared/types";
import { actorFromRequest, getAuthState, requestContextFrom } from "@/modules/core/public";
import {
  cancelDuesPolicyRequest,
  decideDuesPolicyRequest,
  listDuesPolicyRequests,
  requestDuesPolicyChange,
  setDuesPolicyDirectly,
} from "@/shared/services/duesPolicyRequestService";

const duesRouter = Router();

duesRouter.get(
  "/",
  authenticate,
  validateQuery(GetDuesQuerySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await duesHandler.getAvailableDues(req.Query);
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

duesRouter.get(
  "/:duesId/status",
  authenticate,
  validateParams(z.object({ duesId: z.string().uuid() })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const member = await duesService.getOrCreateActiveMember(
        req.User!.constituentId,
      );

      const response = await duesHandler.getMemberDuesStatus(
        member.id,
        req.Params.duesId,
      );
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

// Aggregate "am I paid up?" view used by the dashboard KPI. Cross-references
// every global Dues bill with this member's COMPLETED payments so the UI
// can distinguish "never billed" (new member) from "fully paid" (real
// member, all caught up). The previous KPI looked only at pending
// payments and labelled brand-new members as "Paid" even though they'd
// never paid anything.
duesRouter.get(
  "/me/summary",
  authenticate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const member = await duesService.getOrCreateActiveMember(
        req.User!.constituentId,
      );
      const summary = await duesService.getMemberDuesSummary(member.id);
      res.status(200).json(summary);
    } catch (error) {
      next(error);
    }
  },
);

duesRouter.get(
  "/payments",
  authenticate,
  validateQuery(GetMemberDuesPaymentsQuerySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const member = await duesService.getOrCreateActiveMember(
        req.User!.constituentId,
      );

      const response = await duesHandler.getMemberDuesPayments(
        member.id,
        req.Query,
      );
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

duesRouter.post(
  "/pay",
  authenticate,
  validateBody(InitiateDuesPaymentSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      // No route-level profile guard — the service throws a clearer
      // "You must be an active member to pay dues" 403 when getActiveMember
      // returns null.
      const response = await duesHandler.initiateDuesPayment(
        req.Body,
        req.User!,
      );
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

// ---------------------------------------------------------------------------
// Super-admin: configure the monthly dues policy
// ---------------------------------------------------------------------------

duesRouter.get(
  "/policy",
  authenticate,
  authorize(canAccessFinance),
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await duesHandler.getDuesPolicy();
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

const isSuperAdmin = Visitors.hasRole(ADMIN.SUPER);

/** Super admin decisions on the dues amount need a two-step signed-in session. */
function requireVerifiedSession(req: Request) {
  if (getAuthState(req).aal < 2) {
    throw new ApiError("This needs two-step sign-in. Verify with your authenticator app to continue.", 403, "MFA_REQUIRED");
  }
}

// The super admin sets the amount directly (they're the approver). Finance
// asks for a change below instead.
duesRouter.put(
  "/policy",
  authenticate,
  authorize(isSuperAdmin),
  validateBody(SetDuesPolicySchema.extend({ reason: z.string().trim().max(500).optional() })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireVerifiedSession(req);
      const body = req.Body as { amount: number; currency: string; reason?: string };
      const policy = await setDuesPolicyDirectly(body, actorFromRequest(req), requestContextFrom(req));
      res.status(200).json({ success: true, message: "Dues policy updated", data: policy });
    } catch (error) {
      next(error);
    }
  },
);

// ---------------------------------------------------------------------------
// Changes to the dues amount, approved by the super admin
// ---------------------------------------------------------------------------

duesRouter.get(
  "/policy/requests",
  authenticate,
  authorize(async (req) => (await isSuperAdmin(req)) || (await canAccessFinance(req))),
  validateQuery(z.object({ status: z.enum(["PENDING", "APPROVED", "DECLINED", "CANCELLED"]).optional() })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json({ success: true, data: await listDuesPolicyRequests(req.Query as { status?: "PENDING" }) });
    } catch (error) {
      next(error);
    }
  },
);

duesRouter.post(
  "/policy/requests",
  authenticate,
  authorize(canManageFinance),
  validateBody(SetDuesPolicySchema.extend({ reason: z.string().trim().min(5, "Say why the amount should change").max(500) })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const row = await requestDuesPolicyChange(req.Body as { amount: number; currency: string; reason: string }, actorFromRequest(req), requestContextFrom(req));
      res.status(201).json({ success: true, message: "Sent to the super admin for approval", data: row });
    } catch (error) {
      next(error);
    }
  },
);

duesRouter.post(
  "/policy/requests/:id/decide",
  authenticate,
  authorize(isSuperAdmin),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ decision: z.enum(["APPROVE", "DECLINE"]), comment: z.string().trim().max(500).optional() })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireVerifiedSession(req);
      const row = await decideDuesPolicyRequest(req.Params.id, req.Body as { decision: "APPROVE" | "DECLINE"; comment?: string }, actorFromRequest(req), requestContextFrom(req));
      res.status(200).json({ success: true, message: row.status === "APPROVED" ? "Approved. The new amount applies from now." : "Declined", data: row });
    } catch (error) {
      next(error);
    }
  },
);

duesRouter.post(
  "/policy/requests/:id/cancel",
  authenticate,
  validateParams(z.object({ id: z.uuid() })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json({ success: true, message: "Cancelled", data: await cancelDuesPolicyRequest(req.Params.id, actorFromRequest(req), requestContextFrom(req)) });
    } catch (error) {
      next(error);
    }
  },
);

// ---------------------------------------------------------------------------
// Super-admin: record an offline payment on behalf of a member
// ---------------------------------------------------------------------------

duesRouter.post(
  "/admin/record",
  authenticate,
  authorize(canManageFinance),
  validateBody(RecordOfflineDuesPaymentSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await duesHandler.recordOfflineDuesPayment(
        req.Body,
        req.User!,
      );
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

duesRouter.get(
  "/admin/debtors",
  authenticate,
  authorize(canManageFinance),
  validateQuery(DuesDebtorsQuerySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await duesHandler.getDuesDebtors({
        duesId: req.Query.duesId,
      });
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

duesRouter.post(
  "/admin/debtors/:memberId/remind",
  authenticate,
  authorize(canManageFinance),
  validateParams(z.object({ memberId: z.string().uuid() })),
  validateBody(TriggerDuesReminderSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await duesHandler.triggerDuesReminder(
        req.Params.memberId,
        req.Body,
      );
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

// ---------------------------------------------------------------------------
// Dues reminders
// ---------------------------------------------------------------------------

import * as duesReminderService from "@/shared/services/duesReminderService";

duesRouter.get(
  "/reminders",
  authenticate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const reminders = await duesReminderService.getRemindersForConstituent(
        req.User!.constituentId,
      );
      res.status(200).json({ success: true, data: reminders });
    } catch (error) {
      next(error);
    }
  },
);

duesRouter.post(
  "/reminders/:reminderId/dismiss",
  authenticate,
  validateParams(z.object({ reminderId: z.string().uuid() })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await duesReminderService.dismissReminder(req.Params.reminderId);
      res.status(200).json({ success: true, data: null });
    } catch (error) {
      next(error);
    }
  },
);

duesRouter.post(
  "/reminders/generate",
  authenticate,
  authorize(canManageFinance),
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const count =
        await duesReminderService.generateRemindersForCurrentMonth({ force: true });
      res.status(200).json({
        success: true,
        data: { generated: count },
        message: `Generated ${count} reminder(s).`,
      });
    } catch (error) {
      next(error);
    }
  },
);

// CSV export of current dues debtors — everyone with an outstanding balance
// for the active period. Admin only.
duesRouter.get(
  "/debtors/export.csv",
  authenticate,
  authorize(Visitors.hasProfile("ADMIN")),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await duesHandler.exportDuesDebtorsCsv(res);
    } catch (err) {
      next(err);
    }
  },
);

export default duesRouter;
