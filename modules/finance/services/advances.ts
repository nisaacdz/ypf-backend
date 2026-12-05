/**
 * Cash advances (imprest): money handed out before it's spent.
 *
 *   draft → submit (no overdue advances; budget check; CA-GH-2026-000001)
 *         → approval (finance.cash_advance, DoA bands) → APPROVED (commitment)
 *         → disbursed by treasury        Dr 1230 staff advances  Cr bank/MoMo/petty cash
 *         → retired with an expense claim linked to the advance
 *              (claims.ts: Dr expenses  Cr 1230 up to what's outstanding, Cr 2150 any excess)
 *         → unused cash refunded         Dr bank/MoMo/petty cash  Cr 1230
 *         → RETIRED when nothing is outstanding
 *
 * Someone with an overdue advance can't get another until it's retired.
 * Disbursing and receiving refunds can't be done by the holder or an approver.
 */
import { and, desc, eq, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import {
  decide,
  getInstanceDetail,
  nextDocumentNumber,
  publishEvent,
  recordAuditEvent,
  submitForApproval,
  systemActor,
  type Actor,
  type ApprovalDecision,
  type RequestContext,
  type SessionAuthState,
  type Tx,
} from "@/modules/core/public";
import { Accounts, CashAdvances, Commitments, ExpenseClaims } from "../db/schema";
import { BUDGET_DIMS, type DimValues } from "../domain/budget";
import { validateJournalLines } from "../domain/journal";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import { compare, fromUnits, isMoney, normalise, toUnits } from "../domain/money";
import { FinanceWorkflows } from "../policies";
import { checkAvailability, fiscalYearFor, lockBudget } from "./availability";
import { withDefaultFund } from "./accounts";
import { accountIdByCode, cashSourcesOf, cashTarget, type CashSource } from "./cash";
import { attachmentsOf, documentNotes, setAttachments } from "./documents";
import { postSystemJournal } from "./journals";
import { getEntityById, getSetting } from "./setup";
import { approvalScope } from "./spendRequests";

export type AdvanceRow = typeof CashAdvances.$inferSelect;

export const ADVANCE_POLICY_SETTING = "advance_policy";
export const ADVANCE_SOURCE = "finance.cash_advance";

export interface AdvancePolicy {
  /** Retirement due this many days after the request date, unless set. */
  defaultDueDays: number;
  /** Longest allowed time to retire. */
  maxDueDays: number;
  /** Days after the due date before new advances are blocked. */
  graceDays: number;
}
export const DEFAULT_ADVANCE_POLICY: AdvancePolicy = { defaultDueDays: 14, maxDueDays: 60, graceDays: 3 };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const localToday = (tz: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export function outstanding(a: Pick<AdvanceRow, "disbursedAmount" | "retiredAmount" | "refundedAmount">): string {
  return fromUnits(toUnits(normalise(a.disbursedAmount)) - toUnits(normalise(a.retiredAmount)) - toUnits(normalise(a.refundedAmount)));
}

async function policy(entityId: string, db: Tx | typeof dbClient.db): Promise<AdvancePolicy> {
  return { ...DEFAULT_ADVANCE_POLICY, ...((await getSetting<Partial<AdvancePolicy>>(entityId, ADVANCE_POLICY_SETTING, db)) ?? {}) };
}

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("This action needs a person", 400);
  return actor.constituentId;
}

export interface AdvanceInput extends DimValues {
  purpose: string;
  amount: string;
  accountId: string;
  requestDate?: string;
  dueDate?: string;
  /** Quotes and notes (receipts uploaded with purpose ATTACHMENT). Omit to keep the current ones. */
  attachmentIds?: string[];
}

async function validate(db: Tx | typeof dbClient.db, entityId: string, input: AdvanceInput, pol: AdvancePolicy, today: string) {
  if (!input.purpose.trim()) throw new ApiError("Say what the advance is for", 400);
  if (!isMoney(input.amount) || toUnits(input.amount) <= 0n) throw new ApiError("The amount must be a positive decimal", 422, "INVALID_ADVANCE");
  const requestDate = input.requestDate ?? today;
  const dueDate = input.dueDate ?? addDays(requestDate, pol.defaultDueDays);
  if (!DATE.test(requestDate) || !DATE.test(dueDate)) throw new ApiError("Dates must be YYYY-MM-DD", 400);
  if (dueDate < requestDate) throw new ApiError("The retirement date can't be before the request date", 422, "INVALID_ADVANCE");
  if (dueDate > addDays(requestDate, pol.maxDueDays)) throw new ApiError(`Advances must be retired within ${pol.maxDueDays} days`, 422, "INVALID_ADVANCE");
  const [account] = await db.select().from(Accounts).where(and(eq(Accounts.entityId, entityId), eq(Accounts.id, input.accountId)));
  if (!account || (account.type !== "EXPENSE" && account.type !== "ASSET")) throw new ApiError("Choose the expense account the money will be spent on", 422, "INVALID_ADVANCE");
  const v = validateJournalLines([{ ...input, debit: input.amount }, { accountId: "__balancing__", credit: "0" }], new Map([[account.id, account]]));
  const problem = v.problems.find((p) => p.line === 1);
  if (problem) throw new ApiError(problem.message, 422, "INVALID_ADVANCE");
  return { requestDate, dueDate };
}

export async function createAdvance(entityId: string, input: AdvanceInput, actor: Actor, request?: RequestContext): Promise<AdvanceRow> {
  const by = requireUser(actor);
  const entity = await getEntityById(entityId);
  return dbClient.db.transaction(async (tx) => {
    [input] = await withDefaultFund(tx, entityId, [input]);
    const { requestDate, dueDate } = await validate(tx, entityId, input, await policy(entityId, tx), localToday(entity.timezone));
    const [row] = await tx
      .insert(CashAdvances)
      .values({
        entityId,
        holderId: by,
        purpose: input.purpose.trim(),
        amount: normalise(input.amount),
        currency: entity.baseCurrency,
        requestDate,
        dueDate,
        accountId: input.accountId,
        ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, input[d] ?? null])),
      })
      .returning();
    if (input.attachmentIds?.length) await setAttachments(tx, "finance.cash_advance", row.id, entityId, input.attachmentIds, actor);
    await recordAuditEvent(tx, { actor, module: "finance", action: "cash_advance.drafted", resource: { type: "cash_advance", id: row.id }, after: input, request });
    return row;
  });
}

