/**
 * Petty cash floats (imprest system).
 *
 *  - The Finance Director sets up a float: name, custodian, float amount and
 *    the largest single voucher allowed.
 *  - Treasury tops it up to the float amount:
 *      Dr 1101 petty cash {pettyCashFund}   Cr bank / MoMo
 *    (the custodian can't top up their own float).
 *  - The custodian records each payment as a numbered voucher (PC-GH-2026-…),
 *    posted at once:
 *      Dr expense (fund, project…)          Cr 1101 petty cash {pettyCashFund}
 *    checked against the voucher limit, the float's balance, the budget and
 *    the receipt rules. Vouchers can't be edited or deleted (DB trigger).
 *  - Cash counts compare cash in the box with the ledger balance. A
 *    difference must be reviewed by someone other than the custodian, and
 *    is then posted to other expenses (shortage) or other income (overage).
 */
import { and, desc, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { loadSubject, nextDocumentNumber, recordAuditEvent, type Actor, type DbOrTx, type RequestContext, type Tx } from "@/modules/core/public";
import { FinanceRoles } from "../policies";
import { withDefaultFund } from "./accounts";
import { Accounts, Funds, PettyCashCounts, PettyCashFunds, PettyCashVouchers, Receipts } from "../db/schema";
import { BUDGET_DIMS, type DimValues } from "../domain/budget";
import { DEFAULT_CLAIM_POLICY, lineFlags } from "../domain/claimPolicy";
import { validateJournalLines } from "../domain/journal";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import { compare, fromUnits, isMoney, normalise, toUnits } from "../domain/money";
import { checkAvailability, fiscalYearFor, lockBudget } from "./availability";
import { accountIdByCode, cashTarget, pettyCashBalance } from "./cash";
import { postSystemJournal } from "./journals";
import { findDuplicates } from "./receipts";
import { getEntityById, getSetting } from "./setup";
import { CLAIM_POLICY_SETTING } from "./claims";

export type PettyCashFundRow = typeof PettyCashFunds.$inferSelect;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const localToday = (tz: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("This action needs a person", 400);
  return actor.constituentId;
}

async function lockFloat(tx: Tx, id: string): Promise<PettyCashFundRow> {
  const [f] = await tx.select().from(PettyCashFunds).where(eq(PettyCashFunds.id, id)).for("update");
  if (!f) throw new ApiError("Petty cash float not found", 404);
  if (!f.active) throw new ApiError("This cash box is closed", 409, "FLOAT_CLOSED");
  return f;
}

export async function createFloat(
  entityId: string,
  input: { name: string; location?: string; custodianId: string; floatAmount: string; maxVoucher: string; fundId?: string | null },
  actor: Actor,
  request?: RequestContext,
): Promise<PettyCashFundRow> {
  requireUser(actor);
  if (!isMoney(input.floatAmount) || !isMoney(input.maxVoucher) || toUnits(input.floatAmount) <= 0n || toUnits(input.maxVoucher) <= 0n) {
    throw new ApiError("Float and voucher limit must be positive amounts", 400);
  }
  if (compare(input.maxVoucher, input.floatAmount) > 0) throw new ApiError("The voucher limit can't be more than the float", 400);
  return dbClient.db.transaction(async (tx) => {
    await assertCanBeCustodian(tx, input.custodianId);
    const [row] = await tx
      .insert(PettyCashFunds)
      .values({ entityId, name: input.name.trim(), location: input.location ?? null, custodianId: input.custodianId, floatAmount: normalise(input.floatAmount), maxVoucher: normalise(input.maxVoucher), fundId: input.fundId ?? null })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ApiError(`A petty cash float called "${input.name}" already exists`, 409);
    await recordAuditEvent(tx, { actor, module: "finance", action: "petty_cash.float_created", resource: { type: "petty_cash_fund", id: row.id }, after: row, request });
    return row;
  });
}

export async function floatSummary(id: string) {
  const [f] = await dbClient.db.select().from(PettyCashFunds).where(eq(PettyCashFunds.id, id));
  if (!f) return null;
  const balance = await pettyCashBalance(dbClient.db, f.entityId, f.id);
  return {
    ...f,
    floatAmount: normalise(f.floatAmount),
    maxVoucher: normalise(f.maxVoucher),
    balance,
    topUpNeeded: fromUnits(toUnits(normalise(f.floatAmount)) - toUnits(balance)),
  };
}

export async function listFloats(entityId: string) {
  const rows = await dbClient.db.select().from(PettyCashFunds).where(eq(PettyCashFunds.entityId, entityId)).orderBy(PettyCashFunds.name);
  return Promise.all(rows.map((f) => floatSummary(f.id)));
}

/** Treasury tops the float up (by default back to its full float amount). */
export async function topUpFloat(
  id: string,
  input: { amount?: string; from: "BANK" | "MOMO"; date: string; reference: string },
  actor: Actor,
  request?: RequestContext,
) {
  const by = requireUser(actor);
  if (!DATE.test(input.date)) throw new ApiError("date must be YYYY-MM-DD", 400);
  if (!input.reference.trim()) throw new ApiError("A transfer or withdrawal reference is required", 400);
  return dbClient.db.transaction(async (tx) => {
    const f = await lockFloat(tx, id);
    if (f.custodianId === by) throw new ApiError("The custodian can't top up their own float", 403, "SOD_SELF_APPROVAL");
    const balance = await pettyCashBalance(tx, f.entityId, f.id);
    const needed = toUnits(normalise(f.floatAmount)) - toUnits(balance);
    const amount = input.amount ? toUnits(input.amount) : needed;
    if (amount <= 0n) throw new ApiError("The float is already full", 409, "FLOAT_FULL");
    if (toUnits(balance) + amount > toUnits(normalise(f.floatAmount))) throw new ApiError(`That would take the float above ${normalise(f.floatAmount)}`, 422, "ABOVE_FLOAT");
    const from = await cashTarget(tx, f.entityId, input.from);
    const pc = await cashTarget(tx, f.entityId, "PETTY_CASH", f.id);
    const { entry } = await postSystemJournal(
      tx,
      {
        entityId: f.entityId,
        postingDate: input.date,
        memo: `Petty cash top-up: ${f.name} (${input.reference.trim()})`,
        source: { type: "finance.petty_cash_topup", id: `${f.id}:${Date.now()}` },
        lines: [
          { accountId: pc.accountId, debit: fromUnits(amount), description: `Top-up of ${f.name}`, dims: pc.dims },
          { accountId: from.accountId, credit: fromUnits(amount), description: input.reference.trim().slice(0, 200) },
        ],
      },
      actor,
    );
    await recordAuditEvent(tx, { actor, module: "finance", action: "petty_cash.topped_up", resource: { type: "petty_cash_fund", id }, metadata: { amount: fromUnits(amount), journal: entry.number }, request });
    return { journal: entry.number, amount: fromUnits(amount), balance: fromUnits(toUnits(balance) + amount) };
  });
}

export interface VoucherInput extends DimValues {
  voucherDate: string;
  payee: string;
  description: string;
  amount: string;
  accountId: string;
  receiptId?: string | null;
  /** The paper receipt is kept in the cash box (no photo uploaded). */
  receiptKept?: boolean;
  justification?: string | null;
}

/** The custodian records a payment from the float; it posts immediately. */
export async function recordVoucher(id: string, input: VoucherInput, actor: Actor, request?: RequestContext) {
  const by = requireUser(actor);
  if (!DATE.test(input.voucherDate)) throw new ApiError("voucherDate must be YYYY-MM-DD", 400);
  if (!isMoney(input.amount) || toUnits(input.amount) <= 0n) throw new ApiError("The amount must be positive", 400);
  if (!input.payee.trim() || !input.description.trim()) throw new ApiError("Payee and description are required", 400);
  return dbClient.db.transaction(async (tx) => {
    const f = await lockFloat(tx, id);
    if (f.custodianId !== by) throw new ApiError("Only this float's custodian can record vouchers", 403);
    [input] = await withDefaultFund(tx, f.entityId, [input]);
    const entity = await getEntityById(f.entityId, tx);
    const amount = normalise(input.amount);
    if (compare(amount, normalise(f.maxVoucher)) > 0) {
      throw new ApiError(`Petty cash vouchers are limited to ${normalise(f.maxVoucher)}; use an expense claim or spend request for this.`, 422, "VOUCHER_LIMIT");
    }
    const balance = await pettyCashBalance(tx, f.entityId, f.id);
    if (compare(amount, balance) > 0) throw new ApiError(`The float only holds ${balance}. Ask treasury for a top-up.`, 422, "FLOAT_EMPTY");

    const [account] = await tx.select().from(Accounts).where(and(eq(Accounts.entityId, f.entityId), eq(Accounts.id, input.accountId)));
    if (!account || account.type !== "EXPENSE") throw new ApiError("Choose an expense account", 422, "INVALID_VOUCHER");
    const v = validateJournalLines([{ ...input, debit: amount }, { accountId: "__balancing__", credit: "0" }], new Map([[account.id, account]]));
    const problem = v.problems.find((p) => p.line === 1);
    if (problem) throw new ApiError(problem.message, 422, "INVALID_VOUCHER");

    // Receipt rules (same as claims).
    let receipt = null as typeof Receipts.$inferSelect | null;
    if (input.receiptId) {
      [receipt] = await tx.select().from(Receipts).where(eq(Receipts.id, input.receiptId));
      if (!receipt || receipt.entityId !== f.entityId || receipt.uploadedBy !== by) throw new ApiError("Attach a receipt you uploaded", 422, "INVALID_VOUCHER");
    }
    const dup = receipt ? (await findDuplicates(receipt))[0] : undefined;
    const settings = { ...DEFAULT_CLAIM_POLICY, ...((await getSetting<object>(f.entityId, CLAIM_POLICY_SETTING, tx)) ?? {}) };
    const flags = lineFlags(
      {
        lineNo: 1,
        expenseDate: input.voucherDate,
        amount,
        hasReceipt: !!receipt || !!input.receiptKept,
        receipt: receipt ? { total: receipt.total ? normalise(receipt.total) : null, currency: receipt.currency, receiptDate: receipt.receiptDate } : null,
        duplicate: dup ? { kind: dup.kind, claimNumber: dup.claimNumber } : null,
      },
      entity.baseCurrency,
      settings,
      localToday(entity.timezone),
    );
    const block = flags.find((x) => x.severity === "BLOCK");
    if (block) throw new ApiError(block.message, 422, "POLICY_VIOLATIONS");
    if (flags.length && !input.justification?.trim()) throw new ApiError(`${flags[0].message} Add a justification to continue.`, 422, "POLICY_VIOLATIONS");

    // Budget.
    const fy = await fiscalYearFor(tx, f.entityId, input.voucherDate);
    await lockBudget(tx, f.entityId, fy.id);
    const av = await checkAvailability(tx, f.entityId, input.voucherDate, [{ accountId: input.accountId, amount, ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, input[d] ?? null])) }]);
    if (av.fundExceeded) throw new ApiError("The restricted fund doesn't have enough left for this", 422, "FUND_EXCEEDED");
    if (av.overBudget && av.controlLevel === "HARD") throw new ApiError("This would exceed the budget for that line", 422, "BUDGET_EXCEEDED");

    const { number } = await nextDocumentNumber(tx, { docType: "PC", scope: entity.code, period: String(fy.year) });
    const pc = await cashTarget(tx, f.entityId, "PETTY_CASH", f.id);
    const dims = Object.fromEntries(BUDGET_DIMS.map((d) => [d, input[d] ?? null]));
    const { entry } = await postSystemJournal(
      tx,
      {
        entityId: f.entityId,
        postingDate: input.voucherDate,
        memo: `Petty cash ${number}: ${input.payee.trim()}`,
        source: { type: "finance.petty_cash_voucher", id: number },
        lines: [
          { accountId: input.accountId, debit: amount, description: input.description.trim().slice(0, 500), ...dims },
          { accountId: pc.accountId, credit: amount, description: `${f.name} ${number}`, dims: pc.dims },
        ],
      },
      actor,
    );
    const [voucher] = await tx
      .insert(PettyCashVouchers)
      .values({
        pettyCashFundId: f.id,
        number,
        voucherDate: input.voucherDate,
        payee: input.payee.trim(),
        description: input.description.trim(),
        amount,
        accountId: input.accountId,
        ...dims,
        receiptId: input.receiptId ?? null,
        receiptKept: !receipt && !!input.receiptKept,
        justification: input.justification?.trim() || null,
        flags,
        journalEntryId: entry.id,
        recordedBy: by,
      })
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "petty_cash.voucher_recorded", resource: { type: "petty_cash_voucher", id: voucher.id }, metadata: { number, amount, journal: entry.number, flags: flags.map((x) => x.code) }, request });
    return { voucher: { ...voucher, amount }, journal: entry.number, balance: fromUnits(toUnits(balance) - toUnits(amount)) };
  });
}

