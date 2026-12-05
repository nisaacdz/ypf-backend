/**
 * /api/v1/finance: the general ledger.
 *
 * Every route needs an MFA-verified session (finance permissions are AAL2)
 * and is scoped to a legal entity: `?entity=GH` (default GH).
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import dbClient from "@/configs/db";
import { z } from "zod";
import { authenticate } from "@/shared/middlewares/auth";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import {
  actorFromRequest,
  checkPermission,
  getAuthState,
  idempotent,
  listMyTasks,
  requestContextFrom,
  requirePermission,
  type PolicyContext,
} from "@/modules/core/public";
import { FinancePermissions as P } from "../../policies";
import { createAccount, listAccounts, listFunds, updateAccount, withDefaultFund } from "../../services/accounts";
import {
  cancelDraft,
  createDraft,
  decideJournal,
  getJournal,
  listJournals,
  reverseJournal,
  submitDraft,
  updateDraft,
} from "../../services/journals";
import { closePeriod, listPeriods, reopenPeriod } from "../../services/periods";
import { generalLedger, trialBalance } from "../../services/reports";
import { listPostingExceptions, syncRevenue } from "../../services/revenueSync";
import { budgetVsActual, createBudgetDraft, decideBudget, getBudget, getBudgetWithContext, listBudgets, replaceBudgetLines, submitBudget, updateBudgetDraft } from "../../services/budgets";
import { checkAvailability } from "../../services/availability";
import {
  cancelSpendRequest,
  closeSpendRequest,
  createSpendRequest,
  decideSpendRequest,
  getSpendRequest,
  listSpendRequests,
  previewAvailability,
  submitSpendRequest,
  updateSpendRequest,
} from "../../services/spendRequests";
import { lineAmount } from "../../domain/budget";
import multer from "multer";
import { findDuplicates, MAX_RECEIPT_BYTES, receiptView, uploadReceipt } from "../../services/receipts";
import { CLAIM_POLICY_SETTING, cancelClaim, createClaim, decideClaim, evaluateClaim, getClaim, listClaims, markClaimPaid, submitClaim, updateClaim } from "../../services/claims";
import { DEFAULT_CLAIM_POLICY } from "../../domain/claimPolicy";
import {
  ADVANCE_POLICY_SETTING,
  DEFAULT_ADVANCE_POLICY,
  cancelAdvance,
  createAdvance,
  decideAdvance,
  disburseAdvance,
  getAdvance,
  listAdvances,
  recordRefund,
  submitAdvance,
  updateAdvance,
} from "../../services/advances";
import { acceptCount, countCash, createFloat, floatSummary, listCounts, listFloats, listVouchers, recordVoucher, topUpFloat, updateFloat } from "../../services/pettyCash";
import { PettyCashCounts, PettyCashFunds, VendorPaymentMethods, Vendors } from "../../db/schema";
import {
  approvePaymentMethod,
  blockVendor,
  createVendor,
  getVendor,
  listVendors,
  pendingPaymentDetailChanges,
  proposePaymentMethod,
  rejectPaymentMethod,
  revealPaymentNumber,
  unblockVendor,
  updateVendor,
  verifyVendor,
} from "../../services/vendors";
import { confirmTaxCode, listTaxCodes, newTaxRate } from "../../services/taxes";
import {
  DEFAULT_PAYMENT_POLICY,
  PAYMENT_POLICY_SETTING,
  cancelBatch,
  cancelVoucher,
  confirmManualPayment,
  createBatch,
  createVoucher,
  decideVoucher,
  failManualPayment,
  freeToPay,
  getBatch,
  isConflictedForBatch,
  getVoucher,
  listBatches,
  listVouchers as listPaymentVouchers,
  payoutsFrozen,
  releaseBatch,
  setPayoutsFrozen,
  submitVoucher,
  vendorHistory,
} from "../../services/payments";
import { Payments } from "../../db/schema";
import { apAging, cancelBill, createBill, decideBill, getBill, listBills, submitBill, updateBill } from "../../services/bills";
import { ExpenseLines, ExpenseClaims, Receipts } from "../../db/schema";
import { eq } from "drizzle-orm";
import { ensureFiscalYear, getSetting, setSetting, SettingKeys, setupLedger } from "../../services/setup";
import { DateStr, DimFields, entityOf, inEntity, Money, need, ok, Uuid, wrap } from "./http";
import bankRouter from "./bank";
import reportsRouter from "./reports";
import fundingRouter from "./funding";
import incomeRouter from "./income";
import workspaceRouter from "./workspace";
import documentsRouter from "./documents";

const financeRouter = Router();
financeRouter.use(authenticate);

const Line = z
  .object({
    accountId: z.uuid(),
    debit: Money.optional(),
    credit: Money.optional(),
    description: z.string().trim().max(500).optional(),
    fundId: z.uuid().nullish(),
    projectId: z.uuid().nullish(),
    eventId: z.uuid().nullish(),
    chapterId: z.uuid().nullish(),
    committeeId: z.uuid().nullish(),
    departmentId: z.uuid().nullish(),
    grantId: z.uuid().nullish(),
  })
  .strict();
const JournalBody = z.object({
  postingDate: DateStr,
  memo: z.string().trim().min(3).max(500),
  lines: z.array(Line).min(2).max(500),
});

// ─── Setup & settings ───────────────────────────────────────────────────────

financeRouter.post(
  "/setup",
  requirePermission(P.LEDGER_CONFIGURE),
  validateBody(z.object({ years: z.array(z.number().int().min(2020).max(2100)).min(1).max(5) })),
  wrap(async (req, res) => {
    const result = await setupLedger({ years: (req.Body as { years: number[] }).years, actor: actorFromRequest(req) });
    ok(res, result, 200, "Ledger set up. Existing accounts and periods were kept.");
  }),
);

financeRouter.get(
  "/settings",
  need(P.LEDGER_SYNC),
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    ok(res, { entity, revenueSyncStartDate: await getSetting<string>(entity.id, SettingKeys.REVENUE_SYNC_START) });
  }),
);

financeRouter.put(
  "/settings/revenue-sync-start-date",
  need(P.LEDGER_CONFIGURE),
  validateBody(z.object({ date: DateStr, reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    const b = req.Body as { date: string; reason: string };
    await setSetting(entity.id, SettingKeys.REVENUE_SYNC_START, b.date, actorFromRequest(req), b.reason);
    ok(res, { revenueSyncStartDate: b.date }, 200, "Revenue from this date on will be posted to the ledger.");
  }),
);

// ─── Chart of accounts & funds ──────────────────────────────────────────────

financeRouter.get("/accounts", need(P.COA_READ), wrap(async (req, res) => ok(res, await listAccounts((await entityOf(req)).id))));

financeRouter.post(
  "/accounts",
  need(P.COA_MANAGE),
  validateBody(
    z.object({
      code: z.string().regex(/^\d{4,6}$/, "Account codes are 4–6 digits"),
      name: z.string().trim().min(2).max(120),
      type: z.enum(["ASSET", "LIABILITY", "NET_ASSETS", "REVENUE", "EXPENSE"]),
      parentCode: z.string().nullish(),
      postable: z.boolean().optional(),
      isCash: z.boolean().optional(),
      isControl: z.boolean().optional(),
      restriction: z.enum(["WITHOUT_DONOR_RESTRICTIONS", "WITH_DONOR_RESTRICTIONS"]).nullish(),
      functionalClass: z.enum(["PROGRAMME", "MANAGEMENT", "FUNDRAISING"]).nullish(),
      requiredDims: z.array(z.string()).max(7).optional(),
      description: z.string().trim().max(500).nullish(),
    }),
  ),
  wrap(async (req, res) => ok(res, await createAccount((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 201)),
);

financeRouter.patch(
  "/accounts/:id",
  need(P.COA_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(
    z
      .object({
        name: z.string().trim().min(2).max(120).optional(),
        description: z.string().trim().max(500).nullish(),
        active: z.boolean().optional(),
        requiredDims: z.array(z.string()).max(7).optional(),
        functionalClass: z.enum(["PROGRAMME", "MANAGEMENT", "FUNDRAISING"]).nullish(),
      })
      .strict(),
  ),
  wrap(async (req, res) =>
    ok(res, await updateAccount((await entityOf(req)).id, (req.Params as { id: string }).id, req.Body, actorFromRequest(req), requestContextFrom(req))),
  ),
);

financeRouter.get("/funds", need(P.COA_READ), wrap(async (req, res) => ok(res, await listFunds((await entityOf(req)).id))));

// ─── Periods ────────────────────────────────────────────────────────────────

financeRouter.get(
  "/periods",
  need(P.JOURNAL_READ),
  validateQuery(z.object({ entity: z.string().optional(), year: z.coerce.number().int().optional() })),
  wrap(async (req, res) => ok(res, await listPeriods((await entityOf(req)).id, (req.Query as { year?: number }).year))),
);

financeRouter.post(
  "/fiscal-years",
  need(P.PERIOD_MANAGE),
  validateBody(z.object({ year: z.number().int().min(2020).max(2100) })),
  wrap(async (req, res) => ok(res, await ensureFiscalYear(await entityOf(req), (req.Body as { year: number }).year), 201)),
);

financeRouter.post(
  "/periods/:id/close",
  need(P.PERIOD_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ level: z.enum(["SOFT", "HARD"]) })),
  wrap(async (req, res) =>
    ok(res, await closePeriod((req.Params as { id: string }).id, (req.Body as { level: "SOFT" | "HARD" }).level, actorFromRequest(req), requestContextFrom(req))),
  ),
);

financeRouter.post(
  "/periods/:id/reopen",
  need(P.PERIOD_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) =>
    ok(res, await reopenPeriod((req.Params as { id: string }).id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req))),
  ),
);

// ─── Journals ───────────────────────────────────────────────────────────────

financeRouter.get(
  "/journals",
  need(P.JOURNAL_READ),
  validateQuery(
    z.object({
      entity: z.string().optional(),
      status: z.enum(["DRAFT", "PENDING_APPROVAL", "POSTED", "CANCELLED"]).optional(),
      journalType: z.enum(["MANUAL", "SYSTEM", "REVERSAL", "OPENING"]).optional(),
      from: DateStr.optional(),
      to: DateStr.optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      include: z.enum(["lines"]).optional(),
    }),
  ),
  wrap(async (req, res) => {
    const { include, ...q } = req.Query as { include?: "lines" } & Record<string, unknown>;
    ok(res, await listJournals({ ...q, entityId: (await entityOf(req)).id, includeLines: include === "lines" }));
  }),
);

async function journalInEntity(req: Request) {
  const entity = await entityOf(req);
  const j = await getJournal((req.Params as { id: string }).id);
  if (!j || j.entityId !== entity.id) throw new ApiError("Journal not found", 404);
  return j;
}

financeRouter.get(
  "/journals/:id",
  need(P.JOURNAL_READ),
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => ok(res, await journalInEntity(req))),
);

financeRouter.post(
  "/journals",
  need(P.JOURNAL_CREATE),
  idempotent(),
  validateBody(JournalBody),
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    const entry = await createDraft({ ...(req.Body as z.infer<typeof JournalBody>), entityId: entity.id }, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getJournal(entry.id), 201, "Draft saved");
  }),
);

financeRouter.put(
  "/journals/:id",
  need(P.JOURNAL_CREATE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(JournalBody),
  wrap(async (req, res) => {
    await journalInEntity(req);
    const entry = await updateDraft((req.Params as { id: string }).id, req.Body as z.infer<typeof JournalBody>, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getJournal(entry.id));
  }),
);

financeRouter.post(
  "/journals/:id/cancel",
  need(P.JOURNAL_CREATE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    await journalInEntity(req);
    ok(res, await cancelDraft((req.Params as { id: string }).id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req)));
  }),
);

financeRouter.post(
  "/journals/:id/submit",
  need(P.JOURNAL_CREATE),
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await journalInEntity(req);
    const entry = await submitDraft((req.Params as { id: string }).id, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getJournal(entry.id), 200, entry.status === "POSTED" ? `Posted as ${entry.number}` : "Sent for approval");
  }),
);

const decisionRoute = (decision: "APPROVE" | "REJECT" | "RETURN") =>
  wrap(async (req, res) => {
    await journalInEntity(req);
    const { entry, outcome } = await decideJournal(
      (req.Params as { id: string }).id,
      decision,
      (req.Body as { comment?: string } | undefined)?.comment,
      actorFromRequest(req),
      getAuthState(req),
      requestContextFrom(req),
    );
    if (outcome === "INVALIDATED") {
      throw new ApiError("This journal changed after it was submitted, so it went back to draft. Review and resubmit it.", 409, "INVALIDATED");
    }
    ok(res, await getJournal(entry.id), 200, outcome === "APPROVED" ? `Approved and posted as ${entry.number}` : `Journal ${outcome.toLowerCase()}`);
  });

// Who may approve is decided by the active approval policy (finance.manual_journal).
for (const [path, decision] of [["approve", "APPROVE"], ["reject", "REJECT"], ["return", "RETURN"]] as const) {
  financeRouter.post(
    `/journals/:id/${path}`,
    validateParams(z.object({ id: z.uuid() })),
    validateBody(z.object({ comment: z.string().trim().max(1000).optional() })),
    decisionRoute(decision),
  );
}

financeRouter.post(
  "/journals/:id/reverse",
  need(P.JOURNAL_REVERSE),
  idempotent(),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ postingDate: DateStr, reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    await journalInEntity(req);
    const { reversal } = await reverseJournal((req.Params as { id: string }).id, req.Body as { postingDate: string; reason: string }, actorFromRequest(req), {
      request: requestContextFrom(req),
    });
    ok(res, await getJournal(reversal.id), 201, `Reversed by ${reversal.number}`);
  }),
);

// ─── Reports ────────────────────────────────────────────────────────────────

financeRouter.get(
  "/reports/trial-balance",
  need(P.REPORT_READ),
  validateQuery(z.object({ entity: z.string().optional(), to: DateStr, from: DateStr.optional(), fundId: z.uuid().optional() })),
  wrap(async (req, res) => ok(res, await trialBalance({ ...(req.Query as { to: string; from?: string; fundId?: string }), entityId: (await entityOf(req)).id }))),
);

financeRouter.get(
  "/reports/general-ledger",
  need(P.REPORT_READ),
  validateQuery(z.object({ entity: z.string().optional(), accountId: z.uuid(), from: DateStr, to: DateStr })),
  wrap(async (req, res) =>
    ok(res, await generalLedger({ ...(req.Query as { accountId: string; from: string; to: string }), entityId: (await entityOf(req)).id })),
  ),
);

// ─── Revenue sync ───────────────────────────────────────────────────────────

financeRouter.post(
  "/ledger/sync",
  need(P.LEDGER_SYNC),
  wrap(async (req, res) => {
    const result = await syncRevenue((await entityOf(req)).id);
    ok(res, result, 200, result.configured ? "Revenue sync finished" : "Set the revenue sync start date first");
  }),
);

financeRouter.get(
  "/ledger/exceptions",
  need(P.LEDGER_SYNC),
  validateQuery(z.object({ entity: z.string().optional(), includeResolved: z.enum(["true", "false"]).optional() })),
  wrap(async (req, res) =>
    ok(res, await listPostingExceptions((await entityOf(req)).id, (req.Query as { includeResolved?: string }).includeResolved === "true")),
  ),
);

// ─── Budgets ────────────────────────────────────────────────────────────────

const BudgetLine = z
  .object({ accountId: z.uuid(), amount: Money, note: z.string().trim().max(300).optional(), phasing: z.array(Money).length(12).nullish(), ...DimFields })
  .strict();

financeRouter.get("/budgets", need(P.BUDGET_READ), wrap(async (req, res) => ok(res, await listBudgets((await entityOf(req)).id))));

async function budgetInEntity(req: Request) {
  const entity = await entityOf(req);
  const b = await getBudget((req.Params as { id: string }).id);
  if (!b || b.entityId !== entity.id) throw new ApiError("Budget not found", 404);
  return b;
}

financeRouter.get(
  "/budgets/:id",
  need(P.BUDGET_READ),
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    const b = await budgetInEntity(req);
    // include=context: per line, spent so far this year and the last approved amount.
    ok(res, req.query.include === "context" ? await getBudgetWithContext(b.id) : b);
  }),
);

financeRouter.post(
  "/budgets",
  need(P.BUDGET_MANAGE),
  idempotent(),
  validateBody(
    z.object({
      year: z.number().int().min(2020).max(2100),
      name: z.string().trim().min(3).max(120),
      controlLevel: z.enum(["HARD", "SOFT"]).default("HARD"),
      notes: z.string().trim().max(2000).optional(),
      lines: z.array(BudgetLine).max(2000).optional(),
      copyFromApproved: z.boolean().optional(),
    }),
  ),
  wrap(async (req, res) => {
    const b = await createBudgetDraft((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getBudget(b.id), 201, `Draft budget v${b.version} saved`);
  }),
);

financeRouter.put(
  "/budgets/:id/lines",
  need(P.BUDGET_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ lines: z.array(BudgetLine).max(2000) })),
  wrap(async (req, res) => {
    await budgetInEntity(req);
    await replaceBudgetLines((req.Params as { id: string }).id, (req.Body as { lines: z.infer<typeof BudgetLine>[] }).lines, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getBudget((req.Params as { id: string }).id));
  }),
);

financeRouter.put(
  "/budgets/:id",
  need(P.BUDGET_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(
    z.object({
      name: z.string().trim().min(3).max(120).optional(),
      controlLevel: z.enum(["HARD", "SOFT"]).optional(),
      notes: z.string().trim().max(2000).nullish(),
      lines: z.array(BudgetLine).max(2000).optional(),
    }),
  ),
  wrap(async (req, res) => {
    await budgetInEntity(req);
    const id = (req.Params as { id: string }).id;
    await updateBudgetDraft(id, req.Body as Parameters<typeof updateBudgetDraft>[1], actorFromRequest(req), requestContextFrom(req));
    ok(res, await getBudget(id), 200, "Draft saved");
  }),
);

financeRouter.post(
  "/budgets/:id/submit",
  need(P.BUDGET_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await budgetInEntity(req);
    const b = await submitBudget((req.Params as { id: string }).id, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getBudget(b.id), 200, b.status === "APPROVED" ? "Budget approved" : "Sent for approval");
  }),
);

for (const [path, decision] of [["approve", "APPROVE"], ["reject", "REJECT"], ["return", "RETURN"]] as const) {
  financeRouter.post(
    `/budgets/:id/${path}`,
    validateParams(z.object({ id: z.uuid() })),
    validateBody(z.object({ comment: z.string().trim().max(1000).optional() })),
    wrap(async (req, res) => {
      await budgetInEntity(req);
      const { budget, outcome } = await decideBudget((req.Params as { id: string }).id, decision, (req.Body as { comment?: string }).comment, actorFromRequest(req), getAuthState(req), requestContextFrom(req));
      if (outcome === "INVALIDATED") throw new ApiError("The budget changed after it was submitted; it went back to draft.", 409, "INVALIDATED");
      ok(res, await getBudget(budget.id), 200, `Budget ${outcome.toLowerCase()}`);
    }),
  );
}

financeRouter.get(
  "/reports/budget-vs-actual",
  need(P.BUDGET_READ),
  validateQuery(z.object({ entity: z.string().optional(), year: z.coerce.number().int().min(2020).max(2100) })),
  wrap(async (req, res) => ok(res, await budgetVsActual((await entityOf(req)).id, (req.Query as { year: number }).year))),
);

// ─── Spend requests ─────────────────────────────────────────────────────────
// Anyone signed in may ask to spend; approval decides. Approvers come from the
// active finance.spend_request policy (budget holders, FD, ED, Board).

const SpendLine = z
  .object({
    description: z.string().trim().min(2).max(300),
    quantity: z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,2})?$/, "Quantity has at most 2 decimals"),
    unitCost: z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,2})?$/, "Unit cost has at most 2 decimals"),
    accountId: z.uuid(),
    ...DimFields,
  })
  .strict();
const SpendBody = z.object({
  title: z.string().trim().min(3).max(150),
  purpose: z.string().trim().min(3).max(2000),
  neededBy: DateStr.nullish(),
  requestDate: DateStr.optional(),
  lines: z.array(SpendLine).min(1).max(100),
  attachmentIds: z.array(z.uuid()).max(8).optional(),
});

async function canSeeAllSpend(req: Request) {
  return (await checkPermission(req, P.SPEND_READ, inEntity)).allowed;
}

async function spendRequestFor(req: Request) {
  const entity = await entityOf(req);
  const r = await getSpendRequest((req.Params as { id: string }).id);
  if (!r || r.entityId !== entity.id) throw new ApiError("Spend request not found", 404);
  const me = req.User!.constituentId;
  if (r.requestedBy === me || (await canSeeAllSpend(req))) return r;
  // Approvers with a pending step on it may open it too.
  if (r.workflowInstanceId) {
    const tasks = await listMyTasks(actorFromRequest(req), 500);
    if (tasks.some((t) => t.instance.id === r.workflowInstanceId)) return r;
  }
  throw new ApiError("Spend request not found", 404);
}

financeRouter.post(
  "/spend-requests/check",
  validateBody(z.object({ requestDate: DateStr.optional(), lines: z.array(SpendLine).min(1).max(100) })),
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    const b = req.Body as { requestDate?: string; lines: z.infer<typeof SpendLine>[] };
    const proposed = (await withDefaultFund(dbClient.db, entity.id, b.lines)).map((l) => ({ ...l, amount: lineAmount(l.quantity, l.unitCost) }));
    ok(res, await checkAvailability(dbClient.db, entity.id, b.requestDate ?? new Date().toISOString().slice(0, 10), proposed));
  }),
);

financeRouter.get(
  "/spend-requests",
  validateQuery(
    z.object({
      entity: z.string().optional(),
      mine: z.enum(["true", "false"]).optional(),
      status: z.enum(["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "CANCELLED", "CLOSED"]).optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
    }),
  ),
  wrap(async (req, res) => {
    const q = req.Query as { mine?: string; status?: string; limit?: number };
    const all = q.mine !== "true" && (await canSeeAllSpend(req));
    ok(res, await listSpendRequests({ entityId: (await entityOf(req)).id, requestedBy: all ? undefined : req.User!.constituentId, status: q.status, limit: q.limit }));
  }),
);

financeRouter.get("/spend-requests/:id", validateParams(z.object({ id: z.uuid() })), wrap(async (req, res) => ok(res, await spendRequestFor(req))));

financeRouter.get(
  "/spend-requests/:id/availability",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await spendRequestFor(req);
    ok(res, await previewAvailability((req.Params as { id: string }).id));
  }),
);

financeRouter.post(
  "/spend-requests",
  idempotent(),
  validateBody(SpendBody),
  wrap(async (req, res) => {
    const r = await createSpendRequest((await entityOf(req)).id, req.Body as z.infer<typeof SpendBody>, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getSpendRequest(r.id), 201, "Draft saved");
  }),
);

financeRouter.put(
  "/spend-requests/:id",
  validateParams(z.object({ id: z.uuid() })),
  validateBody(SpendBody),
  wrap(async (req, res) => {
    await spendRequestFor(req);
    const r = await updateSpendRequest((req.Params as { id: string }).id, req.Body as z.infer<typeof SpendBody>, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getSpendRequest(r.id));
  }),
);

financeRouter.post(
  "/spend-requests/:id/submit",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await spendRequestFor(req);
    const { request: r, availability } = await submitSpendRequest((req.Params as { id: string }).id, actorFromRequest(req), requestContextFrom(req));
    ok(res, { request: await getSpendRequest(r.id), availability }, 200, r.status === "APPROVED" ? `${r.number} approved` : `${r.number} sent for approval`);
  }),
);

financeRouter.post(
  "/spend-requests/:id/cancel",
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    await spendRequestFor(req);
    ok(res, await cancelSpendRequest((req.Params as { id: string }).id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req)));
  }),
);

financeRouter.post(
  "/spend-requests/:id/close",
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    const r = await spendRequestFor(req);
    const isRequester = r.requestedBy === req.User!.constituentId;
    if (!isRequester && !(await checkPermission(req, P.SPEND_APPROVE_FD, inEntity)).allowed) {
      throw new ApiError("Only the requester or the Finance Director can close this request", 403);
    }
    ok(res, await closeSpendRequest(r.id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req)), 200, "Request closed; unused budget released");
  }),
);

for (const [path, decision] of [["approve", "APPROVE"], ["reject", "REJECT"], ["return", "RETURN"]] as const) {
  financeRouter.post(
    `/spend-requests/:id/${path}`,
    validateParams(z.object({ id: z.uuid() })),
    validateBody(z.object({ comment: z.string().trim().max(1000).optional() })),
    wrap(async (req, res) => {
      const r = await spendRequestFor(req);
      const { request: updated, outcome } = await decideSpendRequest(r.id, decision, (req.Body as { comment?: string }).comment, actorFromRequest(req), getAuthState(req), requestContextFrom(req));
      if (outcome === "INVALIDATED") throw new ApiError("The request changed after it was submitted; it went back to draft.", 409, "INVALIDATED");
      ok(res, await getSpendRequest(updated.id), 200, outcome === "APPROVED" ? `${updated.number} approved; budget committed` : outcome === "PENDING" ? "Approved; sent to the next approver" : `Request ${outcome.toLowerCase()}`);
    }),
  );
}

// ─── Receipts & expense claims ──────────────────────────────────────────────
// Anyone signed in can claim their own out-of-pocket spending.

const receiptUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_RECEIPT_BYTES, files: 1 } }).single("file");

financeRouter.post(
  "/receipts",
  (req, res, next) =>
    receiptUpload(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) return next(new ApiError(err.code === "LIMIT_FILE_SIZE" ? "Receipts must be 8 MB or smaller" : "Upload one file in the 'file' field", 400));
      return next(err as Error | undefined);
    }),
  wrap(async (req, res) => {
    if (!req.file) throw new ApiError("Attach the receipt in a form field named 'file'", 400);
    // purpose=attachment: a quote or note on a request (not read by AI, can't back a claim).
    const purpose = req.query.purpose === "attachment" ? "ATTACHMENT" : "RECEIPT";
    const result = await uploadReceipt((await entityOf(req)).id, { buffer: req.file.buffer, originalname: req.file.originalname }, actorFromRequest(req), purpose);
    ok(
      res,
      {
        receipt: result.receipt,
        view: await receiptView(result.receipt),
        suggestedAccountId: result.suggestedAccountId,
        duplicates: result.duplicates,
      },
      201,
      result.receipt.extractionStatus === "DONE" ? "Receipt read. Check the details before you submit." : "Receipt saved. Fill in the details.",
    );
  }),
);

financeRouter.get(
  "/receipts/:id/duplicates",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    const [r] = await dbClient.db.select().from(Receipts).where(eq(Receipts.id, (req.Params as { id: string }).id));
    if (!r || (r.uploadedBy !== req.User!.constituentId && !(await checkPermission(req, P.CLAIM_READ, inEntity)).allowed)) throw new ApiError("Receipt not found", 404);
    ok(res, await findDuplicates(r));
  }),
);

const ClaimLine = z
  .object({
    expenseDate: DateStr,
    merchant: z.string().trim().min(1).max(200),
    description: z.string().trim().min(2).max(500),
    amount: Money,
    accountId: z.uuid(),
    receiptId: z.uuid().nullish(),
    justification: z.string().trim().max(1000).nullish(),
    ...DimFields,
  })
  .strict();
const ClaimBody = z.object({ title: z.string().trim().min(3).max(150), spendRequestId: z.uuid().nullish(), advanceId: z.uuid().nullish(), lines: z.array(ClaimLine).min(1).max(100) });

async function claimFor(req: Request) {
  const entity = await entityOf(req);
  const c = await getClaim((req.Params as { id: string }).id);
  if (!c || c.entityId !== entity.id) throw new ApiError("Claim not found", 404);
  if (c.claimantId === req.User!.constituentId || (await checkPermission(req, P.CLAIM_READ, inEntity)).allowed) return c;
  if (c.workflowInstanceId) {
    const tasks = await listMyTasks(actorFromRequest(req), 500);
    if (tasks.some((t) => t.instance.id === c.workflowInstanceId)) return c;
  }
  throw new ApiError("Claim not found", 404);
}

financeRouter.get(
  "/claims",
  validateQuery(
    z.object({
      entity: z.string().optional(),
      mine: z.enum(["true", "false"]).optional(),
      status: z.enum(["DRAFT", "PENDING_APPROVAL", "APPROVED", "PAID", "REJECTED", "CANCELLED"]).optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
    }),
  ),
  wrap(async (req, res) => {
    const q = req.Query as { mine?: string; status?: string; limit?: number };
    const all = q.mine !== "true" && (await checkPermission(req, P.CLAIM_READ, inEntity)).allowed;
    ok(res, await listClaims({ entityId: (await entityOf(req)).id, claimantId: all ? undefined : req.User!.constituentId, status: q.status, limit: q.limit }));
  }),
);

financeRouter.get("/claims/:id", validateParams(z.object({ id: z.uuid() })), wrap(async (req, res) => ok(res, await claimFor(req))));

financeRouter.get(
  "/claims/:id/check",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    const c = await claimFor(req);
    const [row] = await dbClient.db.select().from(ExpenseClaims).where(eq(ExpenseClaims.id, c.id));
    const lines = await dbClient.db.select().from(ExpenseLines).where(eq(ExpenseLines.claimId, c.id));
    ok(res, await evaluateClaim(dbClient.db, row, lines));
  }),
);

financeRouter.post(
  "/claims",
  idempotent(),
  validateBody(ClaimBody),
  wrap(async (req, res) => {
    const c = await createClaim((await entityOf(req)).id, req.Body as z.infer<typeof ClaimBody>, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getClaim(c.id), 201, "Draft saved");
  }),
);

financeRouter.put(
  "/claims/:id",
  validateParams(z.object({ id: z.uuid() })),
  validateBody(ClaimBody),
  wrap(async (req, res) => {
    await claimFor(req);
    const c = await updateClaim((req.Params as { id: string }).id, req.Body as z.infer<typeof ClaimBody>, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getClaim(c.id));
  }),
);

financeRouter.post(
  "/claims/:id/submit",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await claimFor(req);
    const { claim, policy, availability } = await submitClaim((req.Params as { id: string }).id, actorFromRequest(req), requestContextFrom(req));
    ok(res, { claim: await getClaim(claim.id), policy, availability }, 200, claim.status === "APPROVED" ? `${claim.number} approved` : `${claim.number} sent for approval`);
  }),
);

financeRouter.post(
  "/claims/:id/cancel",
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    await claimFor(req);
    ok(res, await cancelClaim((req.Params as { id: string }).id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req)));
  }),
);

for (const [path, decision] of [["approve", "APPROVE"], ["reject", "REJECT"], ["return", "RETURN"]] as const) {
  financeRouter.post(
    `/claims/:id/${path}`,
    validateParams(z.object({ id: z.uuid() })),
    validateBody(z.object({ comment: z.string().trim().max(1000).optional() })),
    wrap(async (req, res) => {
      const c = await claimFor(req);
      const { claim, outcome } = await decideClaim(c.id, decision, (req.Body as { comment?: string }).comment, actorFromRequest(req), getAuthState(req), requestContextFrom(req));
      if (outcome === "INVALIDATED") throw new ApiError("The claim changed after it was submitted; it went back to draft.", 409, "INVALIDATED");
      ok(res, await getClaim(claim.id), 200, outcome === "APPROVED" ? `${claim.number} approved and posted` : outcome === "PENDING" ? "Approved; sent to the next approver" : `Claim ${outcome.toLowerCase()}`);
    }),
  );
}

financeRouter.post(
  "/claims/:id/pay",
  need(P.CLAIM_PAY),
  idempotent(),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ paidFrom: z.enum(["BANK", "MOMO", "PETTY_CASH"]), pettyCashFundId: z.uuid().nullish(), paidOn: DateStr, reference: z.string().trim().min(3).max(200) })),
  wrap(async (req, res) => {
    const c = await claimFor(req);
    const paid = await markClaimPaid(c.id, req.Body as { paidFrom: "BANK" | "MOMO" | "PETTY_CASH"; pettyCashFundId?: string | null; paidOn: string; reference: string }, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getClaim(paid.id), 200, `${paid.number} marked as paid`);
  }),
);

financeRouter.get(
  "/settings/claim-policy",
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    ok(res, { ...DEFAULT_CLAIM_POLICY, ...((await getSetting<object>(entity.id, CLAIM_POLICY_SETTING)) ?? {}) });
  }),
);

financeRouter.put(
  "/settings/claim-policy",
  need(P.LEDGER_CONFIGURE),
  validateBody(
    z.object({
      receiptRequiredAbove: Money,
      maxReceiptAgeDays: z.number().int().min(7).max(365),
      reason: z.string().trim().min(3).max(500),
    }),
  ),
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    const { reason, ...value } = req.Body as { receiptRequiredAbove: string; maxReceiptAgeDays: number; reason: string };
    await setSetting(entity.id, CLAIM_POLICY_SETTING, value, actorFromRequest(req), reason);
    ok(res, value, 200, "Claim policy updated");
  }),
);

// ─── Cash advances ──────────────────────────────────────────────────────────

const CashMove = { source: z.enum(["BANK", "MOMO", "PETTY_CASH"]), pettyCashFundId: z.uuid().nullish(), date: DateStr, reference: z.string().trim().min(3).max(200) };

const AdvanceBody = z.object({
  purpose: z.string().trim().min(3).max(500),
  amount: Money,
  accountId: z.uuid(),
  requestDate: DateStr.optional(),
  dueDate: DateStr.optional(),
  attachmentIds: z.array(z.uuid()).max(8).optional(),
  ...DimFields,
});

async function advanceFor(req: Request) {
  const entity = await entityOf(req);
  const a = await getAdvance((req.Params as { id: string }).id);
  if (!a || a.entityId !== entity.id) throw new ApiError("Cash advance not found", 404);
  if (a.holderId === req.User!.constituentId || (await checkPermission(req, P.ADVANCE_READ, inEntity)).allowed) return a;
  if (a.workflowInstanceId) {
    const tasks = await listMyTasks(actorFromRequest(req), 500);
    if (tasks.some((t) => t.instance.id === a.workflowInstanceId)) return a;
  }
  throw new ApiError("Cash advance not found", 404);
}

financeRouter.get(
  "/advances",
  validateQuery(z.object({ entity: z.string().optional(), mine: z.enum(["true", "false"]).optional(), status: z.string().max(30).optional(), limit: z.coerce.number().int().min(1).max(500).optional() })),
  wrap(async (req, res) => {
    const q = req.Query as { mine?: string; status?: string; limit?: number };
    const all = q.mine !== "true" && (await checkPermission(req, P.ADVANCE_READ, inEntity)).allowed;
    ok(res, await listAdvances({ entityId: (await entityOf(req)).id, holderId: all ? undefined : req.User!.constituentId, status: q.status, limit: q.limit }));
  }),
);

financeRouter.get("/advances/:id", validateParams(z.object({ id: z.uuid() })), wrap(async (req, res) => ok(res, await advanceFor(req))));

financeRouter.post(
  "/advances",
  idempotent(),
  validateBody(AdvanceBody),
  wrap(async (req, res) => {
    const a = await createAdvance((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getAdvance(a.id), 201, "Draft saved");
  }),
);

financeRouter.put(
  "/advances/:id",
  validateParams(z.object({ id: z.uuid() })),
  validateBody(AdvanceBody),
  wrap(async (req, res) => {
    await advanceFor(req);
    const a = await updateAdvance((req.Params as { id: string }).id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getAdvance(a.id), 200, "Draft saved");
  }),
);

financeRouter.post(
  "/advances/:id/submit",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await advanceFor(req);
    const a = await submitAdvance((req.Params as { id: string }).id, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getAdvance(a.id), 200, a.status === "APPROVED" ? `${a.number} approved` : `${a.number} sent for approval`);
  }),
);

financeRouter.post(
  "/advances/:id/cancel",
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    await advanceFor(req);
    ok(res, await cancelAdvance((req.Params as { id: string }).id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req)));
  }),
);

for (const [path, decision] of [["approve", "APPROVE"], ["reject", "REJECT"], ["return", "RETURN"]] as const) {
  financeRouter.post(
    `/advances/:id/${path}`,
    validateParams(z.object({ id: z.uuid() })),
    validateBody(z.object({ comment: z.string().trim().max(1000).optional() })),
    wrap(async (req, res) => {
      const a = await advanceFor(req);
      const { advance, outcome } = await decideAdvance(a.id, decision, (req.Body as { comment?: string }).comment, actorFromRequest(req), getAuthState(req), requestContextFrom(req));
      if (outcome === "INVALIDATED") throw new ApiError("The advance changed after it was submitted; it went back to draft.", 409, "INVALIDATED");
      ok(res, await getAdvance(advance.id), 200, outcome === "APPROVED" ? `${advance.number} approved; ready to pay out` : outcome === "PENDING" ? "Approved; sent to the next approver" : `Advance ${outcome.toLowerCase()}`);
    }),
  );
}

financeRouter.post(
  "/advances/:id/disburse",
  need(P.ADVANCE_CASH),
  idempotent(),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object(CashMove)),
  wrap(async (req, res) => {
    const a = await advanceFor(req);
    const row = await disburseAdvance(a.id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getAdvance(row.id), 200, `${row.number} paid out; retire it by ${row.dueDate}`);
  }),
);

financeRouter.post(
  "/advances/:id/refunds",
  need(P.ADVANCE_CASH),
  idempotent(),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ ...CashMove, amount: Money })),
  wrap(async (req, res) => {
    const a = await advanceFor(req);
    const row = await recordRefund(a.id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getAdvance(row.id), 200, row.status === "RETIRED" ? `${row.number} fully retired` : "Refund recorded");
  }),
);

financeRouter.get("/settings/advance-policy", wrap(async (req, res) => ok(res, { ...DEFAULT_ADVANCE_POLICY, ...((await getSetting<object>((await entityOf(req)).id, ADVANCE_POLICY_SETTING)) ?? {}) })));

financeRouter.put(
  "/settings/advance-policy",
  need(P.LEDGER_CONFIGURE),
  validateBody(z.object({ defaultDueDays: z.number().int().min(1).max(90), maxDueDays: z.number().int().min(1).max(180), graceDays: z.number().int().min(0).max(30), reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    const { reason, ...value } = req.Body as { defaultDueDays: number; maxDueDays: number; graceDays: number; reason: string };
    await setSetting((await entityOf(req)).id, ADVANCE_POLICY_SETTING, value, actorFromRequest(req), reason);
    ok(res, value, 200, "Advance policy updated");
  }),
);

// ─── Petty cash ─────────────────────────────────────────────────────────────

async function floatFor(req: Request, opts: { custodianOk?: boolean } = {}) {
  const entity = await entityOf(req);
  const f = await floatSummary((req.Params as { id: string }).id);
  if (!f || f.entityId !== entity.id) throw new ApiError("Petty cash float not found", 404);
  if ((opts.custodianOk && f.custodianId === req.User!.constituentId) || (await checkPermission(req, P.REPORT_READ, inEntity)).allowed) return f;
  throw new ApiError("Petty cash float not found", 404);
}

financeRouter.get("/petty-cash", need(P.REPORT_READ), wrap(async (req, res) => ok(res, await listFloats((await entityOf(req)).id))));

financeRouter.get(
  "/petty-cash/mine",
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    const rows = await dbClient.db.select().from(PettyCashFunds).where(eq(PettyCashFunds.custodianId, req.User!.constituentId));
    ok(res, await Promise.all(rows.filter((f) => f.entityId === entity.id).map((f) => floatSummary(f.id))));
  }),
);

financeRouter.post(
  "/petty-cash",
  need(P.PETTY_CASH_MANAGE),
  validateBody(z.object({ name: z.string().trim().min(2).max(100), location: z.string().trim().max(200).optional(), custodianId: z.uuid(), floatAmount: Money, maxVoucher: Money, fundId: z.uuid().nullish() })),
  wrap(async (req, res) => {
    const f = await createFloat((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, await floatSummary(f.id), 201, "Petty cash float set up; top it up to start");
  }),
);

financeRouter.get("/petty-cash/:id", validateParams(z.object({ id: z.uuid() })), wrap(async (req, res) => ok(res, await floatFor(req, { custodianOk: true }))));

financeRouter.patch(
  "/petty-cash/:id",
  need(P.PETTY_CASH_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(
    z.object({
      name: z.string().trim().min(2).max(100).optional(),
      location: z.string().trim().max(200).nullish(),
      custodianId: z.uuid().optional(),
      floatAmount: Money.optional(),
      maxVoucher: Money.optional(),
      active: z.boolean().optional(),
    }),
  ),
  wrap(async (req, res) => {
    await floatFor(req);
    const f = await updateFloat((req.Params as { id: string }).id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, await floatSummary(f.id), 200, f.active ? "Cash box updated" : "Cash box closed");
  }),
);

financeRouter.get(
  "/petty-cash/:id/counts",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await floatFor(req, { custodianOk: true });
    ok(res, await listCounts((req.Params as { id: string }).id));
  }),
);

financeRouter.get(
  "/petty-cash/:id/vouchers",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await floatFor(req, { custodianOk: true });
    ok(res, await listVouchers((req.Params as { id: string }).id));
  }),
);

financeRouter.post(
  "/petty-cash/:id/top-up",
  need(P.PETTY_CASH_TOPUP),
  idempotent(),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ amount: Money.optional(), from: z.enum(["BANK", "MOMO"]), date: DateStr, reference: z.string().trim().min(3).max(200) })),
  wrap(async (req, res) => {
    await floatFor(req);
    ok(res, await topUpFloat((req.Params as { id: string }).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 200, "Float topped up");
  }),
);

financeRouter.post(
  "/petty-cash/:id/vouchers",
  idempotent(),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(
    z
      .object({
        voucherDate: DateStr,
        payee: z.string().trim().min(1).max(200),
        description: z.string().trim().min(2).max(500),
        amount: Money,
        accountId: z.uuid(),
        receiptId: z.uuid().nullish(),
        receiptKept: z.boolean().optional(),
        justification: z.string().trim().max(1000).nullish(),
        ...DimFields,
      })
      .strict(),
  ),
  wrap(async (req, res) => {
    await floatFor(req, { custodianOk: true });
    const r = await recordVoucher((req.Params as { id: string }).id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, r, 201, `${r.voucher.number} recorded`);
  }),
);

financeRouter.post(
  "/petty-cash/:id/counts",
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ countedAmount: Money.optional(), denominations: z.record(z.string(), z.number().int().min(0)).optional(), witnessId: z.uuid().nullish() })),
  wrap(async (req, res) => {
    await floatFor(req, { custodianOk: true });
    const c = await countCash((req.Params as { id: string }).id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, c, 201, c.status === "MATCHED" ? "Count matches the books" : `Difference of ${c.variance}; the Finance Director must review it`);
  }),
);

financeRouter.post(
  "/petty-cash/counts/:countId/accept",
  need(P.PETTY_CASH_MANAGE),
  validateParams(z.object({ countId: z.uuid() })),
  validateBody(z.object({ note: z.string().trim().min(3).max(1000) })),
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    const [c] = await dbClient.db.select({ fund: PettyCashFunds.entityId }).from(PettyCashCounts).innerJoin(PettyCashFunds, eq(PettyCashCounts.pettyCashFundId, PettyCashFunds.id)).where(eq(PettyCashCounts.id, (req.Params as { countId: string }).countId));
    if (!c || c.fund !== entity.id) throw new ApiError("Cash count not found", 404);
    ok(res, await acceptCount((req.Params as { countId: string }).countId, (req.Body as { note: string }).note, actorFromRequest(req), requestContextFrom(req)), 200, "Difference accepted and posted");
  }),
);

// ─── Suppliers ──────────────────────────────────────────────────────────────

async function vendorFor(req: Request, idParam = "id") {
  const entity = await entityOf(req);
  const v = await getVendor((req.Params as Record<string, string>)[idParam]);
  if (!v || v.entityId !== entity.id) throw new ApiError("Supplier not found", 404);
  return v;
}

financeRouter.get(
  "/vendors",
  need(P.VENDOR_READ),
  validateQuery(z.object({ entity: z.string().optional(), status: z.enum(["PENDING_VERIFICATION", "ACTIVE", "BLOCKED"]).optional() })),
  wrap(async (req, res) => ok(res, await listVendors((await entityOf(req)).id, (req.Query as { status?: string }).status))),
);

financeRouter.get("/vendors/:id", need(P.VENDOR_READ), validateParams(z.object({ id: z.uuid() })), wrap(async (req, res) => ok(res, await vendorFor(req))));

financeRouter.post(
  "/vendors",
  need(P.VENDOR_MANAGE),
  idempotent(),
  validateBody(
    z.object({
      legalName: z.string().trim().min(2).max(200),
      tradingName: z.string().trim().max(200).nullish(),
      kind: z.enum(["COMPANY", "INDIVIDUAL", "NGO", "GOVERNMENT"]),
      tin: z.string().trim().regex(/^[A-Z0-9-]{6,20}$/i, "TINs are 6–20 letters and digits").nullish(),
      registrationNo: z.string().trim().max(50).nullish(),
      email: z.email().nullish(),
      phone: z.string().trim().max(30).nullish(),
      address: z.string().trim().max(500).nullish(),
      whtCategory: z.enum(["GOODS", "SERVICES", "WORKS", "RENT", "EXEMPT"]),
      notes: z.string().trim().max(1000).nullish(),
    }),
  ),
  wrap(async (req, res) => {
    const v = await createVendor((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getVendor(v.id), 201, "Supplier added; someone else must verify it before bills can be approved");
  }),
);

financeRouter.post(
  "/vendors/:id/verify",
  need(P.VENDOR_VERIFY),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ note: z.string().trim().min(5).max(1000) })),
  wrap(async (req, res) => {
    await vendorFor(req);
    await verifyVendor((req.Params as { id: string }).id, (req.Body as { note: string }).note, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getVendor((req.Params as { id: string }).id), 200, "Supplier verified");
  }),
);

financeRouter.patch(
  "/vendors/:id",
  need(P.VENDOR_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(
    z.object({
      legalName: z.string().trim().min(2).max(200).optional(),
      tradingName: z.string().trim().max(200).nullish(),
      kind: z.enum(["COMPANY", "INDIVIDUAL", "NGO", "GOVERNMENT"]).optional(),
      email: z.email().nullish().or(z.literal("")),
      phone: z.string().trim().max(30).nullish(),
      address: z.string().trim().max(500).nullish(),
      whtCategory: z.enum(["GOODS", "SERVICES", "WORKS", "RENT", "EXEMPT"]).optional(),
      notes: z.string().trim().max(1000).nullish(),
    }),
  ),
  wrap(async (req, res) => {
    const before = await vendorFor(req);
    const v = await updateVendor(before.id, req.Body as Parameters<typeof updateVendor>[1], actorFromRequest(req), requestContextFrom(req));
    ok(res, await getVendor(v.id), 200, before.status === "ACTIVE" && v.status === "PENDING_VERIFICATION" ? "Saved. The new name must be verified by someone else before bills can be approved." : "Supplier updated");
  }),
);

financeRouter.post(
  "/vendors/:id/unblock",
  need(P.VENDOR_VERIFY),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(5).max(1000) })),
  wrap(async (req, res) => {
    await vendorFor(req);
    await unblockVendor((req.Params as { id: string }).id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getVendor((req.Params as { id: string }).id), 200, "Supplier unblocked");
  }),
);

financeRouter.get(
  "/vendors/:id/history",
  need(P.VENDOR_READ),
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    const v = await vendorFor(req);
    ok(res, await vendorHistory(v.entityId, v.id));
  }),
);

financeRouter.post(
  "/vendors/:id/block",
  need(P.VENDOR_VERIFY),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(5).max(1000) })),
  wrap(async (req, res) => {
    await vendorFor(req);
    await blockVendor((req.Params as { id: string }).id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getVendor((req.Params as { id: string }).id), 200, "Supplier blocked");
  }),
);

financeRouter.post(
  "/vendors/:id/payment-details",
  need(P.VENDOR_MANAGE),
  idempotent(),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(
    z.object({
      kind: z.enum(["BANK", "MOMO"]),
      provider: z.string().trim().min(2).max(100),
      providerCode: z.string().trim().max(20).nullish(),
      branch: z.string().trim().max(100).nullish(),
      accountName: z.string().trim().min(2).max(200),
      accountNumber: z.string().trim().min(6).max(30),
      evidence: z.string().trim().max(1000).nullish(),
    }),
  ),
  wrap(async (req, res) => {
    await vendorFor(req);
    const m = await proposePaymentMethod((req.Params as { id: string }).id, req.Body, actorFromRequest(req), requestContextFrom(req));
    const flags = (m.riskFlags as { code: string }[] | null) ?? [];
    ok(res, await getVendor(m.vendorId), 201, `Payment details sent for approval${flags.length ? ` (flags: ${flags.map((f) => f.code).join(", ")})` : ""}. Call the supplier on the number already on file to confirm.`);
  }),
);

financeRouter.get("/vendor-payment-changes", need(P.VENDOR_BANK_APPROVE), wrap(async (req, res) => ok(res, await pendingPaymentDetailChanges((await entityOf(req)).id))));

async function methodInEntity(req: Request) {
  const entity = await entityOf(req);
  const [m] = await dbClient.db
    .select({ id: VendorPaymentMethods.id, entityId: Vendors.entityId })
    .from(VendorPaymentMethods)
    .innerJoin(Vendors, eq(VendorPaymentMethods.vendorId, Vendors.id))
    .where(eq(VendorPaymentMethods.id, (req.Params as { methodId: string }).methodId));
  if (!m || m.entityId !== entity.id) throw new ApiError("Payment details not found", 404);
  return m.id;
}

financeRouter.post(
  "/vendor-payment-details/:methodId/approve",
  need(P.VENDOR_BANK_APPROVE),
  validateParams(z.object({ methodId: z.uuid() })),
  validateBody(z.object({ verificationMethod: z.enum(["CALLBACK", "BANK_LETTER", "IN_PERSON"]), note: z.string().trim().min(10).max(1000), confirmNameMismatch: z.boolean().optional() })),
  wrap(async (req, res) => {
    const id = await methodInEntity(req);
    const m = await approvePaymentMethod(id, req.Body, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getVendor(m.vendorId), 200, `Approved. Payments can use these details from ${m.activeFrom?.toISOString()}.`);
  }),
);

financeRouter.post(
  "/vendor-payment-details/:methodId/reject",
  need(P.VENDOR_BANK_APPROVE),
  validateParams(z.object({ methodId: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(5).max(1000) })),
  wrap(async (req, res) => {
    const id = await methodInEntity(req);
    const m = await rejectPaymentMethod(id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getVendor(m.vendorId), 200, "Payment details rejected");
  }),
);

financeRouter.post(
  "/vendor-payment-details/:methodId/reveal",
  need(P.VENDOR_BANK_REVEAL),
  validateParams(z.object({ methodId: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(5).max(500) })),
  wrap(async (req, res) => {
    const id = await methodInEntity(req);
    res.setHeader("Cache-Control", "no-store");
    ok(res, { accountNumber: await revealPaymentNumber(id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req)) });
  }),
);

// ─── Tax codes ──────────────────────────────────────────────────────────────

financeRouter.get("/tax-codes", need(P.COA_READ), wrap(async (req, res) => ok(res, await listTaxCodes((await entityOf(req)).id))));

financeRouter.post(
  "/tax-codes/:id/confirm",
  need(P.TAX_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ note: z.string().trim().min(5).max(1000) })),
  wrap(async (req, res) => ok(res, await confirmTaxCode((req.Params as { id: string }).id, (req.Body as { note: string }).note, actorFromRequest(req), requestContextFrom(req)), 200, "Rate confirmed and active")),
);

financeRouter.post(
  "/tax-codes/rates",
  need(P.TAX_MANAGE),
  validateBody(z.object({ code: z.string().trim().min(2).max(40), ratePercent: z.string().regex(/^\d{1,2}(\.\d{1,4})?$/), effectiveFrom: DateStr, note: z.string().trim().min(5).max(1000) })),
  wrap(async (req, res) => ok(res, await newTaxRate((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 201, "New rate recorded")),
);

// ─── Bills ──────────────────────────────────────────────────────────────────

const BillLine = z.object({ description: z.string().trim().min(2).max(500), amount: Money, accountId: z.uuid(), ...DimFields }).strict();
const BillBody = z.object({
  vendorId: z.uuid(),
  vendorInvoiceNo: z.string().trim().min(1).max(60),
  invoiceDate: DateStr,
  dueDate: DateStr.optional(),
  spendRequestId: z.uuid().nullish(),
  documentReceiptId: z.uuid().nullish(),
  justification: z.string().trim().max(1000).nullish(),
  lines: z.array(BillLine).min(1).max(200),
});

async function billFor(req: Request) {
  const entity = await entityOf(req);
  const b = await getBill((req.Params as { id: string }).id);
  if (!b || b.entityId !== entity.id) throw new ApiError("Bill not found", 404);
  if ((await checkPermission(req, P.BILL_READ, inEntity)).allowed) return b;
  if (b.workflowInstanceId) {
    const tasks = await listMyTasks(actorFromRequest(req), 500);
    if (tasks.some((t) => t.instance.id === b.workflowInstanceId)) return b;
  }
  throw new ApiError("Bill not found", 404);
}

financeRouter.get(
  "/bills",
  need(P.BILL_READ),
  validateQuery(z.object({ entity: z.string().optional(), vendorId: z.uuid().optional(), status: z.string().max(30).optional(), limit: z.coerce.number().int().min(1).max(500).optional() })),
  wrap(async (req, res) => ok(res, await listBills({ ...(req.Query as object), entityId: (await entityOf(req)).id }))),
);

/** Approved bills with something still free to put on a payment voucher. */
financeRouter.get(
  "/bills/payable",
  need(P.BILL_READ),
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    const rows = [...(await listBills({ entityId: entity.id, status: "APPROVED", limit: 500 })), ...(await listBills({ entityId: entity.id, status: "PARTIALLY_PAID", limit: 500 }))];
    const free = await freeToPay(rows.map((r) => r.bill.id));
    const out = await Promise.all(rows.filter((r) => free.get(r.bill.id) !== "0.00").map(async (r) => ({ ...(await getBill(r.bill.id))!, freeToPay: free.get(r.bill.id)! })));
    ok(res, out.sort((a, b) => a.dueDate.localeCompare(b.dueDate)));
  }),
);