/** Changes a draft (e.g. after an approver sent it back). Only the requester can. */
export async function updateAdvance(id: string, input: AdvanceInput, actor: Actor, request?: RequestContext): Promise<AdvanceRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const a = await lockAdvance(tx, id);
    if (a.status !== "DRAFT") throw new ApiError("Only drafts can be edited", 409, "NOT_DRAFT");
    if (a.holderId !== by) throw new ApiError("Only the requester can edit this advance", 403);
    const entity = await getEntityById(a.entityId, tx);
    [input] = await withDefaultFund(tx, a.entityId, [input]);
    const { requestDate, dueDate } = await validate(tx, a.entityId, { ...input, requestDate: input.requestDate ?? a.requestDate }, await policy(a.entityId, tx), localToday(entity.timezone));
    const [row] = await tx
      .update(CashAdvances)
      .set({
        purpose: input.purpose.trim(),
        amount: normalise(input.amount),
        requestDate,
        dueDate,
        accountId: input.accountId,
        ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, input[d] ?? null])),
        updatedAt: new Date(),
      })
      .where(eq(CashAdvances.id, id))
      .returning();
    if (input.attachmentIds) await setAttachments(tx, "finance.cash_advance", id, a.entityId, input.attachmentIds, actor);
    await recordAuditEvent(tx, { actor, module: "finance", action: "cash_advance.updated", resource: { type: "cash_advance", id }, after: input, request });
    return row;
  });
}

async function lockAdvance(tx: Tx, id: string): Promise<AdvanceRow> {
  const [a] = await tx.select().from(CashAdvances).where(eq(CashAdvances.id, id)).for("update");
  if (!a) throw new ApiError("Cash advance not found", 404);
  return a;
}

/** Disbursed advances past due + grace with money still outstanding. */
export async function overdueAdvancesOf(db: Tx | typeof dbClient.db, holderId: string, today: string, graceDays: number): Promise<AdvanceRow[]> {
  const cutoff = addDays(today, -graceDays);
  const rows = await db
    .select()
    .from(CashAdvances)
    .where(and(eq(CashAdvances.holderId, holderId), eq(CashAdvances.status, "DISBURSED"), lt(CashAdvances.dueDate, cutoff)));
  return rows.filter((a) => toUnits(outstanding(a)) > 0n);
}

const proposed = (a: AdvanceRow) => [{ accountId: a.accountId, amount: normalise(a.amount), ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, a[d]])) }];

