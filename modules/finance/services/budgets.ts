/**
 * Budgets: versioned drafts → approval workflow (finance.budget) → APPROVED.
 * Approving a version supersedes the previously approved one for that
 * fiscal year. Approved and pending budgets are locked by a DB trigger;
 * revise by drafting a new version (optionally copied from the current one).
 */
import { createHash } from "crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import {
  decide,
  recordAuditEvent,
  submitForApproval,
  type Actor,
  type ApprovalDecision,
  type RequestContext,
  type SessionAuthState,
  type Tx,
} from "@/modules/core/public";
import { Accounts, BudgetLines, Budgets, FiscalYears } from "../db/schema";
import { BUDGET_DIMS, splitOf, validateBudgetLines, type BudgetLineInput } from "../domain/budget";
import { fromUnits, normalise, sum, toUnits } from "../domain/money";
import { FinanceWorkflows } from "../policies";
import { actualSpend, committedSpend } from "./availability";
import { getEntityById } from "./setup";

export type BudgetRow = typeof Budgets.$inferSelect;
export type BudgetLineRow = typeof BudgetLines.$inferSelect;

async function fiscalYearByLabel(db: Tx | typeof dbClient.db, entityId: string, year: number) {
  const [fy] = await db.select().from(FiscalYears).where(and(eq(FiscalYears.entityId, entityId), eq(FiscalYears.year, year)));
  if (!fy) throw new ApiError(`Fiscal year ${year} isn't set up`, 422, "NO_FISCAL_YEAR");
  return fy;
}

async function validateLines(db: Tx | typeof dbClient.db, entityId: string, lines: BudgetLineInput[]) {
  const problems = validateBudgetLines(lines);
  const ids = [...new Set(lines.map((l) => l.accountId))];
  const accounts = ids.length
    ? await db.select().from(Accounts).where(and(eq(Accounts.entityId, entityId), inArray(Accounts.id, ids)))
    : [];
  const byId = new Map(accounts.map((a) => [a.id, a]));
  lines.forEach((l, i) => {
    const a = byId.get(l.accountId);
    if (!a) problems.push({ line: i + 1, message: "Unknown account." });
    else if (!a.postable) problems.push({ line: i + 1, message: `${a.code} ${a.name} is a heading; budget its sub-accounts.` });
    else if (a.type !== "EXPENSE" && a.type !== "ASSET") problems.push({ line: i + 1, message: `${a.code} ${a.name}: only expense and asset (purchase) accounts are budget-controlled.` });
  });
  if (problems.length > 0) {
    const p = problems[0];
    throw new ApiError(`Line ${p.line}: ${p.message}`, 422, "INVALID_BUDGET");
  }
}

function lineRows(budgetId: string, lines: BudgetLineInput[]) {
  return lines.map((l) => ({
    budgetId,
    accountId: l.accountId,
    amount: l.amount,
    note: l.note ?? null,
    phasing: l.phasing?.length ? l.phasing.map(normalise) : null,
    ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, l[d] ?? null])),
  }));
}

export function budgetHash(budget: Pick<BudgetRow, "id" | "controlLevel">, lines: BudgetLineRow[]): string {
  const canonical = lines
    .map((l) => [l.accountId, normalise(l.amount), ...BUDGET_DIMS.map((d) => l[d] ?? null)])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return createHash("sha256").update(JSON.stringify([budget.id, budget.controlLevel, canonical])).digest("hex");
}

