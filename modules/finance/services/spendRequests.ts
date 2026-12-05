/**
 * Spend requests: "may I spend this?" before money is committed.
 *
 *   draft → submit (budget + fund check, number SR-GH-2026-000001)
 *         → approval chain from the DoA policy (finance.spend_request)
 *         → APPROVED: each line becomes a commitment that reduces the budget
 *           available to everyone else, until claims/bills consume it or the
 *           request is closed.
 *
 * Budget rules:
 *  - HARD-control budget: a request that would exceed a budget line (or uses
 *    an unbudgeted line) is refused at submission, and re-checked at final
 *    approval, because others may have used the budget in the meantime.
 *  - SOFT-control budget, or no approved budget yet: allowed, but flagged
 *    `overBudget`, which the policy uses to add a Finance Director step.
 *  - Donor-restricted funds can never be overspent (always hard).
 * Checks run under a per-entity/fiscal-year lock, so two requests can't both
 * take the last of a line.
 */
import { createHash } from "crypto";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import {
  decide,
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
import { Accounts, Commitments, SpendRequestLines, SpendRequests } from "../db/schema";
import { BUDGET_DIMS, lineAmount, type DimValues } from "../domain/budget";
import { validateJournalLines } from "../domain/journal";
import { fromUnits, normalise, sum, toUnits } from "../domain/money";
import { FinanceWorkflows } from "../policies";
import { checkAvailability, fiscalYearFor, lockBudget, type AvailabilityResult } from "./availability";
import { withDefaultFund } from "./accounts";
import { attachmentsOf, documentNotes, setAttachments } from "./documents";
import { getEntityById } from "./setup";

export type SpendRequestRow = typeof SpendRequests.$inferSelect;
export type SpendLineRow = typeof SpendRequestLines.$inferSelect;

export interface SpendLineInput extends DimValues {
  description: string;
  quantity: string;
  unitCost: string;
  accountId: string;
}

export interface SpendRequestInput {
  title: string;
  purpose: string;
  neededBy?: string | null;
  requestDate?: string;
  lines: SpendLineInput[];
  /** Quotes and notes (receipts uploaded with purpose ATTACHMENT). Omit to keep the current ones. */
  attachmentIds?: string[];
}

const TWO_DP = /^(0|[1-9]\d{0,11})(\.\d{1,2})?$/;
const today = () => new Date().toISOString().slice(0, 10);

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("Spend requests are made by people", 400);
  return actor.constituentId;
}

async function validateInput(db: Tx | typeof dbClient.db, entityId: string, input: SpendRequestInput) {
  if (!input.title.trim() || !input.purpose.trim()) throw new ApiError("A title and purpose are required", 400);
  if (input.lines.length === 0 || input.lines.length > 100) throw new ApiError("A request needs 1–100 lines", 400);
  input.lines.forEach((l, i) => {
    if (!TWO_DP.test(l.quantity) || toUnits(l.quantity) <= 0n) throw new ApiError(`Line ${i + 1}: quantity must be a positive number with at most 2 decimals`, 422, "INVALID_REQUEST");
    if (!TWO_DP.test(l.unitCost) || toUnits(l.unitCost) <= 0n) throw new ApiError(`Line ${i + 1}: unit cost must be a positive amount with at most 2 decimals`, 422, "INVALID_REQUEST");
  });
  const ids = [...new Set(input.lines.map((l) => l.accountId))];
  const accounts = await db.select().from(Accounts).where(and(eq(Accounts.entityId, entityId), inArray(Accounts.id, ids)));
  const byId = new Map(accounts.map((a) => [a.id, a]));
  input.lines.forEach((l, i) => {
    const a = byId.get(l.accountId);
    if (a && a.type !== "EXPENSE" && a.type !== "ASSET") {
      throw new ApiError(`Line ${i + 1}: ${a.code} ${a.name} isn't a spending account`, 422, "INVALID_REQUEST");
    }
  });
  // Reuse journal rules for postable/active/control accounts and required dimensions.
  const asJournal = input.lines.map((l) => ({ ...l, debit: lineAmount(l.quantity, l.unitCost) }));
  const v = validateJournalLines([...asJournal, { accountId: "__balancing__", credit: "0" }], byId as never);
  const real = v.problems.filter((p) => p.line !== null && p.line <= input.lines.length);
  if (real.length > 0) throw new ApiError(`Line ${real[0].line}: ${real[0].message}`, 422, "INVALID_REQUEST");
}