function enforce(av: Awaited<ReturnType<typeof checkAvailability>>) {
  if (av.fundExceeded) {
    const f = av.funds.find((x) => !x.ok)!;
    throw new ApiError(`Fund ${f.code} only has ${f.available} available.`, 422, "FUND_EXCEEDED");
  }
  if (av.overBudget && av.controlLevel === "HARD") {
    const g = av.groups[0];
    throw new ApiError(g.budgeted ? `This would exceed the budget: ${g.available} left on the line.` : "This spending has no budget line.", 422, "BUDGET_EXCEEDED");
  }
}

export async function submitAdvance(id: string, actor: Actor, request?: RequestContext): Promise<AdvanceRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const a = await lockAdvance(tx, id);
    if (a.status !== "DRAFT") throw new ApiError("Only drafts can be submitted", 409, "NOT_DRAFT");
    if (a.holderId !== by) throw new ApiError("Only the person requesting the advance can submit it", 403);
    const entity = await getEntityById(a.entityId, tx);
    const pol = await policy(a.entityId, tx);
    const overdue = await overdueAdvancesOf(tx, by, localToday(entity.timezone), pol.graceDays);
    if (overdue.length > 0) {
      throw new ApiError(`Retire ${overdue.map((o) => o.number).join(", ")} before asking for another advance.`, 409, "OVERDUE_ADVANCE");
    }
    const fy = await fiscalYearFor(tx, a.entityId, a.requestDate);
    await lockBudget(tx, a.entityId, fy.id);
    const av = await checkAvailability(tx, a.entityId, a.requestDate, proposed(a));
    enforce(av);
    const number = a.number ?? (await nextDocumentNumber(tx, { docType: "CA", scope: entity.code, period: String(fy.year) })).number;
    const { instance } = await submitForApproval(
      {
        docType: FinanceWorkflows.CASH_ADVANCE,
        resource: { id },
        facts: {
          amount: { value: normalise(a.amount), currency: a.currency },
          scope: approvalScope(a.entityId, [a]),
          createdBy: a.holderId,
          overBudget: av.overBudget,
          contentHash: JSON.stringify([a.purpose, normalise(a.amount), a.accountId, a.requestDate, a.dueDate, ...BUDGET_DIMS.map((d) => a[d])]),
        },
        actor,
        request,
      },
      tx,
    );
    const [pending] = await tx
      .update(CashAdvances)
      .set({ status: "PENDING_APPROVAL", number, overBudget: av.overBudget, workflowInstanceId: instance.id, updatedAt: new Date() })
      .where(eq(CashAdvances.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "cash_advance.submitted", resource: { type: "cash_advance", id }, metadata: { number, amount: normalise(a.amount) }, request });
    if (instance.status === "APPROVED") return approve(tx, pending, actor, request);
    return pending;
  });
}

async function approve(tx: Tx, a: AdvanceRow, actor: Actor, request?: RequestContext): Promise<AdvanceRow> {
  enforce(await checkAvailability(tx, a.entityId, a.requestDate, proposed(a)));
  const fy = await fiscalYearFor(tx, a.entityId, a.requestDate);
  await tx.insert(Commitments).values({
    entityId: a.entityId,
    fiscalYearId: fy.id,
    sourceType: ADVANCE_SOURCE,
    sourceId: a.id,
    accountId: a.accountId,
    amount: normalise(a.amount),
    ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, a[d]])),
  });
  const [row] = await tx.update(CashAdvances).set({ status: "APPROVED", updatedAt: new Date() }).where(eq(CashAdvances.id, a.id)).returning();
  await recordAuditEvent(tx, { actor, module: "finance", action: "cash_advance.approved", resource: { type: "cash_advance", id: a.id }, metadata: { number: a.number }, request });
  await publishEvent(tx, { type: "finance.cash_advance.approved", aggregate: { type: "cash_advance", id: a.id }, payload: { id: a.id, number: a.number, holderId: a.holderId, amount: normalise(a.amount) }, actor });
  return row;
}