export async function listVouchers(id: string, limit = 200) {
  const rows = await dbClient.db
    .select({ v: PettyCashVouchers, code: Accounts.code, name: Accounts.name })
    .from(PettyCashVouchers)
    .innerJoin(Accounts, eq(PettyCashVouchers.accountId, Accounts.id))
    .where(eq(PettyCashVouchers.pettyCashFundId, id))
    .orderBy(desc(PettyCashVouchers.voucherDate), desc(PettyCashVouchers.number))
    .limit(Math.min(limit, 1000));
  return rows.map(({ v, code, name }) => ({ ...v, amount: normalise(v.amount), accountCode: code, accountName: name, hasReceipt: !!v.receiptId || v.receiptKept }));
}

/** Cash counts of a float, newest first. */
export async function listCounts(id: string, limit = 100) {
  const rows = await dbClient.db.select().from(PettyCashCounts).where(eq(PettyCashCounts.pettyCashFundId, id)).orderBy(desc(PettyCashCounts.countedAt)).limit(Math.min(limit, 500));
  return rows.map((c) => ({ ...c, countedAmount: normalise(c.countedAmount), bookBalance: normalise(c.bookBalance), variance: normalise(c.variance) }));
}

/**
 * A treasurer tops cash boxes up and releases payments, so they can't also
 * hold one (they'd be refilling their own box).
 */