function lineRows(requestId: string, lines: SpendLineInput[]) {
  return lines.map((l, i) => ({
    requestId,
    lineNo: i + 1,
    description: l.description.trim(),
    quantity: l.quantity,
    unitCost: l.unitCost,
    amount: lineAmount(l.quantity, l.unitCost),
    accountId: l.accountId,
    ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, l[d] ?? null])),
  }));
}

const totalOf = (lines: SpendLineInput[]) => sum(lines.map((l) => lineAmount(l.quantity, l.unitCost)));

export async function createSpendRequest(entityId: string, input: SpendRequestInput, actor: Actor, request?: RequestContext): Promise<SpendRequestRow> {
  const by = requireUser(actor);
  const entity = await getEntityById(entityId);
  return dbClient.db.transaction(async (tx) => {
    input = { ...input, lines: await withDefaultFund(tx, entityId, input.lines) };
    await validateInput(tx, entityId, input);
    const [row] = await tx
      .insert(SpendRequests)
      .values({
        entityId,
        title: input.title.trim(),
        purpose: input.purpose.trim(),
        neededBy: input.neededBy ?? null,
        requestDate: input.requestDate ?? today(),
        currency: entity.baseCurrency,
        total: totalOf(input.lines),
        requestedBy: by,
      })
      .returning();
    await tx.insert(SpendRequestLines).values(lineRows(row.id, input.lines));
    if (input.attachmentIds?.length) await setAttachments(tx, "finance.spend_request", row.id, entityId, input.attachmentIds, actor);
    await recordAuditEvent(tx, { actor, module: "finance", action: "spend_request.drafted", resource: { type: "spend_request", id: row.id }, after: input, request });
    return row;
  });
}

async function lockRequest(tx: Tx, id: string): Promise<SpendRequestRow> {
  const [r] = await tx.select().from(SpendRequests).where(eq(SpendRequests.id, id)).for("update");
  if (!r) throw new ApiError("Spend request not found", 404);
  return r;
}

export async function updateSpendRequest(id: string, input: SpendRequestInput, actor: Actor, request?: RequestContext): Promise<SpendRequestRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    if (r.status !== "DRAFT") throw new ApiError("Only drafts can be edited", 409, "NOT_DRAFT");
    if (r.requestedBy !== by) throw new ApiError("Only the requester can edit this request", 403);
    input = { ...input, lines: await withDefaultFund(tx, r.entityId, input.lines) };
    await validateInput(tx, r.entityId, input);
    if (input.attachmentIds) await setAttachments(tx, "finance.spend_request", id, r.entityId, input.attachmentIds, actor);
    await tx.delete(SpendRequestLines).where(eq(SpendRequestLines.requestId, id));
    await tx.insert(SpendRequestLines).values(lineRows(id, input.lines));
    const [row] = await tx
      .update(SpendRequests)
      .set({ title: input.title.trim(), purpose: input.purpose.trim(), neededBy: input.neededBy ?? null, requestDate: input.requestDate ?? r.requestDate, total: totalOf(input.lines), updatedAt: new Date() })
      .where(eq(SpendRequests.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "spend_request.updated", resource: { type: "spend_request", id }, after: input, request });
    return row;
  });
}

const proposedFrom = (lines: SpendLineRow[]) =>
  lines.map((l) => ({ accountId: l.accountId, amount: normalise(l.amount), ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, l[d]])) }));

/** Approval scope: the one project / chapter / committee / department all lines share, else the entity. */
export function approvalScope(entityId: string, lines: Pick<SpendLineRow, "projectId" | "chapterId" | "committeeId" | "departmentId">[]) {
  const only = (k: "projectId" | "chapterId" | "committeeId" | "departmentId") => {
    const vals = new Set(lines.map((l) => l[k]));
    return vals.size === 1 && [...vals][0] ? ([...vals][0] as string) : null;
  };
  const project = only("projectId");
  if (project) return { type: "project" as const, id: project };
  const chapter = only("chapterId");
  if (chapter) return { type: "chapter" as const, id: chapter };
  const committee = only("committeeId");
  if (committee) return { type: "committee" as const, id: committee };
  const department = only("departmentId");
  if (department) return { type: "department" as const, id: department };
  return { type: "entity" as const, id: entityId };
}