export async function decideAdvance(
  id: string,
  decision: ApprovalDecision,
  comment: string | undefined,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
): Promise<{ advance: AdvanceRow; outcome: string }> {
  return dbClient.db.transaction(async (tx) => {
    const a = await lockAdvance(tx, id);
    if (a.status !== "PENDING_APPROVAL" || !a.workflowInstanceId) throw new ApiError("This advance isn't waiting for approval", 409, "NOT_PENDING");
    const fy = await fiscalYearFor(tx, a.entityId, a.requestDate);
    await lockBudget(tx, a.entityId, fy.id);
    const submitted = (await tx.execute<{ facts: Record<string, unknown> }>(sql`SELECT facts FROM core.workflow_instances WHERE id = ${a.workflowInstanceId}`))[0].facts;
    const outcome = await decide(
      {
        instanceId: a.workflowInstanceId,
        decision,
        comment,
        currentFacts: {
          ...submitted,
          amount: { value: normalise(a.amount), currency: a.currency },
          contentHash: JSON.stringify([a.purpose, normalise(a.amount), a.accountId, a.requestDate, a.dueDate, ...BUDGET_DIMS.map((d) => a[d])]),
        },
        actor,
        auth,
        request,
      },
      tx,
    );
    if (outcome.status === "APPROVED") return { advance: await approve(tx, a, actor, request), outcome: outcome.status };
    let row = a;
    if (outcome.status === "REJECTED") [row] = await tx.update(CashAdvances).set({ status: "REJECTED", updatedAt: new Date() }).where(eq(CashAdvances.id, id)).returning();
    else if (outcome.status === "RETURNED" || outcome.status === "INVALIDATED") {
      [row] = await tx.update(CashAdvances).set({ status: "DRAFT", workflowInstanceId: null, updatedAt: new Date() }).where(eq(CashAdvances.id, id)).returning();
    }
    return { advance: row, outcome: outcome.status };
  });
}

async function assertTreasuryIndependent(a: AdvanceRow, by: string) {
  if (a.holderId === by) throw new ApiError("You can't handle the cash for your own advance", 403, "SOD_SELF_APPROVAL");
  const detail = a.workflowInstanceId ? await getInstanceDetail(a.workflowInstanceId) : null;
  if (detail?.decisions.some((d) => d.decidedBy === by || d.onBehalfOf === by)) {
    throw new ApiError("Someone who approved this advance can't also handle its cash", 403, "SOD_PRIOR_STEP");
  }
}

export interface CashMovement {
  source: CashSource;
  pettyCashFundId?: string | null;
  date: string;
  reference: string;
}

export async function disburseAdvance(id: string, input: CashMovement, actor: Actor, request?: RequestContext): Promise<AdvanceRow> {
  const by = requireUser(actor);
  if (!DATE.test(input.date)) throw new ApiError("date must be YYYY-MM-DD", 400);
  if (!input.reference.trim()) throw new ApiError("A payment reference is required", 400);
  return dbClient.db.transaction(async (tx) => {
    const a = await lockAdvance(tx, id);
    if (a.status !== "APPROVED") throw new ApiError(`Only approved advances can be paid out (this one is ${a.status.toLowerCase()})`, 409);
    await assertTreasuryIndependent(a, by);
    const cash = await cashTarget(tx, a.entityId, input.source, input.pettyCashFundId);
    const advancesAccount = await accountIdByCode(tx, a.entityId, POSTING_ACCOUNTS.STAFF_ADVANCES);
    const { entry } = await postSystemJournal(
      tx,
      {
        entityId: a.entityId,
        postingDate: input.date,
        memo: `Cash advance ${a.number} paid out (${input.reference.trim()})`,
        source: { type: ADVANCE_SOURCE, id: a.id },
        lines: [
          { accountId: advancesAccount, debit: normalise(a.amount), description: `${a.number}: ${a.purpose}`.slice(0, 500), dims: { advance: a.id } },
          { accountId: cash.accountId, credit: normalise(a.amount), description: input.reference.trim().slice(0, 200), dims: cash.dims },
        ],
      },
      actor,
    );
    const [row] = await tx
      .update(CashAdvances)
      .set({ status: "DISBURSED", disbursedAmount: normalise(a.amount), disbursedAt: new Date(), disbursedBy: by, disbursementJournalId: entry.id, updatedAt: new Date() })
      .where(eq(CashAdvances.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "cash_advance.disbursed", resource: { type: "cash_advance", id }, metadata: { number: a.number, journal: entry.number, source: input.source, reference: input.reference }, request });
    await publishEvent(tx, { type: "finance.cash_advance.disbursed", aggregate: { type: "cash_advance", id }, payload: { id, number: a.number, holderId: a.holderId, dueDate: a.dueDate }, actor });
    return row;
  });
}

