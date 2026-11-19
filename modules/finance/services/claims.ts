/**
 * Expense claims: people who paid for YPF things out of pocket get reimbursed.
 *
 *  draft (lines + receipts, AI pre-filled)
 *   → submit: policy checks (BLOCK / JUSTIFY), duplicate receipts, budget:
 *       - linked to an approved spend request: drawn from its commitments,
 *         only any excess is budget-checked,
 *       - otherwise: budget checked like a spend request (hard blocks, soft flags),
 *     numbered EC-GH-2026-000001, approval chain finance.expense_claim
 *   → APPROVED: commitments consumed, journal posted
 *       Dr expense lines (with fund/project/…)  Cr 2150 claims payable
 *   → PAID (recorded by treasury; not the claimant or an approver)
 *       Dr 2150 claims payable  Cr bank / MoMo / petty cash
 *
 * Approved and paid claims are locked by a DB trigger.
 */
import { createHash } from "crypto";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import {
  decide,
  getInstanceDetail,
  nextDocumentNumber,
  publishEvent,
  recordAuditEvent,
  submitForApproval,
  type Actor,
  type ApprovalDecision,
  type RequestContext,
  type SessionAuthState,
  type Tx,
} from "@/modules/core/public";
import { Accounts, CashAdvances, Commitments, ExpenseClaims, ExpenseLines, Receipts, SpendRequestLines, SpendRequests } from "../db/schema";
import { ADVANCE_SOURCE, finishIfRetired, outstanding } from "./advances";
import { BUDGET_DIMS, type DimValues } from "../domain/budget";
import { DEFAULT_CLAIM_POLICY, evaluateClaimPolicy, type ClaimPolicyResult, type ClaimPolicySettings, type LineForPolicy } from "../domain/claimPolicy";
import { validateJournalLines } from "../domain/journal";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import { fromUnits, isMoney, normalise, sum, toUnits } from "../domain/money";
import { FinanceWorkflows } from "../policies";
import { checkAvailability, fiscalYearFor, lockBudget, type AvailabilityResult } from "./availability";
import { approvalScope } from "./spendRequests";
import { postSystemJournal } from "./journals";
import { cashTarget } from "./cash";
import { findDuplicates, getReceipts } from "./receipts";
import { getEntityById, getSetting } from "./setup";

export type ClaimRow = typeof ExpenseClaims.$inferSelect;
export type ClaimLineRow = typeof ExpenseLines.$inferSelect;

export const CLAIM_SOURCE = "finance.expense_claim";
export const CLAIM_PAYMENT_SOURCE = "finance.expense_claim_payment";
export const CLAIM_POLICY_SETTING = "claim_policy";

export interface ClaimLineInput extends DimValues {
  expenseDate: string;
  merchant: string;
  description: string;
  amount: string;
  accountId: string;
  receiptId?: string | null;
  justification?: string | null;
}