function contentHash(r: SpendRequestRow, lines: SpendLineRow[]): string {
  const canonical = lines
    .slice()
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((l) => [l.description, normalise(l.quantity), normalise(l.unitCost), l.accountId, ...BUDGET_DIMS.map((d) => l[d] ?? null)]);
  return createHash("sha256").update(JSON.stringify([r.requestDate, r.title, r.purpose, canonical])).digest("hex");
}

function factsOf(r: SpendRequestRow, lines: SpendLineRow[], overBudget: boolean, restrictedFund: boolean) {
  return {
    amount: { value: normalise(r.total), currency: r.currency },
    scope: approvalScope(r.entityId, lines),
    createdBy: r.requestedBy,
    overBudget,
    restrictedFund,
    contentHash: contentHash(r, lines),
  };
}

/** Throws with the details people need when the budget or a fund can't cover the request. */
function enforce(av: AvailabilityResult) {
  if (av.fundExceeded) {
    const f = av.funds.find((x) => !x.ok)!;
    const err = new ApiError(`Fund ${f.code} only has ${f.available} available; this request needs ${f.requested}.`, 422, "FUND_EXCEEDED");
    (err as ApiError & { details?: unknown }).details = av;
    throw err;
  }
  if (av.overBudget && av.controlLevel === "HARD") {
    const g = av.groups.find((x) => !x.ok)!;
    const msg = g.budgeted
      ? `This would exceed the budget: ${g.available} left on the line, ${g.requested} requested.`
      : "Part of this request has no budget line. Ask the Finance Director to add one in a budget revision.";
    const err = new ApiError(msg, 422, "BUDGET_EXCEEDED");
    (err as ApiError & { details?: unknown }).details = av;
    throw err;
  }
}

export async function previewAvailability(id: string): Promise<AvailabilityResult> {
  const [r] = await dbClient.db.select().from(SpendRequests).where(eq(SpendRequests.id, id));
  if (!r) throw new ApiError("Spend request not found", 404);
  const lines = await dbClient.db.select().from(SpendRequestLines).where(eq(SpendRequestLines.requestId, id));
  return checkAvailability(dbClient.db, r.entityId, r.requestDate, proposedFrom(lines));
}

export async function submitSpendRequest(id: string, actor: Actor, request?: RequestContext): Promise<{ request: SpendRequestRow; availability: AvailabilityResult }> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    if (r.status !== "DRAFT") throw new ApiError("Only drafts can be submitted", 409, "NOT_DRAFT");
    if (r.requestedBy !== by) throw new ApiError("Only the requester can submit this request", 403);
    const lines = await tx.select().from(SpendRequestLines).where(eq(SpendRequestLines.requestId, id)).orderBy(asc(SpendRequestLines.lineNo));
    const fy = await fiscalYearFor(tx, r.entityId, r.requestDate);
    await lockBudget(tx, r.entityId, fy.id);
    const av = await checkAvailability(tx, r.entityId, r.requestDate, proposedFrom(lines));
    enforce(av);

    const entity = await getEntityById(r.entityId, tx);
    const number = r.number ?? (await nextDocumentNumber(tx, { docType: "SR", scope: entity.code, period: String(fy.year) })).number;
    const { instance } = await submitForApproval(
      {
        docType: FinanceWorkflows.SPEND_REQUEST,
        resource: { id },
        facts: factsOf(r, lines, av.overBudget, av.funds.length > 0),
        actor,
        request,
      },
      tx,
    );
    const [pending] = await tx
      .update(SpendRequests)
      .set({ status: "PENDING_APPROVAL", number, overBudget: av.overBudget, workflowInstanceId: instance.id, submittedAt: new Date(), updatedAt: new Date() })
      .where(eq(SpendRequests.id, id))
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: "spend_request.submitted",
      resource: { type: "spend_request", id },
      metadata: { number, total: normalise(r.total), overBudget: av.overBudget, workflowInstanceId: instance.id },
      request,
    });
    if (instance.status === "APPROVED") return { request: await approveRequest(tx, pending, lines, actor, request), availability: av };
    return { request: pending, availability: av };
  });
}