async function assertCanBeCustodian(db: DbOrTx, constituentId: string) {
  const subject = await loadSubject(constituentId, undefined, db);
  const now = Date.now();
  if (subject.grants.some((g) => g.role === FinanceRoles.TREASURER && (!g.validUntil || g.validUntil.getTime() > now))) {
    throw new ApiError("A treasurer tops up cash boxes, so they can't also look after one", 409, "SOD_VIOLATION");
  }
}

/**
 * Changes a cash box: name, location, custodian, float and voucher limit, or
 * closes it. A box can only be closed once it's empty (count it and bank
 * what's left first), and the float can't go below what it holds.
 */
export async function updateFloat(
  id: string,
  input: { name?: string; location?: string | null; custodianId?: string; floatAmount?: string; maxVoucher?: string; active?: boolean },
  actor: Actor,
  request?: RequestContext,
): Promise<PettyCashFundRow> {
  requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const f = await lockFloat(tx, id);
    const floatAmount = input.floatAmount !== undefined ? normalise(input.floatAmount) : normalise(f.floatAmount);
    const maxVoucher = input.maxVoucher !== undefined ? normalise(input.maxVoucher) : normalise(f.maxVoucher);
    if (!isMoney(floatAmount) || !isMoney(maxVoucher) || toUnits(floatAmount) <= 0n || toUnits(maxVoucher) <= 0n) throw new ApiError("Float and voucher limit must be positive amounts", 422);
    if (compare(maxVoucher, floatAmount) > 0) throw new ApiError("One payment can't be more than the whole box", 422);
    const balance = await pettyCashBalance(tx, f.entityId, f.id);
    if (compare(balance, floatAmount) > 0) throw new ApiError(`The box holds ${balance}; count it and bank the extra before lowering the float`, 409);
    if (input.active === false && f.active && toUnits(balance) !== 0n) throw new ApiError(`The box still holds ${balance}. Count the cash and bank what's left before closing it.`, 409, "FLOAT_NOT_EMPTY");
    if (input.custodianId && input.custodianId !== f.custodianId) await assertCanBeCustodian(tx, input.custodianId);
    const [row] = await tx
      .update(PettyCashFunds)
      .set({
        name: input.name?.trim() || f.name,
        location: input.location === undefined ? f.location : input.location?.trim() || null,
        custodianId: input.custodianId ?? f.custodianId,
        floatAmount,
        maxVoucher,
        active: input.active ?? f.active,
      })
      .where(eq(PettyCashFunds.id, id))
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: input.active === false && f.active ? "petty_cash.float_closed" : "petty_cash.float_updated",
      resource: { type: "petty_cash_fund", id },
      before: { name: f.name, custodianId: f.custodianId, floatAmount: normalise(f.floatAmount), maxVoucher: normalise(f.maxVoucher), active: f.active },
      after: { name: row.name, custodianId: row.custodianId, floatAmount: row.floatAmount, maxVoucher: row.maxVoucher, active: row.active },
      request,
    });
    return row;
  });
}