export interface ClaimInput {
  title: string;
  spendRequestId?: string | null;
  /** Retire this cash advance with the claim (instead of being reimbursed). */
  advanceId?: string | null;
  lines: ClaimLineInput[];
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function localToday(timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("Claims are made by people", 400);
  return actor.constituentId;
}

async function policySettings(entityId: string, db: Tx | typeof dbClient.db): Promise<ClaimPolicySettings> {
  return { ...DEFAULT_CLAIM_POLICY, ...((await getSetting<Partial<ClaimPolicySettings>>(entityId, CLAIM_POLICY_SETTING, db)) ?? {}) };
}

async function validateInput(db: Tx | typeof dbClient.db, entityId: string, claimantId: string, input: ClaimInput, claimId?: string) {
  if (!input.title.trim()) throw new ApiError("A title is required", 400);
  if (input.lines.length === 0 || input.lines.length > 100) throw new ApiError("A claim needs 1–100 lines", 400);
  input.lines.forEach((l, i) => {
    if (!DATE.test(l.expenseDate)) throw new ApiError(`Line ${i + 1}: expense date must be YYYY-MM-DD`, 400);
    if (!isMoney(l.amount) || toUnits(l.amount) <= 0n) throw new ApiError(`Line ${i + 1}: amount must be a positive decimal`, 422, "INVALID_CLAIM");
    if (!l.merchant.trim() || !l.description.trim()) throw new ApiError(`Line ${i + 1}: merchant and description are required`, 400);
  });

  const ids = [...new Set(input.lines.map((l) => l.accountId))];
  const accounts = await db.select().from(Accounts).where(and(eq(Accounts.entityId, entityId), inArray(Accounts.id, ids)));
  const byId = new Map(accounts.map((a) => [a.id, a]));
  input.lines.forEach((l, i) => {
    const a = byId.get(l.accountId);
    if (a && a.type !== "EXPENSE" && a.type !== "ASSET") throw new ApiError(`Line ${i + 1}: ${a.code} ${a.name} isn't a spending account`, 422, "INVALID_CLAIM");
  });
  // Same rules as journals: postable, active, not a control account, required dimensions present.
  const v = validateJournalLines(
    [...input.lines.map((l) => ({ ...l, debit: l.amount })), { accountId: "__balancing__", credit: "0" }],
    byId as never,
  );
  const lineProblems = v.problems.filter((p) => p.line !== null && p.line <= input.lines.length);
  if (lineProblems.length > 0) throw new ApiError(`Line ${lineProblems[0].line}: ${lineProblems[0].message}`, 422, "INVALID_CLAIM");

  // Receipts must be yours and in this entity.
  const receiptIds = input.lines.map((l) => l.receiptId).filter((x): x is string => !!x);
  if (new Set(receiptIds).size !== receiptIds.length) throw new ApiError("The same receipt is attached to two lines", 422, "INVALID_CLAIM");
  if (receiptIds.length) {
    const receipts = await db.select().from(Receipts).where(inArray(Receipts.id, receiptIds));
    for (const id of receiptIds) {
      const r = receipts.find((x) => x.id === id);
      if (!r || r.entityId !== entityId || r.uploadedBy !== claimantId) throw new ApiError("Attach receipts you uploaded yourself", 422, "INVALID_CLAIM");
    }
    const taken = await db
      .select({ receiptId: ExpenseLines.receiptId })
      .from(ExpenseLines)
      .where(and(inArray(ExpenseLines.receiptId, receiptIds), claimId ? sql`${ExpenseLines.claimId} <> ${claimId}` : sql`true`));
    if (taken.length) throw new ApiError("A receipt is already attached to another claim", 409, "RECEIPT_IN_USE");
  }

  if (input.spendRequestId && input.advanceId) throw new ApiError("Link a claim to a spend request or a cash advance, not both", 400);
  if (input.advanceId) {
    const [adv] = await db.select().from(CashAdvances).where(eq(CashAdvances.id, input.advanceId));
    if (!adv || adv.entityId !== entityId) throw new ApiError("Cash advance not found", 404);
    if (adv.holderId !== claimantId) throw new ApiError("You can only retire your own advances", 403);
    if (adv.status !== "DISBURSED") throw new ApiError(`Advance ${adv.number ?? ""} isn't open for retirement (it's ${adv.status.toLowerCase()})`, 409, "ADVANCE_NOT_OPEN");
  }
  if (input.spendRequestId) {
    const [sr] = await db.select().from(SpendRequests).where(eq(SpendRequests.id, input.spendRequestId));
    if (!sr || sr.entityId !== entityId) throw new ApiError("Spend request not found", 404);
    if (sr.status !== "APPROVED") throw new ApiError(`Spend request ${sr.number ?? ""} isn't approved (it's ${sr.status.toLowerCase()})`, 409, "SPEND_REQUEST_NOT_APPROVED");
    if (sr.requestedBy !== claimantId) throw new ApiError("You can only claim against your own spend requests", 403);
  }
}

function lineRows(claimId: string, lines: ClaimLineInput[]) {
  return lines.map((l, i) => ({
    claimId,
    lineNo: i + 1,
    expenseDate: l.expenseDate,
    merchant: l.merchant.trim(),
    description: l.description.trim(),
    amount: normalise(l.amount),
    accountId: l.accountId,
    receiptId: l.receiptId ?? null,
    justification: l.justification?.trim() || null,
    ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, l[d] ?? null])),
  }));
}