async function approveRequest(tx: Tx, r: SpendRequestRow, lines: SpendLineRow[], actor: Actor, request?: RequestContext) {
  const fy = await fiscalYearFor(tx, r.entityId, r.requestDate);
  await tx.insert(Commitments).values(
    lines.map((l) => ({
      entityId: r.entityId,
      fiscalYearId: fy.id,
      sourceType: "finance.spend_request_line",
      sourceId: l.id,
      accountId: l.accountId,
      amount: normalise(l.amount),
      ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, l[d]])),
    })),
  );
  const [approved] = await tx
    .update(SpendRequests)
    .set({ status: "APPROVED", decidedAt: new Date(), updatedAt: new Date() })
    .where(eq(SpendRequests.id, r.id))
    .returning();
  await recordAuditEvent(tx, { actor, module: "finance", action: "spend_request.approved", resource: { type: "spend_request", id: r.id }, metadata: { number: r.number, total: normalise(r.total) }, request });
  await publishEvent(tx, {
    type: "finance.spend_request.approved",
    aggregate: { type: "spend_request", id: r.id },
    payload: { id: r.id, number: r.number, total: normalise(r.total), requestedBy: r.requestedBy },
    actor,
  });
  return approved;
}

export async function decideSpendRequest(
  id: string,
  decision: ApprovalDecision,
  comment: string | undefined,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
): Promise<{ request: SpendRequestRow; outcome: string }> {
  return dbClient.db.transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    if (r.status !== "PENDING_APPROVAL" || !r.workflowInstanceId) throw new ApiError("This request isn't waiting for approval", 409, "NOT_PENDING");
    const lines = await tx.select().from(SpendRequestLines).where(eq(SpendRequestLines.requestId, id)).orderBy(asc(SpendRequestLines.lineNo));
    const fy = await fiscalYearFor(tx, r.entityId, r.requestDate);
    await lockBudget(tx, r.entityId, fy.id);

    // Current facts = what was submitted, with the content re-fingerprinted:
    // any change to lines, amounts or dates since submission invalidates the approval.
    const instanceFacts = await submittedFacts(tx, r.workflowInstanceId);
    const current = { ...instanceFacts, contentHash: contentHash(r, lines), amount: { value: normalise(r.total), currency: r.currency } };

    const outcome = await decide({ instanceId: r.workflowInstanceId, decision, comment, currentFacts: current, actor, auth, request }, tx);

    if (outcome.status === "APPROVED") {
      // Final approval: someone else may have used the budget since submission.
      const av = await checkAvailability(tx, r.entityId, r.requestDate, proposedFrom(lines));
      enforce(av);
      return { request: await approveRequest(tx, r, lines, actor, request), outcome: outcome.status };
    }
    let row = r;
    if (outcome.status === "REJECTED") {
      [row] = await tx.update(SpendRequests).set({ status: "REJECTED", decidedAt: new Date(), updatedAt: new Date() }).where(eq(SpendRequests.id, id)).returning();
    } else if (outcome.status === "RETURNED" || outcome.status === "INVALIDATED") {
      [row] = await tx.update(SpendRequests).set({ status: "DRAFT", workflowInstanceId: null, updatedAt: new Date() }).where(eq(SpendRequests.id, id)).returning();
    }
    return { request: row, outcome: outcome.status };
  });
}

async function submittedFacts(tx: Tx, instanceId: string): Promise<Record<string, unknown>> {
  const rows = await tx.execute<{ facts: Record<string, unknown> }>(sql`SELECT facts FROM core.workflow_instances WHERE id = ${instanceId}`);
  if (!rows[0]) throw new ApiError("Approval request not found", 404);
  return rows[0].facts;
}

/** Releases what's left of an approved request's commitments (work done, or no longer needed). */
export async function closeSpendRequest(id: string, reason: string, actor: Actor, request?: RequestContext): Promise<SpendRequestRow> {
  if (!reason.trim()) throw new ApiError("A reason is required", 400);
  return dbClient.db.transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    if (r.status !== "APPROVED") throw new ApiError("Only approved requests can be closed", 409);
    const lineIds = (await tx.select({ id: SpendRequestLines.id }).from(SpendRequestLines).where(eq(SpendRequestLines.requestId, id))).map((l) => l.id);
    const released = await tx
      .update(Commitments)
      .set({ status: "CLOSED", closedAt: new Date() })
      .where(and(eq(Commitments.sourceType, "finance.spend_request_line"), inArray(Commitments.sourceId, lineIds), eq(Commitments.status, "OPEN")))
      .returning({ amount: Commitments.amount, consumed: Commitments.consumed });
    const [row] = await tx.update(SpendRequests).set({ status: "CLOSED", closedAt: new Date(), updatedAt: new Date() }).where(eq(SpendRequests.id, id)).returning();
    const releasedTotal = fromUnits(released.reduce((acc, c) => acc + toUnits(normalise(c.amount)) - toUnits(normalise(c.consumed)), 0n));
    await recordAuditEvent(tx, { actor, module: "finance", action: "spend_request.closed", resource: { type: "spend_request", id }, reason, metadata: { commitmentsReleased: released.length, releasedTotal }, request });
    return row;
  });
}