// ─── Cash counts ────────────────────────────────────────────────────────────

const DENOMINATIONS = ["200", "100", "50", "20", "10", "5", "2", "1", "0.50", "0.20", "0.10"];

export function countFromDenominations(d: Record<string, number>): string {
  let units = 0n;
  for (const [note, qty] of Object.entries(d)) {
    if (!DENOMINATIONS.includes(note)) throw new ApiError(`Unknown denomination ${note}`, 400);
    if (!Number.isInteger(qty) || qty < 0) throw new ApiError("Counts must be whole numbers", 400);
    units += toUnits(note) * BigInt(qty);
  }
  return fromUnits(units);
}

export async function countCash(
  id: string,
  input: { countedAmount?: string; denominations?: Record<string, number>; witnessId?: string | null },
  actor: Actor,
  request?: RequestContext,
) {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const f = await lockFloat(tx, id);
    if (f.custodianId !== by) throw new ApiError("Only the custodian counts their float (with a witness if you can)", 403);
    const counted = input.denominations ? countFromDenominations(input.denominations) : input.countedAmount;
    if (!counted || !isMoney(counted)) throw new ApiError("Give the counted amount or the count per note and coin", 400);
    const book = await pettyCashBalance(tx, f.entityId, f.id);
    const variance = fromUnits(toUnits(normalise(counted)) - toUnits(book));
    const [row] = await tx
      .insert(PettyCashCounts)
      .values({
        pettyCashFundId: f.id,
        countedBy: by,
        witnessId: input.witnessId ?? null,
        denominations: input.denominations ?? null,
        countedAmount: normalise(counted),
        bookBalance: book,
        variance,
        status: toUnits(variance) === 0n ? "MATCHED" : "PENDING_REVIEW",
      })
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "petty_cash.counted", resource: { type: "petty_cash_count", id: row.id }, metadata: { float: f.name, counted: normalise(counted), book, variance }, request });
    return { ...row, countedAmount: normalise(row.countedAmount), bookBalance: normalise(row.bookBalance), variance: normalise(row.variance) };
  });
}