financeRouter.get(
  "/bills/:id",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    const b = await billFor(req);
    ok(res, { ...b, freeToPay: (await freeToPay([b.id])).get(b.id) ?? "0.00" });
  }),
);

financeRouter.post(
  "/bills",
  need(P.BILL_MANAGE),
  idempotent(),
  validateBody(BillBody),
  wrap(async (req, res) => {
    const b = await createBill((await entityOf(req)).id, req.Body as z.infer<typeof BillBody>, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getBill(b.id), 201, "Draft bill saved");
  }),
);

financeRouter.put(
  "/bills/:id",
  need(P.BILL_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(BillBody),
  wrap(async (req, res) => {
    await billFor(req);
    const b = await updateBill((req.Params as { id: string }).id, req.Body as z.infer<typeof BillBody>, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getBill(b.id));
  }),
);

financeRouter.post(
  "/bills/:id/submit",
  need(P.BILL_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await billFor(req);
    const { bill, flags } = await submitBill((req.Params as { id: string }).id, actorFromRequest(req), requestContextFrom(req));
    ok(res, { bill: await getBill(bill.id), flags }, 200, bill.status === "APPROVED" ? `${bill.number} approved` : `${bill.number} sent for approval`);
  }),
);

financeRouter.post(
  "/bills/:id/cancel",
  need(P.BILL_MANAGE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    await billFor(req);
    ok(res, await cancelBill((req.Params as { id: string }).id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req)));
  }),
);