export async function createBudgetDraft(
  entityId: string,
  input: { year: number; name: string; controlLevel: "HARD" | "SOFT"; notes?: string; lines?: BudgetLineInput[]; copyFromApproved?: boolean },
  actor: Actor,
  request?: RequestContext,
): Promise<BudgetRow> {
  if (actor.type !== "USER") throw new ApiError("Budgets are drafted by people", 400);
  await getEntityById(entityId);
  return dbClient.db.transaction(async (tx) => {
    const fy = await fiscalYearByLabel(tx, entityId, input.year);
    let lines = input.lines ?? [];
    if (input.copyFromApproved) {
      const [current] = await tx.select().from(Budgets).where(and(eq(Budgets.fiscalYearId, fy.id), eq(Budgets.status, "APPROVED")));
      if (!current) throw new ApiError(`There's no approved ${input.year} budget to copy`, 404);
      const rows = await tx.select().from(BudgetLines).where(eq(BudgetLines.budgetId, current.id));
      lines = rows.map((r) => ({ accountId: r.accountId, amount: normalise(r.amount), note: r.note ?? undefined, phasing: r.phasing, ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, r[d]])) }));
    }
    await validateLines(tx, entityId, lines);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fin.budgets'), hashtext(${fy.id}))`);
    const [{ max }] = await tx
      .select({ max: sql<number>`coalesce(max(${Budgets.version}), 0)::int` })
      .from(Budgets)
      .where(eq(Budgets.fiscalYearId, fy.id));
    const [budget] = await tx
      .insert(Budgets)
      .values({ entityId, fiscalYearId: fy.id, name: input.name, version: max + 1, controlLevel: input.controlLevel, notes: input.notes ?? null, createdBy: actor.constituentId })
      .returning();
    if (lines.length) await tx.insert(BudgetLines).values(lineRows(budget.id, lines));
    await recordAuditEvent(tx, { actor, module: "finance", action: "budget.drafted", resource: { type: "budget", id: budget.id }, metadata: { year: input.year, version: budget.version, lines: lines.length }, request });
    return budget;
  });
}

/**
 * Changes a draft: its name, control level, notes and (optionally) lines.
 * Only drafts are editable; approved and pending versions are locked (also
 * by a DB trigger).
 */
export async function updateBudgetDraft(
  id: string,
  input: { name?: string; controlLevel?: "HARD" | "SOFT"; notes?: string | null; lines?: BudgetLineInput[] },
  actor: Actor,
  request?: RequestContext,
): Promise<BudgetRow> {
  return dbClient.db.transaction(async (tx) => {
    const b = await lockBudgetRow(tx, id);
    if (b.status !== "DRAFT") throw new ApiError("Only draft budgets can be edited; draft a new version instead", 409, "BUDGET_LOCKED");
    const patch: Partial<BudgetRow> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.controlLevel !== undefined) patch.controlLevel = input.controlLevel;
    if (input.notes !== undefined) patch.notes = input.notes?.trim() || null;
    const [row] = Object.keys(patch).length ? await tx.update(Budgets).set(patch).where(eq(Budgets.id, id)).returning() : [b];
    if (input.lines) {
      await validateLines(tx, b.entityId, input.lines);
      await tx.delete(BudgetLines).where(eq(BudgetLines.budgetId, id));
      if (input.lines.length) await tx.insert(BudgetLines).values(lineRows(id, input.lines));
    }
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: "budget.draft_updated",
      resource: { type: "budget", id },
      before: { name: b.name, controlLevel: b.controlLevel },
      after: { name: row.name, controlLevel: row.controlLevel },
      metadata: { lines: input.lines?.length ?? null },
      request,
    });
    return row;
  });
}

async function lockBudgetRow(tx: Tx, id: string) {
  const [b] = await tx.select().from(Budgets).where(eq(Budgets.id, id)).for("update");
  if (!b) throw new ApiError("Budget not found", 404);
  return b;
}

export async function replaceBudgetLines(id: string, lines: BudgetLineInput[], actor: Actor, request?: RequestContext): Promise<BudgetRow> {
  return dbClient.db.transaction(async (tx) => {
    const b = await lockBudgetRow(tx, id);
    if (b.status !== "DRAFT") throw new ApiError("Only draft budgets can be edited; draft a new version instead", 409, "BUDGET_LOCKED");
    await validateLines(tx, b.entityId, lines);
    await tx.delete(BudgetLines).where(eq(BudgetLines.budgetId, id));
    if (lines.length) await tx.insert(BudgetLines).values(lineRows(id, lines));
    await recordAuditEvent(tx, { actor, module: "finance", action: "budget.lines_replaced", resource: { type: "budget", id }, metadata: { lines: lines.length }, request });
    return b;
  });
}

function facts(b: BudgetRow, lines: BudgetLineRow[], currency: string) {
  return {
    amount: { value: lines.length ? sum(lines.map((l) => normalise(l.amount))) : "0.00", currency },
    scope: { type: "entity" as const, id: b.entityId },
    createdBy: b.createdBy ?? undefined,
    contentHash: budgetHash(b, lines),
  };
}