export async function createClaim(entityId: string, input: ClaimInput, actor: Actor, request?: RequestContext): Promise<ClaimRow> {
  const by = requireUser(actor);
  const entity = await getEntityById(entityId);
  return dbClient.db.transaction(async (tx) => {
    await validateInput(tx, entityId, by, input);
    const [claim] = await tx
      .insert(ExpenseClaims)
      .values({
        entityId,
        title: input.title.trim(),
        claimantId: by,
        spendRequestId: input.spendRequestId ?? null,
        advanceId: input.advanceId ?? null,
        currency: entity.baseCurrency,
        total: sum(input.lines.map((l) => l.amount)),
      })
      .returning();
    await tx.insert(ExpenseLines).values(lineRows(claim.id, input.lines));
    await recordAuditEvent(tx, { actor, module: "finance", action: "expense_claim.drafted", resource: { type: "expense_claim", id: claim.id }, after: input, request });
    return claim;
  });
}

async function lockClaim(tx: Tx, id: string): Promise<ClaimRow> {
  const [c] = await tx.select().from(ExpenseClaims).where(eq(ExpenseClaims.id, id)).for("update");
  if (!c) throw new ApiError("Claim not found", 404);
  return c;
}

export async function updateClaim(id: string, input: ClaimInput, actor: Actor, request?: RequestContext): Promise<ClaimRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const c = await lockClaim(tx, id);
    if (c.status !== "DRAFT") throw new ApiError("Only drafts can be edited", 409, "NOT_DRAFT");
    if (c.claimantId !== by) throw new ApiError("Only the claimant can edit this claim", 403);
    await tx.delete(ExpenseLines).where(eq(ExpenseLines.claimId, id));
    await validateInput(tx, c.entityId, by, input, id);
    await tx.insert(ExpenseLines).values(lineRows(id, input.lines));
    const [row] = await tx
      .update(ExpenseClaims)
      .set({ title: input.title.trim(), spendRequestId: input.spendRequestId ?? null, advanceId: input.advanceId ?? null, total: sum(input.lines.map((l) => l.amount)), updatedAt: new Date() })
      .where(eq(ExpenseClaims.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "expense_claim.updated", resource: { type: "expense_claim", id }, after: input, request });
    return row;
  });
}

// ─── Policy ─────────────────────────────────────────────────────────────────

export async function evaluateClaim(db: Tx | typeof dbClient.db, claim: ClaimRow, lines: ClaimLineRow[]): Promise<ClaimPolicyResult> {
  const entity = await getEntityById(claim.entityId, db);
  const settings = await policySettings(claim.entityId, db);
  const receipts = await getReceipts(lines.map((l) => l.receiptId).filter((x): x is string => !!x));
  const forPolicy: LineForPolicy[] = [];
  for (const l of lines) {
    const r = l.receiptId ? receipts.get(l.receiptId) : undefined;
    const dup = r ? (await findDuplicates(r, claim.id))[0] : undefined;
    forPolicy.push({
      lineNo: l.lineNo,
      expenseDate: l.expenseDate,
      amount: normalise(l.amount),
      hasReceipt: !!r,
      receipt: r ? { total: r.total ? normalise(r.total) : null, currency: r.currency, receiptDate: r.receiptDate } : null,
      duplicate: dup ? { kind: dup.kind, claimNumber: dup.claimNumber } : null,
      justification: l.justification,
    });
  }
  return evaluateClaimPolicy(forPolicy, claim.currency, settings, localToday(entity.timezone));
}

// ─── Budget coverage ────────────────────────────────────────────────────────

interface Coverage {
  /** Commitment consumption per commitment id. */
  draws: Map<string, bigint>;
  /** Parts of lines not covered by the spend request, for a budget check. */
  uncovered: { accountId: string; amount: string; dims: DimValues }[];
}

const sameDims = (a: DimValues, b: DimValues) => BUDGET_DIMS.every((d) => (a[d] ?? null) === (b[d] ?? null));

async function coverage(db: Tx | typeof dbClient.db, claim: ClaimRow, lines: ClaimLineRow[]): Promise<Coverage> {
  const draws = new Map<string, bigint>();
  const uncovered: Coverage["uncovered"] = [];
  const commitments = claim.spendRequestId
    ? await db
        .select({ c: Commitments })
        .from(Commitments)
        .innerJoin(SpendRequestLines, eq(Commitments.sourceId, SpendRequestLines.id))
        .where(and(eq(SpendRequestLines.requestId, claim.spendRequestId), eq(Commitments.status, "OPEN")))
    : claim.advanceId
      ? (
          await db
            .select()
            .from(Commitments)
            .where(and(eq(Commitments.sourceType, ADVANCE_SOURCE), eq(Commitments.sourceId, claim.advanceId), eq(Commitments.status, "OPEN")))
        ).map((c) => ({ c }))
      : [];
  const remaining = new Map(commitments.map(({ c }) => [c.id, toUnits(normalise(c.amount)) - toUnits(normalise(c.consumed))]));
  for (const l of lines) {
    let left = toUnits(normalise(l.amount));
    for (const { c } of commitments) {
      if (left === 0n) break;
      if (c.accountId !== l.accountId || !sameDims(c, l)) continue;
      const avail = remaining.get(c.id)!;
      const take = avail < left ? avail : left;
      if (take > 0n) {
        draws.set(c.id, (draws.get(c.id) ?? 0n) + take);
        remaining.set(c.id, avail - take);
        left -= take;
      }
    }
    if (left > 0n) uncovered.push({ accountId: l.accountId, amount: fromUnits(left), dims: Object.fromEntries(BUDGET_DIMS.map((d) => [d, l[d]])) });
  }
  return { draws, uncovered };
}