for (const [path, decision] of [["approve", "APPROVE"], ["reject", "REJECT"], ["return", "RETURN"]] as const) {
  financeRouter.post(
    `/bills/:id/${path}`,
    validateParams(z.object({ id: z.uuid() })),
    validateBody(z.object({ comment: z.string().trim().max(1000).optional() })),
    wrap(async (req, res) => {
      const b = await billFor(req);
      const { bill, outcome } = await decideBill(b.id, decision, (req.Body as { comment?: string }).comment, actorFromRequest(req), getAuthState(req), requestContextFrom(req));
      if (outcome === "INVALIDATED") throw new ApiError("The bill changed after it was submitted; it went back to draft.", 409, "INVALIDATED");
      ok(res, await getBill(bill.id), 200, outcome === "APPROVED" ? `${bill.number} approved and posted to payables` : outcome === "PENDING" ? "Approved; sent to the next approver" : `Bill ${outcome.toLowerCase()}`);
    }),
  );
}

financeRouter.get(
  "/reports/ap-aging",
  need(P.BILL_READ),
  validateQuery(z.object({ entity: z.string().optional(), asOf: DateStr.optional() })),
  wrap(async (req, res) => ok(res, await apAging((await entityOf(req)).id, (req.Query as { asOf?: string }).asOf ?? new Date().toISOString().slice(0, 10)))),
);