/** Releases what's left of the advance's commitment and marks it retired, once nothing is outstanding. */
export async function finishIfRetired(tx: Tx, a: AdvanceRow, actor: Actor): Promise<AdvanceRow> {
  if (toUnits(outstanding(a)) > 0n) return a;
  await tx
    .update(Commitments)
    .set({ status: "CLOSED", closedAt: new Date() })
    .where(and(eq(Commitments.sourceType, ADVANCE_SOURCE), eq(Commitments.sourceId, a.id), eq(Commitments.status, "OPEN")));
  const [row] = await tx.update(CashAdvances).set({ status: "RETIRED", retiredAt: new Date(), updatedAt: new Date() }).where(eq(CashAdvances.id, a.id)).returning();
  await recordAuditEvent(tx, { actor, module: "finance", action: "cash_advance.retired", resource: { type: "cash_advance", id: a.id }, metadata: { number: a.number } });
  return row;
}

/** Unused cash handed back by the holder. */
export async function recordRefund(id: string, input: CashMovement & { amount: string }, actor: Actor, request?: RequestContext): Promise<AdvanceRow> {
  const by = requireUser(actor);
  if (!DATE.test(input.date)) throw new ApiError("date must be YYYY-MM-DD", 400);
  if (!isMoney(input.amount) || toUnits(input.amount) <= 0n) throw new ApiError("The refund must be a positive amount", 400);
  if (!input.reference.trim()) throw new ApiError("A receipt or transfer reference is required", 400);
  return dbClient.db.transaction(async (tx) => {
    const a = await lockAdvance(tx, id);
    if (a.status !== "DISBURSED") throw new ApiError("Refunds can only be recorded against a paid-out advance", 409);
    await assertTreasuryIndependent(a, by);
    const left = outstanding(a);
    if (compare(input.amount, left) > 0) throw new ApiError(`Only ${left} is still outstanding on ${a.number}`, 422, "REFUND_TOO_LARGE");
    const cash = await cashTarget(tx, a.entityId, input.source, input.pettyCashFundId);
    const advancesAccount = await accountIdByCode(tx, a.entityId, POSTING_ACCOUNTS.STAFF_ADVANCES);
    const amount = normalise(input.amount);
    await postSystemJournal(
      tx,
      {
        entityId: a.entityId,
        postingDate: input.date,
        memo: `Refund on cash advance ${a.number} (${input.reference.trim()})`,
        source: { type: `${ADVANCE_SOURCE}_refund`, id: `${a.id}:${toUnits(normalise(a.refundedAmount)) + toUnits(amount)}` },
        lines: [
          { accountId: cash.accountId, debit: amount, description: input.reference.trim().slice(0, 200), dims: cash.dims },
          { accountId: advancesAccount, credit: amount, description: `Refund on ${a.number}`, dims: { advance: a.id } },
        ],
      },
      actor,
    );
    const [row] = await tx
      .update(CashAdvances)
      .set({ refundedAmount: sql`${CashAdvances.refundedAmount} + ${amount}::numeric`, updatedAt: new Date() })
      .where(eq(CashAdvances.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "cash_advance.refund_recorded", resource: { type: "cash_advance", id }, metadata: { amount, reference: input.reference }, request });
    return finishIfRetired(tx, row, actor);
  });
}

export async function cancelAdvance(id: string, reason: string, actor: Actor, request?: RequestContext): Promise<AdvanceRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const a = await lockAdvance(tx, id);
    if (a.status !== "DRAFT") throw new ApiError("Only drafts can be cancelled", 409, "NOT_DRAFT");
    if (a.holderId !== by) throw new ApiError("Only the requester can cancel this advance", 403);
    const [row] = await tx.update(CashAdvances).set({ status: "CANCELLED", updatedAt: new Date() }).where(eq(CashAdvances.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "cash_advance.cancelled", resource: { type: "cash_advance", id }, reason, request });
    return row;
  });
}