export async function submitBudget(id: string, actor: Actor, request?: RequestContext): Promise<BudgetRow> {
  return dbClient.db.transaction(async (tx) => {
    const b = await lockBudgetRow(tx, id);
    if (b.status !== "DRAFT") throw new ApiError("Only drafts can be submitted", 409, "NOT_DRAFT");
    const lines = await tx.select().from(BudgetLines).where(eq(BudgetLines.budgetId, id));
    if (lines.length === 0) throw new ApiError("A budget needs at least one line", 422, "INVALID_BUDGET");
    const entity = await getEntityById(b.entityId, tx);
    const { instance } = await submitForApproval(
      { docType: FinanceWorkflows.BUDGET, resource: { id }, facts: facts(b, lines, entity.baseCurrency), actor, request },
      tx,
    );
    const [pending] = await tx.update(Budgets).set({ status: "PENDING_APPROVAL", workflowInstanceId: instance.id }).where(eq(Budgets.id, id)).returning();
    if (instance.status === "APPROVED") return approve(tx, pending, actor, request);
    return pending;
  });
}

async function approve(tx: Tx, b: BudgetRow, actor: Actor, request?: RequestContext): Promise<BudgetRow> {
  const superseded = await tx
    .update(Budgets)
    .set({ status: "SUPERSEDED", supersededAt: new Date() })
    .where(and(eq(Budgets.fiscalYearId, b.fiscalYearId), eq(Budgets.status, "APPROVED")))
    .returning({ id: Budgets.id, version: Budgets.version });
  const [approved] = await tx.update(Budgets).set({ status: "APPROVED", approvedAt: new Date() }).where(eq(Budgets.id, b.id)).returning();
  await recordAuditEvent(tx, {
    actor,
    module: "finance",
    action: "budget.approved",
    resource: { type: "budget", id: b.id },
    metadata: { version: b.version, superseded },
    request,
  });
  return approved;
}

export async function decideBudget(
  id: string,
  decision: ApprovalDecision,
  comment: string | undefined,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
): Promise<{ budget: BudgetRow; outcome: string }> {
  return dbClient.db.transaction(async (tx) => {
    const b = await lockBudgetRow(tx, id);
    if (b.status !== "PENDING_APPROVAL" || !b.workflowInstanceId) throw new ApiError("This budget isn't waiting for approval", 409, "NOT_PENDING");
    const lines = await tx.select().from(BudgetLines).where(eq(BudgetLines.budgetId, id));
    const entity = await getEntityById(b.entityId, tx);
    const outcome = await decide(
      { instanceId: b.workflowInstanceId, decision, comment, currentFacts: facts(b, lines, entity.baseCurrency), actor, auth, request },
      tx,
    );
    let budget = b;
    if (outcome.status === "APPROVED") budget = await approve(tx, b, actor, request);
    else if (outcome.status === "REJECTED") [budget] = await tx.update(Budgets).set({ status: "CANCELLED" }).where(eq(Budgets.id, id)).returning();
    else if (outcome.status === "RETURNED" || outcome.status === "INVALIDATED") {
      [budget] = await tx.update(Budgets).set({ status: "DRAFT", workflowInstanceId: null }).where(eq(Budgets.id, id)).returning();
    }
    return { budget, outcome: outcome.status };
  });
}

export async function listBudgets(entityId: string) {
  return dbClient.db
    .select({ budget: Budgets, year: FiscalYears.year })
    .from(Budgets)
    .innerJoin(FiscalYears, eq(Budgets.fiscalYearId, FiscalYears.id))
    .where(eq(Budgets.entityId, entityId))
    .orderBy(desc(FiscalYears.year), desc(Budgets.version));
}