// ─── Payments ───────────────────────────────────────────────────────────────

const Reason = z.object({ reason: z.string().trim().min(5).max(500) });
const IdParam = validateParams(z.object({ id: z.uuid() }));

financeRouter.get(
  "/payouts/status",
  need(P.PAYMENT_READ),
  wrap(async (req, res) => {
    const entity = await entityOf(req);
    ok(res, { frozen: await payoutsFrozen(entity.id), policy: { ...DEFAULT_PAYMENT_POLICY, ...((await getSetting<object>(entity.id, PAYMENT_POLICY_SETTING)) ?? {}) } });
  }),
);

financeRouter.post(
  "/payouts/freeze",
  need(P.PAYOUTS_FREEZE),
  validateBody(Reason),
  wrap(async (req, res) =>
    ok(res, await setPayoutsFrozen((await entityOf(req)).id, true, (req.Body as { reason: string }).reason, actorFromRequest(req)), 200, "All outgoing payments are frozen"),
  ),
);

// Unfreezing is a Finance Director decision (ledger configuration), not the treasurer's.
financeRouter.post(
  "/payouts/unfreeze",
  need(P.LEDGER_CONFIGURE),
  validateBody(Reason),
  wrap(async (req, res) => ok(res, await setPayoutsFrozen((await entityOf(req)).id, false, (req.Body as { reason: string }).reason, actorFromRequest(req)), 200, "Payouts resumed")),
);