/** Daily: flag overdue advances (notifications subscribe to the event). */
export async function flagOverdueAdvances(): Promise<number> {
  const actor = systemActor("advance-overdue");
  const today = new Date().toISOString().slice(0, 10);
  const due = await dbClient.db
    .select()
    .from(CashAdvances)
    .where(
      and(
        eq(CashAdvances.status, "DISBURSED"),
        lt(CashAdvances.dueDate, today),
        or(isNull(CashAdvances.overdueNotifiedAt), lt(CashAdvances.overdueNotifiedAt, new Date(Date.now() - 3 * 86_400_000))),
      ),
    )
    .limit(500);
  let n = 0;
  for (const a of due) {
    if (toUnits(outstanding(a)) <= 0n) continue;
    await dbClient.db.transaction(async (tx) => {
      await tx.update(CashAdvances).set({ overdueNotifiedAt: new Date() }).where(eq(CashAdvances.id, a.id));
      await recordAuditEvent(tx, { actor, module: "finance", action: "cash_advance.overdue", resource: { type: "cash_advance", id: a.id }, metadata: { number: a.number, dueDate: a.dueDate, outstanding: outstanding(a) } });
      await publishEvent(tx, {
        type: "finance.cash_advance.overdue",
        aggregate: { type: "cash_advance", id: a.id },
        payload: { id: a.id, number: a.number, holderId: a.holderId, dueDate: a.dueDate, outstanding: outstanding(a) },
        actor,
      });
    });
    n++;
  }
  return n;
}

export async function getAdvance(id: string) {
  const [a] = await dbClient.db.select().from(CashAdvances).where(eq(CashAdvances.id, id));
  if (!a) return null;
  const [[account], attachments, paidFrom, notes, pol, claims] = await Promise.all([
    dbClient.db.select({ code: Accounts.code, name: Accounts.name }).from(Accounts).where(eq(Accounts.id, a.accountId)),
    attachmentsOf("finance.cash_advance", [id]),
    a.disbursementJournalId ? cashSourcesOf(dbClient.db, [a.disbursementJournalId]).then((m) => m.get(a.disbursementJournalId!) ?? null) : null,
    documentNotes(FinanceWorkflows.CASH_ADVANCE, id, a.status),
    policy(a.entityId, dbClient.db),
    dbClient.db
      .select({ id: ExpenseClaims.id, number: ExpenseClaims.number, title: ExpenseClaims.title, status: ExpenseClaims.status, total: ExpenseClaims.total, createdAt: ExpenseClaims.createdAt })
      .from(ExpenseClaims)
      .where(eq(ExpenseClaims.advanceId, id))
      .orderBy(desc(ExpenseClaims.createdAt)),
  ]);
  const entity = await getEntityById(a.entityId);
  return {
    ...a,
    amount: normalise(a.amount),
    disbursedAmount: normalise(a.disbursedAmount),
    retiredAmount: normalise(a.retiredAmount),
    refundedAmount: normalise(a.refundedAmount),
    outstanding: outstanding(a),
    overdue: isOverdue(a, localToday(entity.timezone), pol.graceDays),
    accountCode: account?.code ?? null,
    accountName: account?.name ?? null,
    disbursedFrom: paidFrom?.source ?? null,
    attachments: attachments.get(id) ?? [],
    ...notes,
    claims: claims.map((c) => ({ ...c, total: normalise(c.total) })),
  };
}

/** Paid out, money still outstanding, and past its retirement date plus the grace days. */
function isOverdue(a: Pick<AdvanceRow, "status" | "dueDate" | "disbursedAmount" | "retiredAmount" | "refundedAmount">, today: string, graceDays: number): boolean {
  return a.status === "DISBURSED" && toUnits(outstanding(a)) > 0n && addDays(a.dueDate, graceDays) < today;
}

export async function listAdvances(filters: { entityId: string; holderId?: string; status?: string; limit?: number }) {
  const c: SQL[] = [eq(CashAdvances.entityId, filters.entityId)];
  if (filters.holderId) c.push(eq(CashAdvances.holderId, filters.holderId));
  if (filters.status) c.push(eq(CashAdvances.status, filters.status));
  const rows = await dbClient.db
    .select({ a: CashAdvances, code: Accounts.code, name: Accounts.name })
    .from(CashAdvances)
    .innerJoin(Accounts, eq(CashAdvances.accountId, Accounts.id))
    .where(and(...c))
    .orderBy(desc(CashAdvances.createdAt))
    .limit(Math.min(filters.limit ?? 100, 500));
  const entity = await getEntityById(filters.entityId);
  const pol = await policy(filters.entityId, dbClient.db);
  const today = localToday(entity.timezone);
  return rows.map(({ a, code, name }) => ({
    ...a,
    amount: normalise(a.amount),
    disbursedAmount: normalise(a.disbursedAmount),
    retiredAmount: normalise(a.retiredAmount),
    refundedAmount: normalise(a.refundedAmount),
    outstanding: outstanding(a),
    overdue: isOverdue(a, today, pol.graceDays),
    accountCode: code,
    accountName: name,
  }));
}