export async function getBudget(id: string) {
  const [b] = await dbClient.db.select().from(Budgets).where(eq(Budgets.id, id));
  if (!b) return null;
  const lines = await dbClient.db
    .select({ line: BudgetLines, code: Accounts.code, name: Accounts.name })
    .from(BudgetLines)
    .innerJoin(Accounts, eq(BudgetLines.accountId, Accounts.id))
    .where(eq(BudgetLines.budgetId, id))
    .orderBy(asc(Accounts.code));
  return {
    ...b,
    total: lines.length ? sum(lines.map((l) => normalise(l.line.amount))) : "0.00",
    lines: lines.map((l) => ({ ...l.line, amount: normalise(l.line.amount), phasing: l.line.phasing?.map(normalise) ?? null, accountCode: l.code, accountName: l.name })),
  };
}

/**
 * A budget with, per line, what was spent so far in its fiscal year (posted
 * actuals matching the line) and the amount on the same line of the latest
 * approved budget (earlier year, or earlier version of this year). For the
 * budget editor.
 */
export async function getBudgetWithContext(id: string) {
  const detail = await getBudget(id);
  if (!detail) return null;
  const [fy] = await dbClient.db.select().from(FiscalYears).where(eq(FiscalYears.id, detail.fiscalYearId));
  const [previous] = await dbClient.db
    .select({ id: Budgets.id })
    .from(Budgets)
    .innerJoin(FiscalYears, eq(Budgets.fiscalYearId, FiscalYears.id))
    .where(
      and(
        eq(Budgets.entityId, detail.entityId),
        inArray(Budgets.status, ["APPROVED", "SUPERSEDED"]),
        sql`${Budgets.id} <> ${id}`,
        sql`(${FiscalYears.year} < ${fy.year} OR (${FiscalYears.year} = ${fy.year} AND ${Budgets.version} < ${detail.version}))`,
      ),
    )
    .orderBy(desc(FiscalYears.year), desc(Budgets.version))
    .limit(1);
  const prevLines = previous ? await dbClient.db.select().from(BudgetLines).where(eq(BudgetLines.budgetId, previous.id)) : [];
  const keyOf = (l: { accountId: string } & Partial<Record<(typeof BUDGET_DIMS)[number], string | null>>) => [l.accountId, ...BUDGET_DIMS.map((d) => l[d] ?? "-")].join("|");
  const prevByKey = new Map(prevLines.map((l) => [keyOf(l), normalise(l.amount)]));
  const lines = await Promise.all(
    detail.lines.map(async (l) => ({
      ...l,
      spentThisYear: await actualSpend(dbClient.db, fy, l.accountId, l, splitOf(l)),
      previous: prevByKey.get(keyOf(l)) ?? null,
    })),
  );
  return { ...detail, year: fy.year, lines };
}

/** Budget vs actual vs committed for the approved budget of a fiscal year. */
export async function budgetVsActual(entityId: string, year: number) {
  const fy = await fiscalYearByLabel(dbClient.db, entityId, year);
  const [b] = await dbClient.db.select().from(Budgets).where(and(eq(Budgets.fiscalYearId, fy.id), eq(Budgets.status, "APPROVED")));
  if (!b) return { year, budget: null, lines: [], totals: null };
  const detail = (await getBudget(b.id))!;
  const lines = [];
  let tb = 0n, ta = 0n, tc = 0n;
  for (const l of detail.lines) {
    const split = splitOf(l);
    const [actual, committed] = await Promise.all([actualSpend(dbClient.db, fy, l.accountId, l, split), committedSpend(dbClient.db, fy, l.accountId, l, split)]);
    const budgetU = toUnits(l.amount), actualU = toUnits(actual), committedU = toUnits(committed);
    tb += budgetU; ta += actualU; tc += committedU;
    lines.push({
      budgetLineId: l.id,
      accountId: l.accountId,
      accountCode: l.accountCode,
      accountName: l.accountName,
      dims: Object.fromEntries(split.map((d) => [d, l[d]])),
      budget: l.amount,
      actual,
      committed,
      available: fromUnits(budgetU - actualU - committedU),
      usedPercent: budgetU === 0n ? null : Number(((actualU + committedU) * 10000n) / budgetU) / 100,
    });
  }
  return {
    year,
    budget: { id: b.id, name: b.name, version: b.version, controlLevel: b.controlLevel },
    lines,
    totals: { budget: fromUnits(tb), actual: fromUnits(ta), committed: fromUnits(tc), available: fromUnits(tb - ta - tc) },
  };
}