financeRouter.put(
  "/settings/payment-policy",
  need(P.LEDGER_CONFIGURE),
  validateBody(
    z.object({
      dualReleaseAbove: Money,
      verifyAfterMinutes: z.number().int().min(5).max(1440),
      maxSendAttempts: z.number().int().min(1).max(10),
      reason: z.string().trim().min(3).max(500),
    }),
  ),
  wrap(async (req, res) => {
    const { reason, ...policy } = req.Body as typeof DEFAULT_PAYMENT_POLICY & { reason: string };
    await setSetting((await entityOf(req)).id, PAYMENT_POLICY_SETTING, policy, actorFromRequest(req), reason);
    ok(res, policy);
  }),
);

async function voucherFor(req: Request) {
  const entity = await entityOf(req);
  const v = await getVoucher((req.Params as { id: string }).id);
  if (!v || v.entityId !== entity.id) throw new ApiError("Payment voucher not found", 404);
  if ((await checkPermission(req, P.PAYMENT_READ, inEntity)).allowed) return v;
  if (v.workflowInstanceId) {
    const tasks = await listMyTasks(actorFromRequest(req), 500);
    if (tasks.some((t) => t.instance.id === v.workflowInstanceId)) return v;
  }
  throw new ApiError("Payment voucher not found", 404);
}