async function budgetCheck(db: Tx | typeof dbClient.db, claim: ClaimRow, cov: Coverage, date: string): Promise<AvailabilityResult | null> {
  if (cov.uncovered.length === 0) return null;
  return checkAvailability(db, claim.entityId, date, cov.uncovered.map((u) => ({ accountId: u.accountId, amount: u.amount, ...u.dims })));
}

function enforceBudget(av: AvailabilityResult | null) {
  if (!av) return;
  if (av.fundExceeded) {
    const f = av.funds.find((x) => !x.ok)!;
    throw new ApiError(`Fund ${f.code} only has ${f.available} available; this claim needs ${f.requested} from it.`, 422, "FUND_EXCEEDED");
  }
  if (av.overBudget && av.controlLevel === "HARD") {
    const g = av.groups.find((x) => !x.ok)!;
    throw new ApiError(
      g.budgeted
        ? `This claim would exceed the budget: ${g.available} left on the line, ${g.requested} needed beyond the spend request.`
        : "Part of this claim has no budget line and isn't covered by an approved spend request.",
      422,
      "BUDGET_EXCEEDED",
    );
  }
}

function contentHash(c: ClaimRow, lines: ClaimLineRow[]): string {
  const canonical = lines
    .slice()
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((l) => [l.expenseDate, l.merchant, l.description, normalise(l.amount), l.accountId, l.receiptId, l.justification, ...BUDGET_DIMS.map((d) => l[d] ?? null)]);
  return createHash("sha256").update(JSON.stringify([c.title, c.spendRequestId, c.advanceId, canonical])).digest("hex");
}

// ─── Submit / decide ────────────────────────────────────────────────────────

export async function submitClaim(id: string, actor: Actor, request?: RequestContext): Promise<{ claim: ClaimRow; policy: ClaimPolicyResult; availability: AvailabilityResult | null }> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const c = await lockClaim(tx, id);
    if (c.status !== "DRAFT") throw new ApiError("Only drafts can be submitted", 409, "NOT_DRAFT");
    if (c.claimantId !== by) throw new ApiError("Only the claimant can submit this claim", 403);
    const lines = await tx.select().from(ExpenseLines).where(eq(ExpenseLines.claimId, id)).orderBy(asc(ExpenseLines.lineNo));
    const entity = await getEntityById(c.entityId, tx);

    const policy = await evaluateClaim(tx, c, lines);
    for (const l of policy.lines) {
      await tx.update(ExpenseLines).set({ flags: l.flags }).where(and(eq(ExpenseLines.claimId, id), eq(ExpenseLines.lineNo, l.lineNo)));
    }
    if (!policy.canSubmit) {
      const err = new ApiError(policy.problems[0], 422, "POLICY_VIOLATIONS");
      (err as ApiError & { details?: unknown }).details = policy;
      throw err;
    }

    const today = localToday(entity.timezone);
    const fy = await fiscalYearFor(tx, c.entityId, today);
    await lockBudget(tx, c.entityId, fy.id);
    const cov = await coverage(tx, c, lines);
    const av = await budgetCheck(tx, c, cov, today);
    enforceBudget(av);
    const overBudget = av?.overBudget ?? false;

    const number = c.number ?? (await nextDocumentNumber(tx, { docType: "EC", scope: entity.code, period: String(fy.year) })).number;
    const facts = {
      amount: { value: normalise(c.total), currency: c.currency },
      scope: approvalScope(c.entityId, lines),
      createdBy: c.claimantId,
      overBudget,
      hasPolicyFlags: policy.hasFlags,
      needsFinanceReview: overBudget || policy.hasFlags,
      linkedToSpendRequest: !!c.spendRequestId,
      retiresAdvance: !!c.advanceId,
      contentHash: contentHash(c, lines),
    };
    const { instance } = await submitForApproval({ docType: FinanceWorkflows.EXPENSE_CLAIM, resource: { id }, facts, actor, request }, tx);
    const [pending] = await tx
      .update(ExpenseClaims)
      .set({
        status: "PENDING_APPROVAL",
        number,
        overBudget,
        policyFlags: { hasFlags: policy.hasFlags, lines: policy.lines.filter((l) => l.flags.length) },
        workflowInstanceId: instance.id,
        submittedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(ExpenseClaims.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "expense_claim.submitted", resource: { type: "expense_claim", id }, metadata: { number, total: normalise(c.total), overBudget, flags: policy.hasFlags }, request });
    if (instance.status === "APPROVED") return { claim: await approveClaim(tx, pending, lines, actor, request), policy, availability: av };
    return { claim: pending, policy, availability: av };
  });
}

