/**
 * /api/v1/finance: the general ledger.
 *
 * Every route needs an MFA-verified session (finance permissions are AAL2)
 * and is scoped to a legal entity: `?entity=GH` (default GH).
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { authenticate } from "@/shared/middlewares/auth";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import {
  actorFromRequest,
  getAuthState,
  idempotent,
  requestContextFrom,
  requirePermission,
  type PolicyContext,
} from "@/modules/core/public";
import { FinancePermissions as P } from "../../policies";
import { createAccount, createFund, listAccounts, listFunds, updateAccount } from "../../services/accounts";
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
import { ensureFiscalYear, getEntityByCode, getSetting, setSetting, SettingKeys, setupLedger, type EntityRow } from "../../services/setup";

const financeRouter = Router();
financeRouter.use(authenticate);

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) =>
  res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);

// ─── Entity scoping ─────────────────────────────────────────────────────────
const ENTITY = Symbol("finance.entity");
type WithEntity = Request & { [ENTITY]?: EntityRow };

async function entityOf(req: Request): Promise<EntityRow> {
  const r = req as WithEntity;
  if (!r[ENTITY]) {
    const raw = (req.query.entity as string | undefined) ?? "GH";
    if (!/^[A-Z]{2,10}$/.test(raw)) throw new ApiError("entity must be an entity code such as GH", 400);
    r[ENTITY] = await getEntityByCode(raw);
  }
  return r[ENTITY]!;
}
const inEntity = async (req: Request): Promise<PolicyContext> => ({ scope: { type: "entity", id: (await entityOf(req)).id } });
const need = (permission: string) => requirePermission(permission, inEntity);

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const Money = z.string().regex(/^(0|[1-9]\d{0,14})(\.\d{1,4})?$/, "Amounts are decimal strings, e.g. 1250.00");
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

financeRouter.post(
  "/funds",
  need(P.FUND_MANAGE),
  validateBody(
    z.object({
      code: z.string().regex(/^[A-Z0-9_]{2,20}$/),
      name: z.string().trim().min(2).max(120),
      restriction: z.enum(["UNRESTRICTED", "TEMP_PURPOSE", "TEMP_TIME", "PERMANENT"]),
      purpose: z.string().trim().max(500).optional(),
      startDate: DateStr.optional(),
      endDate: DateStr.optional(),
    }),
  ),
  wrap(async (req, res) => ok(res, await createFund((await entityOf(req)).id, req.Body, actorFromRequest(req), requestContextFrom(req)), 201)),
);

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
    }),
  ),
  wrap(async (req, res) => ok(res, await listJournals({ ...(req.Query as object), entityId: (await entityOf(req)).id }))),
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

export default financeRouter;