const VoucherBody = z.object({
  vendorId: z.uuid(),
  purpose: z.string().trim().min(3).max(500),
  items: z.array(z.object({ billId: z.uuid(), amount: Money.optional() }).strict()).min(1).max(100),
});

financeRouter.get(
  "/payment-vouchers",
  need(P.PAYMENT_READ),
  validateQuery(z.object({ entity: z.string().optional(), status: z.string().max(30).optional(), vendorId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(500).optional() })),
  wrap(async (req, res) => ok(res, await listPaymentVouchers({ ...(req.Query as object), entityId: (await entityOf(req)).id }))),
);

financeRouter.get("/payment-vouchers/:id", IdParam, wrap(async (req, res) => ok(res, await voucherFor(req))));

financeRouter.post(
  "/payment-vouchers",
  need(P.PAYMENT_PREPARE),
  idempotent(),
  validateBody(VoucherBody),
  wrap(async (req, res) => {
    const v = await createVoucher((await entityOf(req)).id, req.Body as z.infer<typeof VoucherBody>, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getVoucher(v.id), 201, "Draft payment voucher saved");
  }),
);

financeRouter.post(
  "/payment-vouchers/:id/submit",
  need(P.PAYMENT_PREPARE),
  IdParam,
  wrap(async (req, res) => {
    await voucherFor(req);
    const v = await submitVoucher((req.Params as { id: string }).id, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getVoucher(v.id), 200, v.status === "APPROVED" ? `${v.number} approved` : `${v.number} sent for approval`);
  }),
);