async function approveClaim(tx: Tx, c: ClaimRow, lines: ClaimLineRow[], actor: Actor, request?: RequestContext): Promise<ClaimRow> {
  const entity = await getEntityById(c.entityId, tx);
  const today = localToday(entity.timezone);
  // Re-check: the budget may have been used since submission.
  const cov = await coverage(tx, c, lines);
  enforceBudget(await budgetCheck(tx, c, cov, today));

  for (const [commitmentId, units] of cov.draws) {
    await tx
      .update(Commitments)
      .set({
        consumed: sql`${Commitments.consumed} + ${fromUnits(units)}::numeric`,
        status: sql`CASE WHEN ${Commitments.consumed} + ${fromUnits(units)}::numeric >= ${Commitments.amount} THEN 'CLOSED' ELSE 'OPEN' END`,
        closedAt: sql`CASE WHEN ${Commitments.consumed} + ${fromUnits(units)}::numeric >= ${Commitments.amount} THEN now() ELSE NULL END`,
      })
      .where(eq(Commitments.id, commitmentId));
  }

  const [payable] = await tx.select().from(Accounts).where(and(eq(Accounts.entityId, c.entityId), eq(Accounts.code, POSTING_ACCOUNTS.CLAIMS_PAYABLE)));
  if (!payable) throw new ApiError("Account 2150 (claims payable) is missing; run the ledger setup again", 500);

  // Retiring an advance: the spending clears the advance first; only any excess is owed.
  const total = toUnits(normalise(c.total));
  let toAdvance = 0n;
  let advance = null as typeof CashAdvances.$inferSelect | null;
  if (c.advanceId) {
    [advance] = await tx.select().from(CashAdvances).where(eq(CashAdvances.id, c.advanceId)).for("update");
    if (!advance || advance.status !== "DISBURSED") throw new ApiError("The linked advance is no longer open for retirement", 409, "ADVANCE_NOT_OPEN");
    const out = toUnits(outstanding(advance));
    toAdvance = total < out ? total : out;
  }
  const excess = total - toAdvance;
  const creditLines = [];
  if (toAdvance > 0n) {
    const advancesAccount = (await tx.select().from(Accounts).where(and(eq(Accounts.entityId, c.entityId), eq(Accounts.code, POSTING_ACCOUNTS.STAFF_ADVANCES))))[0];
    creditLines.push({ accountId: advancesAccount.id, credit: fromUnits(toAdvance), description: `Retires advance ${advance!.number}`, dims: { advance: advance!.id } });
  }
  if (excess > 0n) creditLines.push({ accountId: payable.id, credit: fromUnits(excess), description: `Owed to claimant for ${c.number}` });

  const { entry } = await postSystemJournal(
    tx,
    {
      entityId: c.entityId,
      postingDate: today,
      memo: `Expense claim ${c.number}: ${c.title}`,
      source: { type: CLAIM_SOURCE, id: c.id },
      lines: [
        ...lines.map((l) => ({
          accountId: l.accountId,
          debit: normalise(l.amount),
          description: `${l.merchant}: ${l.description}`.slice(0, 500),
          ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, l[d]])),
        })),
        ...creditLines,
      ],
    },
    actor,
  );
  if (advance) {
    const [updatedAdvance] = await tx
      .update(CashAdvances)
      .set({ retiredAmount: sql`${CashAdvances.retiredAmount} + ${fromUnits(toAdvance)}::numeric`, updatedAt: new Date() })
      .where(eq(CashAdvances.id, advance.id))
      .returning();
    await finishIfRetired(tx, updatedAdvance, actor);
  }
  const [approved] = await tx
    .update(ExpenseClaims)
    .set({ status: "APPROVED", accrualJournalId: entry.id, payableAmount: fromUnits(excess), decidedAt: new Date(), updatedAt: new Date() })
    .where(eq(ExpenseClaims.id, c.id))
    .returning();
  await recordAuditEvent(tx, { actor, module: "finance", action: "expense_claim.approved", resource: { type: "expense_claim", id: c.id }, metadata: { number: c.number, journal: entry.number }, request });
  await publishEvent(tx, {
    type: "finance.expense_claim.approved",
    aggregate: { type: "expense_claim", id: c.id },
    payload: { id: c.id, number: c.number, total: normalise(c.total), claimantId: c.claimantId },
    actor,
  });
  return approved;
}