export async function cancelSpendRequest(id: string, reason: string, actor: Actor, request?: RequestContext): Promise<SpendRequestRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    if (r.status !== "DRAFT") throw new ApiError("Only drafts can be cancelled (withdraw pending ones through the approval request)", 409, "NOT_DRAFT");
    if (r.requestedBy !== by) throw new ApiError("Only the requester can cancel this request", 403);
    const [row] = await tx.update(SpendRequests).set({ status: "CANCELLED", updatedAt: new Date() }).where(eq(SpendRequests.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "spend_request.cancelled", resource: { type: "spend_request", id }, reason, request });
    return row;
  });
}

export async function getSpendRequest(id: string) {
  const [r] = await dbClient.db.select().from(SpendRequests).where(eq(SpendRequests.id, id));
  if (!r) return null;
  const lines = await dbClient.db
    .select({ line: SpendRequestLines, code: Accounts.code, name: Accounts.name })
    .from(SpendRequestLines)
    .innerJoin(Accounts, eq(SpendRequestLines.accountId, Accounts.id))
    .where(eq(SpendRequestLines.requestId, id))
    .orderBy(asc(SpendRequestLines.lineNo));
  const [usage, attachments, notes] = await Promise.all([commitmentUsage([id]), attachmentsOf("finance.spend_request", [id]), documentNotes(FinanceWorkflows.SPEND_REQUEST, id, r.status)]);
  return {
    ...r,
    total: normalise(r.total),
    ...(usage.get(id) ?? NO_USAGE),
    attachments: attachments.get(id) ?? [],
    ...notes,
    lines: lines.map((l) => ({ ...l.line, quantity: normalise(l.line.quantity), unitCost: normalise(l.line.unitCost), amount: normalise(l.line.amount), accountCode: l.code, accountName: l.name })),
  };
}

const NO_USAGE = { committed: "0.00", consumed: "0.00" };

/**
 * Per request: what its commitments still hold (committed, open only) and
 * what claims and bills have drawn from them (consumed).
 */
async function commitmentUsage(ids: string[]): Promise<Map<string, { committed: string; consumed: string }>> {
  const out = new Map<string, { committed: string; consumed: string }>();
  if (ids.length === 0) return out;
  const rows = await dbClient.db
    .select({
      requestId: SpendRequestLines.requestId,
      committed: sql<string>`coalesce(sum(case when ${Commitments.status} = 'OPEN' then ${Commitments.amount} - ${Commitments.consumed} else 0 end), 0)`,
      consumed: sql<string>`coalesce(sum(${Commitments.consumed}), 0)`,
    })
    .from(Commitments)
    .innerJoin(SpendRequestLines, and(eq(Commitments.sourceType, "finance.spend_request_line"), eq(Commitments.sourceId, SpendRequestLines.id)))
    .where(inArray(SpendRequestLines.requestId, ids))
    .groupBy(SpendRequestLines.requestId);
  for (const r of rows) out.set(r.requestId, { committed: normalise(r.committed), consumed: normalise(r.consumed) });
  return out;
}

export async function listSpendRequests(filters: { entityId: string; requestedBy?: string; status?: string; limit?: number }) {
  const c: SQL[] = [eq(SpendRequests.entityId, filters.entityId)];
  if (filters.requestedBy) c.push(eq(SpendRequests.requestedBy, filters.requestedBy));
  if (filters.status) c.push(eq(SpendRequests.status, filters.status));
  const rows = await dbClient.db.select().from(SpendRequests).where(and(...c)).orderBy(desc(SpendRequests.createdAt)).limit(Math.min(filters.limit ?? 100, 500));
  const usage = await commitmentUsage(rows.filter((r) => r.status === "APPROVED" || r.status === "CLOSED").map((r) => r.id));
  return rows.map((r) => ({ ...r, total: normalise(r.total), ...(usage.get(r.id) ?? NO_USAGE) }));
}