financeRouter.post(
  "/payment-vouchers/:id/cancel",
  need(P.PAYMENT_PREPARE),
  IdParam,
  validateBody(Reason),
  wrap(async (req, res) => {
    await voucherFor(req);
    ok(res, await cancelVoucher((req.Params as { id: string }).id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req)));
  }),
);

for (const [path, decision] of [["approve", "APPROVE"], ["reject", "REJECT"], ["return", "RETURN"]] as const) {
  financeRouter.post(
    `/payment-vouchers/:id/${path}`,
    IdParam,
    validateBody(z.object({ comment: z.string().trim().max(1000).optional() })),
    wrap(async (req, res) => {
      const v = await voucherFor(req);
      const { voucher, outcome } = await decideVoucher(v.id, decision, (req.Body as { comment?: string }).comment, actorFromRequest(req), getAuthState(req), requestContextFrom(req));
      if (outcome === "INVALIDATED") throw new ApiError("The voucher changed after it was submitted; it went back to draft.", 409, "INVALIDATED");
      ok(res, await getVoucher(voucher.id), 200, outcome === "APPROVED" ? `${voucher.number} approved for payment` : outcome === "PENDING" ? "Approved; sent to the next approver" : `Voucher ${outcome.toLowerCase()}`);
    }),
  );
}