async function releaseReceipts(tx: Tx, claimId: string) {
  // Let the claimant reuse the receipts on a corrected claim.
  await tx.update(ExpenseLines).set({ receiptId: null }).where(eq(ExpenseLines.claimId, claimId));
}

export async function decideClaim(
  id: string,
  decision: ApprovalDecision,
  comment: string | undefined,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
): Promise<{ claim: ClaimRow; outcome: string }> {
  return dbClient.db.transaction(async (tx) => {
    const c = await lockClaim(tx, id);
    if (c.status !== "PENDING_APPROVAL" || !c.workflowInstanceId) throw new ApiError("This claim isn't waiting for approval", 409, "NOT_PENDING");
    const lines = await tx.select().from(ExpenseLines).where(eq(ExpenseLines.claimId, id)).orderBy(asc(ExpenseLines.lineNo));
    const entity = await getEntityById(c.entityId, tx);
    const fy = await fiscalYearFor(tx, c.entityId, localToday(entity.timezone));
    await lockBudget(tx, c.entityId, fy.id);

    const submitted = (await tx.execute<{ facts: Record<string, unknown> }>(sql`SELECT facts FROM core.workflow_instances WHERE id = ${c.workflowInstanceId}`))[0].facts;
    const outcome = await decide(
      {
        instanceId: c.workflowInstanceId,
        decision,
        comment,
        currentFacts: { ...submitted, amount: { value: normalise(c.total), currency: c.currency }, contentHash: contentHash(c, lines) },
        actor,
        auth,
        request,
      },
      tx,
    );
    if (outcome.status === "APPROVED") return { claim: await approveClaim(tx, c, lines, actor, request), outcome: outcome.status };
    let row = c;
    if (outcome.status === "REJECTED") {
      await releaseReceipts(tx, id);
      [row] = await tx.update(ExpenseClaims).set({ status: "REJECTED", decidedAt: new Date(), updatedAt: new Date() }).where(eq(ExpenseClaims.id, id)).returning();
    } else if (outcome.status === "RETURNED" || outcome.status === "INVALIDATED") {
      [row] = await tx.update(ExpenseClaims).set({ status: "DRAFT", workflowInstanceId: null, updatedAt: new Date() }).where(eq(ExpenseClaims.id, id)).returning();
    }
    return { claim: row, outcome: outcome.status };
  });
}

export async function cancelClaim(id: string, reason: string, actor: Actor, request?: RequestContext): Promise<ClaimRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const c = await lockClaim(tx, id);
    if (c.status !== "DRAFT") throw new ApiError("Only drafts can be cancelled", 409, "NOT_DRAFT");
    if (c.claimantId !== by) throw new ApiError("Only the claimant can cancel this claim", 403);
    await releaseReceipts(tx, id);
    const [row] = await tx.update(ExpenseClaims).set({ status: "CANCELLED", updatedAt: new Date() }).where(eq(ExpenseClaims.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "expense_claim.cancelled", resource: { type: "expense_claim", id }, reason, request });
    return row;
  });
}

// ─── Reimbursement ──────────────────────────────────────────────────────────

type PaySource = "BANK" | "MOMO" | "PETTY_CASH";

/**
 * Records that the claimant was reimbursed (until payouts are automated in
 * the payments slice). Segregation of duties: the person recording payment
 * can't be the claimant or anyone who approved the claim.
 */