/** Someone other than the custodian accepts a count difference; it's posted. */
export async function acceptCount(countId: string, note: string, actor: Actor, request?: RequestContext) {
  const by = requireUser(actor);
  if (!note.trim()) throw new ApiError("Explain the difference before accepting it", 400);
  return dbClient.db.transaction(async (tx) => {
    const [c] = await tx.select().from(PettyCashCounts).where(eq(PettyCashCounts.id, countId)).for("update");
    if (!c) throw new ApiError("Cash count not found", 404);
    if (c.status !== "PENDING_REVIEW") throw new ApiError("This count has no difference waiting for review", 409);
    const f = await lockFloat(tx, c.pettyCashFundId);
    if (f.custodianId === by || c.countedBy === by) throw new ApiError("The custodian can't accept their own count difference", 403, "SOD_SELF_APPROVAL");

    const variance = toUnits(normalise(c.variance));
    const abs = fromUnits(variance < 0n ? -variance : variance);
    const pc = await cashTarget(tx, f.entityId, "PETTY_CASH", f.id);
    const gen = f.fundId ?? (await tx.select().from(Funds).where(and(eq(Funds.entityId, f.entityId), eq(Funds.code, "GEN"))))[0]?.id;
    const shortage = variance < 0n;
    const other = await accountIdByCode(tx, f.entityId, shortage ? POSTING_ACCOUNTS.OTHER_EXPENSES : POSTING_ACCOUNTS.OTHER_INCOME);
    const entity = await getEntityById(f.entityId, tx);
    const { entry } = await postSystemJournal(
      tx,
      {
        entityId: f.entityId,
        postingDate: localToday(entity.timezone),
        memo: `Petty cash count ${shortage ? "shortage" : "overage"}: ${f.name}`,
        source: { type: "finance.petty_cash_count", id: c.id },
        lines: shortage
          ? [
              { accountId: other, debit: abs, fundId: gen, description: note.trim().slice(0, 500) },
              { accountId: pc.accountId, credit: abs, dims: pc.dims, description: `Count difference ${f.name}` },
            ]
          : [
              { accountId: pc.accountId, debit: abs, dims: pc.dims, description: `Count difference ${f.name}` },
              { accountId: other, credit: abs, fundId: gen, description: note.trim().slice(0, 500) },
            ],
      },
      actor,
    );
    const [row] = await tx
      .update(PettyCashCounts)
      .set({ status: "ACCEPTED", reviewedBy: by, reviewedAt: new Date(), reviewNote: note.trim(), journalEntryId: entry.id })
      .where(eq(PettyCashCounts.id, countId))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "petty_cash.count_accepted", resource: { type: "petty_cash_count", id: countId }, metadata: { variance: normalise(c.variance), journal: entry.number }, reason: note, request });
    return row;
  });
}