async function batchFor(req: Request) {
  const entity = await entityOf(req);
  const b = await getBatch((req.Params as { id: string }).id);
  if (!b || b.entityId !== entity.id) throw new ApiError("Payment batch not found", 404);
  return b;
}

const BatchBody = z
  .object({ voucherIds: z.array(z.uuid()).min(1).max(200), rail: z.enum(["PAYSTACK", "MANUAL"]), sourceAccount: z.enum(["BANK", "MOMO"]).optional() })
  .refine((b) => b.rail === "PAYSTACK" || !!b.sourceAccount, { message: "Manual batches need a sourceAccount", path: ["sourceAccount"] });

financeRouter.get(
  "/payment-batches",
  need(P.PAYMENT_READ),
  validateQuery(z.object({ entity: z.string().optional(), status: z.string().max(30).optional() })),
  wrap(async (req, res) => ok(res, await listBatches((await entityOf(req)).id, (req.Query as { status?: string }).status))),
);

financeRouter.get(
  "/payment-batches/:id",
  need(P.PAYMENT_READ),
  IdParam,
  wrap(async (req, res) => {
    const b = await batchFor(req);
    ok(res, { ...b, conflictedForMe: await isConflictedForBatch(b.id, req.User!.constituentId) });
  }),
);

financeRouter.post(
  "/payment-batches",
  need(P.PAYMENT_PREPARE),
  idempotent(),
  validateBody(BatchBody),
  wrap(async (req, res) => {
    const b = await createBatch((await entityOf(req)).id, req.Body as z.infer<typeof BatchBody>, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getBatch(b.id), 201, `${b.number} ready for release${b.requiredReleasers > 1 ? " by two people" : ""}`);
  }),
);

financeRouter.post(
  "/payment-batches/:id/release",
  need(P.PAYMENT_RELEASE),
  IdParam,
  wrap(async (req, res) => {
    const b = await batchFor(req);
    const r = await releaseBatch(b.id, actorFromRequest(req), getAuthState(req), requestContextFrom(req));
    const msg = r.waitingForReleasers
      ? "Signed; a second person must also release this batch"
      : `${b.number} released${r.held.length ? `; ${r.held.length} payment(s) held for review` : ""}`;
    ok(res, { batch: await getBatch(b.id), held: r.held }, 200, msg);
  }),
);

financeRouter.post(
  "/payment-batches/:id/cancel",
  need(P.PAYMENT_PREPARE),
  IdParam,
  validateBody(Reason),
  wrap(async (req, res) => {
    const b = await batchFor(req);
    await cancelBatch(b.id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req));
    ok(res, await getBatch(b.id));
  }),
);

async function paymentInEntity(req: Request): Promise<string> {
  const entity = await entityOf(req);
  const [p] = await dbClient.db.select({ id: Payments.id, entityId: Payments.entityId }).from(Payments).where(eq(Payments.id, (req.Params as { id: string }).id));
  if (!p || p.entityId !== entity.id) throw new ApiError("Payment not found", 404);
  return p.id;
}

financeRouter.post(
  "/payments/:id/confirm",
  need(P.PAYMENT_RELEASE),
  IdParam,
  validateBody(z.object({ reference: z.string().trim().min(3).max(120) })),
  wrap(async (req, res) => {
    const id = await paymentInEntity(req);
    ok(res, await confirmManualPayment(id, (req.Body as { reference: string }).reference, actorFromRequest(req), getAuthState(req), requestContextFrom(req)), 200, "Payment recorded and posted");
  }),
);

financeRouter.post(
  "/payments/:id/fail",
  need(P.PAYMENT_RELEASE),
  IdParam,
  validateBody(Reason),
  wrap(async (req, res) => {
    const id = await paymentInEntity(req);
    ok(res, await failManualPayment(id, (req.Body as { reason: string }).reason, actorFromRequest(req), requestContextFrom(req)), 200, "Marked failed; the voucher can go in another batch");
  }),
);

financeRouter.use(documentsRouter);
financeRouter.use(bankRouter);
financeRouter.use(reportsRouter);
financeRouter.use(fundingRouter);
financeRouter.use(incomeRouter);
financeRouter.use(workspaceRouter);

export default financeRouter;