export async function markClaimPaid(
  id: string,
  input: { paidFrom: PaySource; paidOn: string; reference: string; pettyCashFundId?: string | null },
  actor: Actor,
  request?: RequestContext,
): Promise<ClaimRow> {
  const by = requireUser(actor);
  if (!DATE.test(input.paidOn)) throw new ApiError("paidOn must be YYYY-MM-DD", 400);
  if (!input.reference.trim()) throw new ApiError("A payment reference (transfer ID, MoMo ID, cheque or receipt number) is required", 400);
  return dbClient.db.transaction(async (tx) => {
    const c = await lockClaim(tx, id);
    if (c.status !== "APPROVED") throw new ApiError(`Only approved claims can be paid (this one is ${c.status.toLowerCase()})`, 409);
    const owed = normalise(c.payableAmount ?? c.total);
    if (toUnits(owed) === 0n) throw new ApiError("Nothing is owed on this claim: it was fully covered by the cash advance", 409, "NOTHING_OWED");
    if (c.claimantId === by) throw new ApiError("You can't record payment of your own claim", 403, "SOD_SELF_APPROVAL");
    const detail = c.workflowInstanceId ? await getInstanceDetail(c.workflowInstanceId) : null;
    if (detail?.decisions.some((d) => d.decidedBy === by || d.onBehalfOf === by)) {
      throw new ApiError("Someone who approved this claim can't also record its payment", 403, "SOD_PRIOR_STEP");
    }
    const payable = (await tx.select().from(Accounts).where(and(eq(Accounts.entityId, c.entityId), eq(Accounts.code, POSTING_ACCOUNTS.CLAIMS_PAYABLE))))[0];
    const cash = await cashTarget(tx, c.entityId, input.paidFrom, input.pettyCashFundId);
    const { entry } = await postSystemJournal(
      tx,
      {
        entityId: c.entityId,
        postingDate: input.paidOn,
        memo: `Reimbursement of ${c.number} (${input.reference.trim()})`,
        source: { type: CLAIM_PAYMENT_SOURCE, id: c.id },
        lines: [
          { accountId: payable.id, debit: owed, description: `Paid ${c.number}` },
          { accountId: cash.accountId, credit: owed, description: input.reference.trim().slice(0, 200), dims: cash.dims },
        ],
      },
      actor,
    );
    const [paid] = await tx
      .update(ExpenseClaims)
      .set({ status: "PAID", paymentJournalId: entry.id, paidBy: by, paidAt: new Date(), paymentReference: input.reference.trim(), updatedAt: new Date() })
      .where(eq(ExpenseClaims.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "expense_claim.paid", resource: { type: "expense_claim", id }, metadata: { number: c.number, journal: entry.number, paidFrom: input.paidFrom, reference: input.reference }, request });
    await publishEvent(tx, { type: "finance.expense_claim.paid", aggregate: { type: "expense_claim", id }, payload: { id, number: c.number, claimantId: c.claimantId, total: normalise(c.total) }, actor });
    return paid;
  });
}

// ─── Reading ────────────────────────────────────────────────────────────────

export async function getClaim(id: string) {
  const [c] = await dbClient.db.select().from(ExpenseClaims).where(eq(ExpenseClaims.id, id));
  if (!c) return null;
  const lines = await dbClient.db
    .select({ line: ExpenseLines, code: Accounts.code, name: Accounts.name })
    .from(ExpenseLines)
    .innerJoin(Accounts, eq(ExpenseLines.accountId, Accounts.id))
    .where(eq(ExpenseLines.claimId, id))
    .orderBy(asc(ExpenseLines.lineNo));
  return { ...c, total: normalise(c.total), lines: lines.map((l) => ({ ...l.line, amount: normalise(l.line.amount), accountCode: l.code, accountName: l.name })) };
}

export async function listClaims(filters: { entityId: string; claimantId?: string; status?: string; limit?: number }) {
  const cond: SQL[] = [eq(ExpenseClaims.entityId, filters.entityId)];
  if (filters.claimantId) cond.push(eq(ExpenseClaims.claimantId, filters.claimantId));
  if (filters.status) cond.push(eq(ExpenseClaims.status, filters.status));
  return dbClient.db.select().from(ExpenseClaims).where(and(...cond)).orderBy(desc(ExpenseClaims.createdAt)).limit(Math.min(filters.limit ?? 100, 500));
}
