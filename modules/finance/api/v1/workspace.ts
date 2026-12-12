/**
 * Settings, the audit trail, notifications and approval reminders.
 *
 *   GET  /org-settings             the organisation's Finance settings (anyone in Finance)
 *   PUT  /org-settings/:section    change a section (Finance Director, step-up, reason)
 *   GET  /audit                    Finance's audit trail and whether it's intact
 *   GET  /notifications            yours, worked out now
 *   POST /notifications/read       mark some (or all) read
 *   POST /approvals/remind         nudge the approvers of a waiting request
 *   POST /delegations              hand your approvals over while away (Finance's rules, then core)
 *
 *   GET  /oversight/items          what Finance did, flagged for the board to look at
 *   GET  /oversight/summary        one-screen picture for the board
 *   POST /oversight/items/:id/review   board / UMS super admin: looked at it
 *   POST /oversight/items/:id/query    board / UMS super admin: ask Finance
 *   POST /oversight/items/:id/answer   Finance Director or whoever did it: answer
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { actorFromRequest, can, getAuthState, requestContextFrom } from "@/modules/core/public";
import { ApiError } from "@/shared/types";
import { FinancePermissions as P } from "../../policies";
import { financeAuditLog, getOrgSettings, updateOrgSettings } from "../../services/orgSettings";
import { listNotifications, markNotificationsRead, remindApprovers } from "../../services/notifications";
import { delegateApprovals } from "../../services/delegations";
import { answerQuery, oversightItems, oversightSummary, queryItem, reviewItem } from "../../services/oversight";
import { entityOf, inEntity, need, ok, wrap } from "./http";

const workspaceRouter = Router();
const approvesMoves = (req: Request) => can(P.BUDGET_MOVE_APPROVE, inEntity)(req);
const notifyOpts = async (req: Request) => ({ approvesBudgetMoves: await approvesMoves(req), booksJournals: await can(P.JOURNAL_CREATE, inEntity)(req) });

workspaceRouter.get("/org-settings", wrap(async (req, res) => ok(res, await getOrgSettings((await entityOf(req)).id))));

workspaceRouter.put(
  "/org-settings/:section",
  need(P.SETTINGS_MANAGE),
  validateParams(z.object({ section: z.enum(["organisation", "approvals", "payments", "claims", "advances", "security", "gtai"]) })),
  validateBody(z.object({ values: z.record(z.string(), z.unknown()), reason: z.string().trim().min(5).max(500) })),
  wrap(async (req, res) => {
    const { section } = req.Params as { section: Parameters<typeof updateOrgSettings>[1] };
    const b = req.Body as { values: Record<string, unknown>; reason: string };
    ok(res, await updateOrgSettings((await entityOf(req)).id, section, b.values, b.reason, actorFromRequest(req), getAuthState(req)), 200, "Settings saved");
  }),
);

workspaceRouter.get(
  "/audit",
  need(P.AUDIT_READ),
  validateQuery(
    z
      .object({
        entity: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
        beforeSeq: z.coerce.number().int().positive().optional(),
        page: z.coerce.number().int().min(1).optional(),
        pageSize: z.coerce.number().int().min(1).max(500).optional(),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional(),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional(),
        q: z.string().max(100).optional(),
      })
      .refine((v) => !v.from || !v.to || v.from <= v.to, { message: "The start date must be on or before the end date", path: ["to"] }),
  ),
  wrap(async (req, res) => ok(res, await financeAuditLog(req.Query as Parameters<typeof financeAuditLog>[0]))),
);

workspaceRouter.get(
  "/notifications",
  wrap(async (req, res) => ok(res, await listNotifications((await entityOf(req)).id, actorFromRequest(req), await notifyOpts(req)))),
);

workspaceRouter.post(
  "/notifications/read",
  validateBody(z.object({ ids: z.array(z.string().max(200)).max(500).optional() })),
  wrap(async (req, res) => {
    await markNotificationsRead((await entityOf(req)).id, actorFromRequest(req), (req.Body as { ids?: string[] }).ids, await notifyOpts(req));
    ok(res, null);
  }),
);

workspaceRouter.post(
  "/approvals/remind",
  validateBody(z.object({ docType: z.string().max(60), resourceId: z.string().max(80) })),
  wrap(async (req, res) => {
    const b = req.Body as { docType: string; resourceId: string };
    await remindApprovers(b.docType, b.resourceId, actorFromRequest(req), { isDirector: await approvesMoves(req) });
    ok(res, null, 200, "Reminder sent");
  }),
);

workspaceRouter.post(
  "/delegations",
  validateBody(z.object({ delegateId: z.uuid(), validFrom: z.coerce.date().optional(), validUntil: z.coerce.date(), reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    if (getAuthState(req).aal < 2) throw new ApiError("This needs two-step sign-in. Verify with your authenticator app to continue.", 403, "MFA_REQUIRED");
    const b = req.Body as { delegateId: string; validFrom?: Date; validUntil: Date; reason: string };
    ok(res, await delegateApprovals(b, actorFromRequest(req), requestContextFrom(req)), 201, "Approvals handed over");
  }),
);

// ─── Oversight ──────────────────────────────────────────────────────────────

workspaceRouter.get("/oversight/items", need(P.AUDIT_READ), wrap(async (req, res) => ok(res, await oversightItems((await entityOf(req)).id))));
workspaceRouter.get("/oversight/summary", need(P.REPORT_READ), wrap(async (req, res) => ok(res, await oversightSummary((await entityOf(req)).id))));

const ItemId = z.object({ id: z.uuid() });
workspaceRouter.post(
  "/oversight/items/:id/review",
  need(P.OVERSIGHT_REVIEW),
  validateParams(ItemId),
  validateBody(z.object({ note: z.string().max(2000).default("") })),
  wrap(async (req, res) => {
    await reviewItem((await entityOf(req)).id, (req.Params as { id: string }).id, (req.Body as { note: string }).note, actorFromRequest(req));
    ok(res, null, 200, "Marked as reviewed");
  }),
);
workspaceRouter.post(
  "/oversight/items/:id/query",
  need(P.OVERSIGHT_REVIEW),
  validateParams(ItemId),
  validateBody(z.object({ question: z.string().max(2000) })),
  wrap(async (req, res) => {
    await queryItem((await entityOf(req)).id, (req.Params as { id: string }).id, (req.Body as { question: string }).question, actorFromRequest(req));
    ok(res, null, 200, "Question sent to Finance");
  }),
);
workspaceRouter.post(
  "/oversight/items/:id/answer",
  validateParams(ItemId),
  validateBody(z.object({ answer: z.string().max(2000) })),
  wrap(async (req, res) => {
    await answerQuery((await entityOf(req)).id, (req.Params as { id: string }).id, (req.Body as { answer: string }).answer, actorFromRequest(req), { isDirector: await approvesMoves(req) });
    ok(res, null, 200, "Answer sent");
  }),
);

export default workspaceRouter;
