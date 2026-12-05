/**
 * Paying suppliers.
 *
 *   payment voucher (PV-GH-2026-000001): which bills, how much of each,
 *     withholding tax deducted; amounts can't exceed what's still owed
 *     after other live vouchers; approval chain finance.payment_voucher
 *   → payment batch (PB-GH-2026-000001): approved vouchers paid together
 *     from one source (Paystack balance, or a manual bank/MoMo transfer);
 *     fingerprinted at creation
 *   → release: step-up; never by whoever prepared the batch, prepared or
 *     approved a voucher, or entered one of its bills; two releasers above a
 *     threshold; refused while payouts are frozen (emergency stop); the
 *     fingerprint is re-checked; each payee re-checked (supplier still
 *     active, same payment details and out of cooling-off, bill still owed)
 *     and held if anything changed
 *   → Paystack: transfer with our reference ypf_pay_<id> (no double payment
 *     on retries); outcome from webhooks or the poll job, always confirmed
 *     with Paystack's verify endpoint, never taken from the webhook body
 *   → Manual: a releaser confirms the bank's transfer reference
 *   → success: Dr 2100 AP (gross, per bill) / Cr cash (net) / Cr 2400 WHT
 *     payable; bills marked paid or part-paid. Failure: voucher back to
 *     approved, ready for another batch. A transfer reversed after success
 *     reverses the journal and reopens the bills.
 */
import { createHash, randomUUID } from "crypto";
import { and, asc, desc, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import {
  decide,
  hasFreshStepUp,
  nextDocumentNumber,
  publishEvent,
  recordAuditEvent,
  submitForApproval,
  systemActor,
  type Actor,
  type ApprovalDecision,
  type DbOrTx,
  type RequestContext,
  type SessionAuthState,
  type Tx,
} from "@/modules/core/public";
import { Bills, PaymentBatches, PaymentVoucherItems, PaymentVouchers, Payments, PayoutRecipients, TaxCodes, VendorPaymentMethods, Vendors } from "../db/schema";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import { fromUnits, normalise, sum, toUnits } from "../domain/money";
import { withholdingTax } from "../domain/payables";
import { FinanceWorkflows } from "../policies";
import { documentNotes } from "./documents";
import { getPayoutRail, type TransferStatus } from "../providers/payouts";
import { accountIdByCode, cashTarget } from "./cash";
import { postSystemJournal, reverseJournal } from "./journals";
import { getEntityById, getSetting, setSetting } from "./setup";
import { accountNumberForPayout, payoutTarget } from "./vendors";

export type VoucherRow = typeof PaymentVouchers.$inferSelect;
export type BatchRow = typeof PaymentBatches.$inferSelect;
export type PaymentRow = typeof Payments.$inferSelect;

export const PAYMENT_SOURCE = "finance.payment";
export const PAYMENT_POLICY_SETTING = "payment_policy";
export const PAYOUTS_FROZEN_SETTING = "payouts_frozen";
export const DEFAULT_PAYMENT_POLICY = {
  /** Batches above this total need two different releasers. */
  dualReleaseAbove: "20000",
  /** Ask Paystack about transfers still pending after this long. */
  verifyAfterMinutes: 30,
  /** Give up (FAILED) after this many attempts Paystack never saw. */
  maxSendAttempts: 5,
};
type PaymentPolicy = typeof DEFAULT_PAYMENT_POLICY;
export interface FreezeState {
  frozen: boolean;
  reason: string;
  by: string | null;
  at: string;
}

/** Vouchers that still hold a claim on their bills. */
const LIVE_VOUCHER = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "IN_BATCH"] as const;
const PAYABLE_BILL = ["APPROVED", "PARTIALLY_PAID"];
const FAILED_STATUSES: TransferStatus[] = ["failed", "abandoned", "blocked", "rejected"];

const localToday = (tz: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("This action needs a person", 400);
  return actor.constituentId;
}

async function paymentPolicy(entityId: string, db: DbOrTx = dbClient.db): Promise<PaymentPolicy> {
  return { ...DEFAULT_PAYMENT_POLICY, ...((await getSetting<Partial<PaymentPolicy>>(entityId, PAYMENT_POLICY_SETTING, db)) ?? {}) };
}

// ─── Emergency stop ─────────────────────────────────────────────────────────

export async function payoutsFrozen(entityId: string, db: DbOrTx = dbClient.db): Promise<FreezeState | null> {
  const s = await getSetting<FreezeState>(entityId, PAYOUTS_FROZEN_SETTING, db);
  return s?.frozen ? s : null;
}

export async function setPayoutsFrozen(entityId: string, frozen: boolean, reason: string, actor: Actor): Promise<FreezeState> {
  const state: FreezeState = { frozen, reason, by: actor.type === "USER" ? actor.constituentId : null, at: new Date().toISOString() };
  await setSetting(entityId, PAYOUTS_FROZEN_SETTING, state, actor, reason);
  await dbClient.db.transaction((tx) =>
    publishEvent(tx, { type: frozen ? "finance.payouts.frozen" : "finance.payouts.unfrozen", aggregate: { type: "legal_entity", id: entityId }, payload: { entityId, ...state }, actor }),
  );
  return state;
}

// ─── Vouchers ───────────────────────────────────────────────────────────────

export interface VoucherInput {
  vendorId: string;
  purpose: string;
  /** amount = gross to settle on that bill; defaults to everything still owed. */
  items: { billId: string; amount?: string }[];
}

interface BuiltItem {
  billId: string;
  gross: string;
  wht: string;
}

/**
 * Works out each item: what's still free to pay on the bill (outstanding
 * minus other live vouchers), and the withholding tax to deduct. The last
 * payment on a bill takes whatever WHT is left, so rounding never drifts.
 */
async function buildItems(tx: Tx, entityId: string, vendorId: string, items: VoucherInput["items"], excludeVoucherId?: string): Promise<BuiltItem[]> {
  if (items.length === 0 || items.length > 100) throw new ApiError("A payment voucher needs 1–100 bills", 400);
  const ids = items.map((i) => i.billId);
  if (new Set(ids).size !== ids.length) throw new ApiError("Each bill can appear only once", 400);
  const bills = await tx.select().from(Bills).where(inArray(Bills.id, ids)).orderBy(asc(Bills.id)).for("update");
  const byId = new Map(bills.map((b) => [b.id, b]));

  const claimed = await tx
    .select({
      billId: PaymentVoucherItems.billId,
      status: PaymentVouchers.status,
      gross: sql<string>`sum(${PaymentVoucherItems.gross})::text`,
      wht: sql<string>`sum(${PaymentVoucherItems.wht})::text`,
    })
    .from(PaymentVoucherItems)
    .innerJoin(PaymentVouchers, eq(PaymentVoucherItems.voucherId, PaymentVouchers.id))
    .where(
      and(
        inArray(PaymentVoucherItems.billId, ids),
        inArray(PaymentVouchers.status, [...LIVE_VOUCHER, "PAID"]),
        excludeVoucherId ? sql`${PaymentVouchers.id} <> ${excludeVoucherId}` : undefined,
      ),
    )
    .groupBy(PaymentVoucherItems.billId, PaymentVouchers.status);

  const out: BuiltItem[] = [];
  for (const it of items) {
    const b = byId.get(it.billId);
    if (!b || b.entityId !== entityId) throw new ApiError("Bill not found", 404);
    if (b.vendorId !== vendorId) throw new ApiError(`Bill ${b.number} is from a different supplier`, 422, "WRONG_SUPPLIER");
    if (!PAYABLE_BILL.includes(b.status)) throw new ApiError(`Bill ${b.number ?? b.vendorInvoiceNo} isn't approved for payment`, 409, "BILL_NOT_PAYABLE");
    const mine = claimed.filter((c) => c.billId === b.id);
    const reservedGross = mine.filter((c) => c.status !== "PAID").reduce((a, c) => a + toUnits(normalise(c.gross)), 0n);
    const whtAccounted = mine.reduce((a, c) => a + toUnits(normalise(c.wht)), 0n);
    const free = toUnits(normalise(b.total)) - toUnits(normalise(b.amountPaid)) - reservedGross;
    const gross = it.amount !== undefined ? toUnits(normalise(it.amount)) : free;
    if (gross <= 0n) throw new ApiError(`Nothing left to pay on bill ${b.number}`, 409, "NOTHING_TO_PAY");
    if (gross > free) throw new ApiError(`Bill ${b.number}: only ${fromUnits(free)} is left to pay (after other vouchers)`, 422, "OVER_PAYMENT");

    const whtLeft = toUnits(normalise(b.whtAmount)) - whtAccounted;
    let wht = 0n;
    if (whtLeft > 0n) {
      if (gross === free) wht = whtLeft;
      else {
        const [code] = b.whtTaxCodeId ? await tx.select().from(TaxCodes).where(eq(TaxCodes.id, b.whtTaxCodeId)) : [];
        wht = code ? toUnits(withholdingTax(fromUnits(gross), normalise(code.ratePercent))) : 0n;
        if (wht > whtLeft) wht = whtLeft;
      }
    }
    if (wht >= gross) throw new ApiError(`Bill ${b.number}: withholding tax would take the whole payment`, 422, "INVALID_VOUCHER");
    out.push({ billId: b.id, gross: fromUnits(gross), wht: fromUnits(wht) });
  }
  return out;
}

const totals = (items: BuiltItem[]) => {
  const gross = sum(items.map((i) => i.gross));
  const wht = sum(items.map((i) => i.wht));
  return { gross, wht, net: fromUnits(toUnits(gross) - toUnits(wht)) };
};

function voucherHash(v: Pick<VoucherRow, "vendorId" | "purpose">, items: { billId: string; gross: string; wht: string }[]): string {
  const canonical = items.map((i) => [i.billId, normalise(i.gross), normalise(i.wht)]).sort((a, b) => a[0].localeCompare(b[0]));
  return createHash("sha256").update(JSON.stringify([v.vendorId, v.purpose, canonical])).digest("hex");
}

async function lockVoucher(tx: Tx, id: string) {
  const [v] = await tx.select().from(PaymentVouchers).where(eq(PaymentVouchers.id, id)).for("update");
  if (!v) throw new ApiError("Payment voucher not found", 404);
  return v;
}

export async function createVoucher(entityId: string, input: VoucherInput, actor: Actor, request?: RequestContext): Promise<VoucherRow> {
  const by = requireUser(actor);
  const entity = await getEntityById(entityId);
  return dbClient.db.transaction(async (tx) => {
    const [vendor] = await tx.select().from(Vendors).where(eq(Vendors.id, input.vendorId));
    if (!vendor || vendor.entityId !== entityId) throw new ApiError("Supplier not found", 404);
    if (vendor.status !== "ACTIVE") throw new ApiError("This supplier isn't verified or is blocked", 409, "VENDOR_NOT_ACTIVE");
    const items = await buildItems(tx, entityId, input.vendorId, input.items);
    const t = totals(items);
    const [v] = await tx
      .insert(PaymentVouchers)
      .values({ entityId, vendorId: input.vendorId, currency: entity.baseCurrency, ...t, purpose: input.purpose.trim(), createdBy: by })
      .returning();
    await tx.insert(PaymentVoucherItems).values(items.map((i) => ({ voucherId: v.id, ...i })));
    await recordAuditEvent(tx, { actor, module: "finance", action: "payment_voucher.drafted", resource: { type: "payment_voucher", id: v.id }, after: { ...input, items }, request });
    return v;
  });
}

export async function submitVoucher(id: string, actor: Actor, request?: RequestContext): Promise<VoucherRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const v = await lockVoucher(tx, id);
    if (v.status !== "DRAFT") throw new ApiError("Only drafts can be submitted", 409, "NOT_DRAFT");
    if (v.createdBy !== by) throw new ApiError("Only the person who prepared this voucher can submit it", 403);
    const items = await tx.select().from(PaymentVoucherItems).where(eq(PaymentVoucherItems.voucherId, id));
    // Still payable, at the same amounts (another payment may have landed since the draft).
    const rebuilt = await buildItems(tx, v.entityId, v.vendorId, items.map((i) => ({ billId: i.billId, amount: normalise(i.gross) })), id);
    const drift = rebuilt.some((r) => normalise(items.find((i) => i.billId === r.billId)!.wht) !== r.wht);
    if (drift) throw new ApiError("The withholding tax on these bills changed; cancel this draft and prepare a new voucher", 409, "STALE_VOUCHER");

    const entity = await getEntityById(v.entityId, tx);
    const year = localToday(entity.timezone).slice(0, 4);
    const number = v.number ?? (await nextDocumentNumber(tx, { docType: "PV", scope: entity.code, period: year })).number;
    const { instance } = await submitForApproval(
      {
        docType: FinanceWorkflows.PAYMENT_VOUCHER,
        resource: { id },
        facts: {
          amount: { value: normalise(v.gross), currency: v.currency },
          scope: { type: "entity", id: v.entityId },
          createdBy: v.createdBy,
          vendorId: v.vendorId,
          net: normalise(v.net),
          contentHash: voucherHash(v, items),
        },
        actor,
        request,
      },
      tx,
    );
    const approved = instance.status === "APPROVED";
    const [row] = await tx
      .update(PaymentVouchers)
      .set({ status: approved ? "APPROVED" : "PENDING_APPROVAL", number, workflowInstanceId: instance.id, approvedAt: approved ? new Date() : null, updatedAt: new Date() })
      .where(eq(PaymentVouchers.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "payment_voucher.submitted", resource: { type: "payment_voucher", id }, metadata: { number, gross: normalise(v.gross), net: normalise(v.net) }, request });
    return row;
  });
}

export async function decideVoucher(
  id: string,
  decision: ApprovalDecision,
  comment: string | undefined,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
): Promise<{ voucher: VoucherRow; outcome: string }> {
  return dbClient.db.transaction(async (tx) => {
    const v = await lockVoucher(tx, id);
    if (v.status !== "PENDING_APPROVAL" || !v.workflowInstanceId) throw new ApiError("This voucher isn't waiting for approval", 409, "NOT_PENDING");
    const items = await tx.select().from(PaymentVoucherItems).where(eq(PaymentVoucherItems.voucherId, id));
    const submitted = (await tx.execute<{ facts: Record<string, unknown> }>(sql`SELECT facts FROM core.workflow_instances WHERE id = ${v.workflowInstanceId}`))[0].facts;
    const outcome = await decide(
      { instanceId: v.workflowInstanceId, decision, comment, currentFacts: { ...submitted, amount: { value: normalise(v.gross), currency: v.currency }, contentHash: voucherHash(v, items) }, actor, auth, request },
      tx,
    );
    let row = v;
    if (outcome.status === "APPROVED") {
      [row] = await tx.update(PaymentVouchers).set({ status: "APPROVED", approvedAt: new Date(), updatedAt: new Date() }).where(eq(PaymentVouchers.id, id)).returning();
      await recordAuditEvent(tx, { actor, module: "finance", action: "payment_voucher.approved", resource: { type: "payment_voucher", id }, metadata: { number: v.number }, request });
      await publishEvent(tx, { type: "finance.payment_voucher.approved", aggregate: { type: "payment_voucher", id }, payload: { id, number: v.number, vendorId: v.vendorId, net: normalise(v.net) }, actor });
    } else if (outcome.status === "REJECTED") {
      [row] = await tx.update(PaymentVouchers).set({ status: "REJECTED", updatedAt: new Date() }).where(eq(PaymentVouchers.id, id)).returning();
    } else if (outcome.status === "RETURNED" || outcome.status === "INVALIDATED") {
      [row] = await tx.update(PaymentVouchers).set({ status: "DRAFT", workflowInstanceId: null, updatedAt: new Date() }).where(eq(PaymentVouchers.id, id)).returning();
    }
    return { voucher: row, outcome: outcome.status };
  });
}

/** Drafts (by whoever prepared them) and approved vouchers not yet in a batch. */
export async function cancelVoucher(id: string, reason: string, actor: Actor, request?: RequestContext): Promise<VoucherRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const v = await lockVoucher(tx, id);
    if (v.status === "DRAFT" && v.createdBy !== by) throw new ApiError("Only the person who prepared this draft can cancel it", 403);
    if (v.status !== "DRAFT" && v.status !== "APPROVED") throw new ApiError(`A ${v.status.toLowerCase().replace("_", " ")} voucher can't be cancelled`, 409, "NOT_CANCELLABLE");
    const [row] = await tx.update(PaymentVouchers).set({ status: "CANCELLED", updatedAt: new Date() }).where(eq(PaymentVouchers.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "payment_voucher.cancelled", resource: { type: "payment_voucher", id }, reason, request });
    return row;
  });
}

// ─── Batches ────────────────────────────────────────────────────────────────

export interface BatchInput {
  voucherIds: string[];
  rail: "PAYSTACK" | "MANUAL";
  /** Manual transfers only: which account the money leaves from. */
  sourceAccount?: "BANK" | "MOMO";
}

function batchHash(b: Pick<BatchRow, "rail" | "sourceAccount">, payments: Pick<PaymentRow, "id" | "voucherId" | "vendorId" | "paymentMethodId" | "amount" | "providerReference">[]): string {
  const canonical = payments
    .map((p) => [p.id, p.voucherId, p.vendorId, p.paymentMethodId, normalise(p.amount), p.providerReference])
    .sort((a, c) => String(a[0]).localeCompare(String(c[0])));
  return createHash("sha256").update(JSON.stringify([b.rail, b.sourceAccount, canonical])).digest("hex");
}

export async function createBatch(entityId: string, input: BatchInput, actor: Actor, request?: RequestContext): Promise<BatchRow> {
  const by = requireUser(actor);
  const ids = [...new Set(input.voucherIds)];
  if (ids.length === 0 || ids.length > 200) throw new ApiError("A batch needs 1–200 approved vouchers", 400);
  const sourceAccount = input.rail === "PAYSTACK" ? "PAYSTACK_BALANCE" : input.sourceAccount;
  if (!sourceAccount) throw new ApiError("Say which account manual transfers leave from (BANK or MOMO)", 400);
  const entity = await getEntityById(entityId);
  const pol = await paymentPolicy(entityId);
  return dbClient.db.transaction(async (tx) => {
    const vouchers = await tx.select().from(PaymentVouchers).where(inArray(PaymentVouchers.id, ids)).orderBy(asc(PaymentVouchers.id)).for("update");
    if (vouchers.length !== ids.length || vouchers.some((v) => v.entityId !== entityId)) throw new ApiError("Payment voucher not found", 404);
    const notReady = vouchers.find((v) => v.status !== "APPROVED");
    if (notReady) throw new ApiError(`Voucher ${notReady.number ?? notReady.id} isn't approved and waiting for payment`, 409, "VOUCHER_NOT_APPROVED");

    const now = new Date();
    const payments: (typeof Payments.$inferInsert & { id: string; providerReference: string; amount: string; paymentMethodId: string | null })[] = [];
    for (const v of vouchers) {
      const target = await payoutTarget(v.vendorId, now, tx);
      if (!target.ok && (input.rail === "PAYSTACK" || target.reason !== "NO_PAYMENT_DETAILS")) {
        throw new ApiError(`Voucher ${v.number}: the supplier can't be paid yet (${target.reason.toLowerCase().replace(/_/g, " ")})`, 409, target.reason);
      }
      const method = target.ok ? target.method : null;
      if (input.rail === "PAYSTACK" && !method?.providerCode) throw new ApiError(`Voucher ${v.number}: the supplier's payment details have no bank/MoMo code for Paystack`, 409, "NO_PROVIDER_CODE");
      const id = randomUUID();
      payments.push({
        id,
        entityId,
        batchId: "",
        voucherId: v.id,
        vendorId: v.vendorId,
        paymentMethodId: method?.id ?? null,
        amount: normalise(v.net),
        currency: v.currency,
        rail: input.rail,
        providerReference: `ypf_pay_${id.replace(/-/g, "")}`,
      });
    }
    const total = sum(payments.map((p) => p.amount));
    const year = localToday(entity.timezone).slice(0, 4);
    const { number } = await nextDocumentNumber(tx, { docType: "PB", scope: entity.code, period: year });
    const [batch] = await tx
      .insert(PaymentBatches)
      .values({
        entityId,
        number,
        rail: input.rail,
        sourceAccount,
        total,
        count: payments.length,
        batchHash: batchHash({ rail: input.rail, sourceAccount }, payments),
        createdBy: by,
        requiredReleasers: toUnits(total) > toUnits(normalise(pol.dualReleaseAbove)) ? 2 : 1,
      })
      .returning();
    await tx.insert(Payments).values(payments.map((p) => ({ ...p, batchId: batch.id })));
    await tx.update(PaymentVouchers).set({ status: "IN_BATCH", updatedAt: new Date() }).where(inArray(PaymentVouchers.id, ids));
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: "payment_batch.created",
      resource: { type: "payment_batch", id: batch.id },
      metadata: { number, rail: input.rail, sourceAccount, total, count: payments.length, vouchers: vouchers.map((v) => v.number) },
      request,
    });
    return batch;
  });
}

async function lockBatch(tx: Tx, id: string) {
  const [b] = await tx.select().from(PaymentBatches).where(eq(PaymentBatches.id, id)).for("update");
  if (!b) throw new ApiError("Payment batch not found", 404);
  return b;
}

/** People who may not release this batch: who prepared it, its vouchers or bills, or approved a voucher. */
async function conflictedPeople(tx: Tx, batch: BatchRow, voucherIds: string[]): Promise<Set<string>> {
  const people = new Set<string>([batch.createdBy]);
  if (voucherIds.length === 0) return people;
  const vouchers = await tx.select().from(PaymentVouchers).where(inArray(PaymentVouchers.id, voucherIds));
  vouchers.forEach((v) => people.add(v.createdBy));
  const billCreators = await tx
    .selectDistinct({ by: Bills.createdBy })
    .from(PaymentVoucherItems)
    .innerJoin(Bills, eq(PaymentVoucherItems.billId, Bills.id))
    .where(inArray(PaymentVoucherItems.voucherId, voucherIds));
  billCreators.forEach((b) => people.add(b.by));
  const instances = vouchers.map((v) => v.workflowInstanceId).filter((x): x is string => !!x);
  if (instances.length) {
    const rows = await tx.execute<{ decided_by: string; on_behalf_of: string | null }>(
      sql`SELECT decided_by, on_behalf_of FROM core.workflow_decisions WHERE instance_id IN (${sql.join(instances.map((i) => sql`${i}::uuid`), sql`, `)})`,
    );
    for (const r of rows) {
      people.add(r.decided_by);
      if (r.on_behalf_of) people.add(r.on_behalf_of);
    }
  }
  return people;
}

/** Whether this person prepared or approved part of the batch (so can't release it). */
export async function isConflictedForBatch(batchId: string, constituentId: string): Promise<boolean> {
  const [batch] = await dbClient.db.select().from(PaymentBatches).where(eq(PaymentBatches.id, batchId));
  if (!batch) return false;
  const payments = await dbClient.db.select({ voucherId: Payments.voucherId }).from(Payments).where(eq(Payments.batchId, batchId));
  return (await conflictedPeople(dbClient.db as unknown as Tx, batch, payments.map((p) => p.voucherId))).has(constituentId);
}

/**
 * What's still free to put on a payment voucher, per bill: the total less
 * what's paid and what other live vouchers already cover.
 */
export async function freeToPay(billIds: string[], db: DbOrTx = dbClient.db): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (billIds.length === 0) return out;
  const bills = await db.select().from(Bills).where(inArray(Bills.id, billIds));
  const reserved = await db
    .select({ billId: PaymentVoucherItems.billId, gross: sql<string>`sum(${PaymentVoucherItems.gross})::text` })
    .from(PaymentVoucherItems)
    .innerJoin(PaymentVouchers, eq(PaymentVoucherItems.voucherId, PaymentVouchers.id))
    .where(and(inArray(PaymentVoucherItems.billId, billIds), inArray(PaymentVouchers.status, [...LIVE_VOUCHER])))
    .groupBy(PaymentVoucherItems.billId);
  const r = new Map(reserved.map((x) => [x.billId, toUnits(normalise(x.gross))]));
  for (const b of bills) {
    const free = PAYABLE_BILL.includes(b.status) ? toUnits(normalise(b.total)) - toUnits(normalise(b.amountPaid)) - (r.get(b.id) ?? 0n) : 0n;
    out.set(b.id, fromUnits(free > 0n ? free : 0n));
  }
  return out;
}

/** Why a queued payment must not go out now, or null if it can. */
async function preReleaseProblem(tx: Tx, p: PaymentRow, now: Date): Promise<string | null> {
  const target = await payoutTarget(p.vendorId, now, tx);
  if (!target.ok) {
    if (!(target.reason === "NO_PAYMENT_DETAILS" && p.rail === "MANUAL" && !p.paymentMethodId)) return target.reason;
  } else if (target.method.id !== p.paymentMethodId) return "PAYMENT_DETAILS_CHANGED";
  const items = await tx
    .select({ gross: PaymentVoucherItems.gross, bill: Bills })
    .from(PaymentVoucherItems)
    .innerJoin(Bills, eq(PaymentVoucherItems.billId, Bills.id))
    .where(eq(PaymentVoucherItems.voucherId, p.voucherId));
  for (const it of items) {
    if (!PAYABLE_BILL.includes(it.bill.status)) return "BILL_NOT_PAYABLE";
    if (toUnits(normalise(it.bill.total)) - toUnits(normalise(it.bill.amountPaid)) < toUnits(normalise(it.gross))) return "BILL_ALREADY_PAID";
  }
  return null;
}

export async function releaseBatch(
  id: string,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
): Promise<{ batch: BatchRow; waitingForReleasers: number; held: { paymentId: string; reason: string }[] }> {
  const by = requireUser(actor);
  if (!hasFreshStepUp(auth)) throw new ApiError("Confirm with your authenticator to release payments", 403, "STEP_UP_REQUIRED");
  const result = await dbClient.db.transaction(async (tx) => {
    const batch = await lockBatch(tx, id);
    if (await payoutsFrozen(batch.entityId, tx)) throw new ApiError("Payouts are frozen (emergency stop). Nothing can be released until they're unfrozen.", 423, "PAYOUTS_FROZEN");
    if (batch.status !== "OPEN") throw new ApiError(`This batch is ${batch.status.toLowerCase()}`, 409, "NOT_OPEN");
    if (batch.releasedBy.includes(by)) throw new ApiError("You've already released this batch; a second person must too", 409, "ALREADY_RELEASED_BY_YOU");

    const payments = await tx.select().from(Payments).where(eq(Payments.batchId, id)).orderBy(asc(Payments.id)).for("update");
    if (await conflictedPeople(tx, batch, payments.map((p) => p.voucherId)).then((s) => s.has(by))) {
      throw new ApiError("You prepared or approved part of this batch, so someone else must release it", 403, "SOD_SELF_APPROVAL");
    }
    if (batchHash(batch, payments) !== batch.batchHash) return "TAMPERED" as const;

    const releasedBy = [...batch.releasedBy, by];
    if (releasedBy.length < batch.requiredReleasers) {
      const [row] = await tx.update(PaymentBatches).set({ releasedBy }).where(eq(PaymentBatches.id, id)).returning();
      await recordAuditEvent(tx, { actor, module: "finance", action: "payment_batch.release_signed", resource: { type: "payment_batch", id }, metadata: { number: batch.number, signatures: releasedBy.length, required: batch.requiredReleasers }, request });
      return { batch: row, waitingForReleasers: batch.requiredReleasers - releasedBy.length, held: [] };
    }

    const now = new Date();
    const held: { paymentId: string; reason: string }[] = [];
    for (const p of payments.filter((x) => x.status === "QUEUED")) {
      const problem = await preReleaseProblem(tx, p, now);
      if (!problem) continue;
      held.push({ paymentId: p.id, reason: problem });
      await tx.update(Payments).set({ status: "HELD", holdReason: problem }).where(eq(Payments.id, p.id));
      await tx.update(PaymentVouchers).set({ status: "APPROVED", updatedAt: now }).where(and(eq(PaymentVouchers.id, p.voucherId), eq(PaymentVouchers.status, "IN_BATCH")));
    }
    const [row] = await tx.update(PaymentBatches).set({ releasedBy, status: "RELEASED", releasedAt: now }).where(eq(PaymentBatches.id, id)).returning();
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: "payment_batch.released",
      resource: { type: "payment_batch", id },
      metadata: { number: batch.number, total: normalise(batch.total), releasedBy, held },
      request,
    });
    await publishEvent(tx, {
      type: "finance.payment_batch.released",
      aggregate: { type: "payment_batch", id },
      payload: { id, number: batch.number, rail: batch.rail, total: normalise(batch.total), count: batch.count, held: held.length },
      actor,
    });
    return { batch: row, waitingForReleasers: 0, held };
  });

  if (result === "TAMPERED") {
    // Recorded in its own transaction so the evidence survives the refusal.
    await dbClient.db.transaction((tx) =>
      recordAuditEvent(tx, { actor, module: "finance", action: "payment_batch.tamper_detected", resource: { type: "payment_batch", id }, request }),
    );
    throw new ApiError("This batch no longer matches what was prepared. It can't be released.", 409, "BATCH_TAMPERED");
  }
  if (result.batch.status === "RELEASED" && result.batch.rail === "PAYSTACK") {
    const queued = await dbClient.db.select({ id: Payments.id }).from(Payments).where(and(eq(Payments.batchId, id), eq(Payments.status, "QUEUED")));
    for (const p of queued) await dispatchPayment(p.id).catch((err) => logger.error({ err, paymentId: p.id }, "Payout dispatch failed"));
  }
  return result;
}

/** Open batches with no release signatures yet can be cancelled; vouchers go back to approved. */
export async function cancelBatch(id: string, reason: string, actor: Actor, request?: RequestContext): Promise<BatchRow> {
  requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const b = await lockBatch(tx, id);
    if (b.status !== "OPEN") throw new ApiError(`This batch is ${b.status.toLowerCase()}`, 409, "NOT_OPEN");
    const payments = await tx.select().from(Payments).where(eq(Payments.batchId, id));
    await tx.update(Payments).set({ status: "CANCELLED" }).where(and(eq(Payments.batchId, id), eq(Payments.status, "QUEUED")));
    if (payments.length) {
      await tx
        .update(PaymentVouchers)
        .set({ status: "APPROVED", updatedAt: new Date() })
        .where(and(inArray(PaymentVouchers.id, payments.map((p) => p.voucherId)), eq(PaymentVouchers.status, "IN_BATCH")));
    }
    const [row] = await tx.update(PaymentBatches).set({ status: "CANCELLED" }).where(eq(PaymentBatches.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "payment_batch.cancelled", resource: { type: "payment_batch", id }, reason, request });
    return row;
  });
}

// ─── Sending (Paystack) ─────────────────────────────────────────────────────

async function recipientFor(methodId: string): Promise<string> {
  const [cached] = await dbClient.db.select().from(PayoutRecipients).where(eq(PayoutRecipients.paymentMethodId, methodId));
  if (cached) return cached.recipientCode;
  const [m] = await dbClient.db.select().from(VendorPaymentMethods).where(eq(VendorPaymentMethods.id, methodId));
  const [v] = await dbClient.db.select().from(Vendors).where(eq(Vendors.id, m.vendorId));
  const entity = await getEntityById(v.entityId);
  const code = await getPayoutRail().createRecipient({
    kind: m.kind as "BANK" | "MOMO",
    providerCode: m.providerCode!,
    accountNumber: await accountNumberForPayout(m),
    accountName: m.accountName,
    currency: entity.baseCurrency,
  });
  await dbClient.db.insert(PayoutRecipients).values({ paymentMethodId: methodId, recipientCode: code }).onConflictDoNothing();
  const [row] = await dbClient.db.select().from(PayoutRecipients).where(eq(PayoutRecipients.paymentMethodId, methodId));
  return row.recipientCode;
}

/**
 * Sends one queued Paystack payment. Marked SENT before the call, so a
 * crash mid-call is picked up by the poll job, which asks Paystack by our
 * reference before trying again.
 */
export async function dispatchPayment(paymentId: string): Promise<PaymentRow["status"] | "FROZEN" | "SKIPPED"> {
  const [p0] = await dbClient.db.select().from(Payments).where(eq(Payments.id, paymentId));
  if (!p0 || p0.status !== "QUEUED" || p0.rail !== "PAYSTACK") return "SKIPPED";
  let recipient: string;
  try {
    recipient = await recipientFor(p0.paymentMethodId!);
  } catch (err) {
    await dbClient.db.update(Payments).set({ lastError: (err as Error).message.slice(0, 500) }).where(eq(Payments.id, paymentId));
    throw err;
  }

  const claimed = await dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(Payments).where(eq(Payments.id, paymentId)).for("update", { skipLocked: true });
    if (!p || p.status !== "QUEUED") return null;
    const [batch] = await tx.select().from(PaymentBatches).where(eq(PaymentBatches.id, p.batchId));
    if (batch.status !== "RELEASED") return null;
    if (await payoutsFrozen(p.entityId, tx)) return "FROZEN" as const;
    const [row] = await tx
      .update(Payments)
      .set({ status: "SENT", sentAt: new Date(), attempts: sql`${Payments.attempts} + 1` })
      .where(eq(Payments.id, paymentId))
      .returning();
    return row;
  });
  if (claimed === "FROZEN") return "FROZEN";
  if (!claimed) return "SKIPPED";
  return sendTransfer(claimed, recipient);
}

async function sendTransfer(p: PaymentRow, recipient: string): Promise<PaymentRow["status"]> {
  const [v] = await dbClient.db.select().from(PaymentVouchers).where(eq(PaymentVouchers.id, p.voucherId));
  try {
    const r = await getPayoutRail().initiate({
      amountMinor: Number(toUnits(normalise(p.amount)) / 100n), // pesewas
      recipientCode: recipient,
      reference: p.providerReference,
      reason: `YPF ${v.number}`,
      currency: p.currency,
    });
    return applyProviderStatus(p.id, r.status, r.transferCode, null);
  } catch (err) {
    // Unknown whether Paystack took it: stay SENT; the poll job verifies by reference.
    await dbClient.db.update(Payments).set({ lastError: (err as Error).message.slice(0, 500) }).where(eq(Payments.id, p.id));
    logger.warn({ err, paymentId: p.id }, "Transfer initiation uncertain; will verify");
    return "SENT";
  }
}

/** Applies a status Paystack reported (from initiate or verify, never a raw webhook body). */
async function applyProviderStatus(paymentId: string, status: TransferStatus, transferCode: string | null, reason: string | null): Promise<PaymentRow["status"]> {
  const actor = systemActor("finance.payouts");
  if (transferCode) await dbClient.db.update(Payments).set({ providerTransferCode: transferCode }).where(and(eq(Payments.id, paymentId), sql`${Payments.providerTransferCode} IS NULL`));
  if (status === "success") return (await completePayment(paymentId, {}, actor)).status;
  if (status === "reversed") {
    const [p] = await dbClient.db.select().from(Payments).where(eq(Payments.id, paymentId));
    if (p.status === "SUCCESS") return (await reversePayment(paymentId, "Paystack reversed the transfer", actor)).status;
    return (await failPayment(paymentId, reason ?? "Transfer reversed", actor)).status;
  }
  if (FAILED_STATUSES.includes(status)) return (await failPayment(paymentId, reason ?? `Transfer ${status}`, actor)).status;
  if (status === "otp") {
    await dbClient.db
      .update(Payments)
      .set({ lastError: "Paystack is waiting for an OTP. Turn off OTP for API transfers; this payment stays pending until resolved." })
      .where(eq(Payments.id, paymentId));
  }
  const [p] = await dbClient.db.select().from(Payments).where(eq(Payments.id, paymentId));
  return p.status;
}

// ─── Outcomes ───────────────────────────────────────────────────────────────

async function cashLine(tx: Tx, batch: BatchRow) {
  if (batch.sourceAccount === "PAYSTACK_BALANCE") return { accountId: await accountIdByCode(tx, batch.entityId, POSTING_ACCOUNTS.PAYSTACK_CLEARING), dims: null };
  return cashTarget(tx, batch.entityId, batch.sourceAccount as "BANK" | "MOMO");
}

export async function completePayment(paymentId: string, opts: { manualReference?: string }, actor: Actor, request?: RequestContext): Promise<PaymentRow> {
  return dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(Payments).where(eq(Payments.id, paymentId)).for("update");
    if (!p) throw new ApiError("Payment not found", 404);
    if (p.status === "SUCCESS") return p;
    const expected = p.rail === "MANUAL" ? "QUEUED" : "SENT";
    if (p.status !== expected) throw new ApiError(`This payment is ${p.status.toLowerCase()}`, 409, "NOT_PAYABLE");
    const [batch] = await tx.select().from(PaymentBatches).where(eq(PaymentBatches.id, p.batchId));
    if (batch.status !== "RELEASED") throw new ApiError("The batch hasn't been released", 409, "NOT_RELEASED");
    const [v] = await tx.select().from(PaymentVouchers).where(eq(PaymentVouchers.id, p.voucherId)).for("update");
    const [vendor] = await tx.select().from(Vendors).where(eq(Vendors.id, p.vendorId));
    const items = await tx.select().from(PaymentVoucherItems).where(eq(PaymentVoucherItems.voucherId, v.id)).orderBy(asc(PaymentVoucherItems.billId));
    const bills = await tx.select().from(Bills).where(inArray(Bills.id, items.map((i) => i.billId))).orderBy(asc(Bills.id)).for("update");
    const billById = new Map(bills.map((b) => [b.id, b]));

    const entity = await getEntityById(p.entityId, tx);
    const ap = await accountIdByCode(tx, p.entityId, POSTING_ACCOUNTS.ACCOUNTS_PAYABLE);
    const cash = await cashLine(tx, batch);
    const wht = normalise(v.wht);
    const { entry } = await postSystemJournal(
      tx,
      {
        entityId: p.entityId,
        postingDate: localToday(entity.timezone),
        memo: `Payment ${v.number}: ${vendor.legalName}`,
        source: { type: PAYMENT_SOURCE, id: p.id },
        lines: [
          ...items.map((i) => ({ accountId: ap, debit: normalise(i.gross), description: `${billById.get(i.billId)!.number} ${vendor.legalName}`.slice(0, 500), dims: { vendor: p.vendorId } })),
          { accountId: cash.accountId, credit: normalise(p.amount), description: `${v.number} ${p.providerReference}`.slice(0, 500), dims: cash.dims },
          ...(toUnits(wht) > 0n
            ? [{ accountId: await accountIdByCode(tx, p.entityId, POSTING_ACCOUNTS.WHT_PAYABLE), credit: wht, description: `WHT withheld: ${vendor.legalName} ${v.number}`.slice(0, 500), dims: { vendor: p.vendorId } }]
            : []),
        ],
      },
      actor,
    );
    for (const i of items) {
      const b = billById.get(i.billId)!;
      const paid = toUnits(normalise(b.amountPaid)) + toUnits(normalise(i.gross));
      await tx
        .update(Bills)
        .set({ amountPaid: fromUnits(paid), status: paid >= toUnits(normalise(b.total)) ? "PAID" : "PARTIALLY_PAID", updatedAt: new Date() })
        .where(eq(Bills.id, b.id));
    }
    const now = new Date();
    const [row] = await tx
      .update(Payments)
      .set({ status: "SUCCESS", journalEntryId: entry.id, completedAt: now, manualReference: opts.manualReference ?? p.manualReference, lastError: null })
      .where(eq(Payments.id, p.id))
      .returning();
    await tx.update(PaymentVouchers).set({ status: "PAID", paidAt: now, updatedAt: now }).where(eq(PaymentVouchers.id, v.id));
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: "payment.completed",
      resource: { type: "payment", id: p.id },
      metadata: { voucher: v.number, amount: normalise(p.amount), wht, rail: p.rail, reference: opts.manualReference ?? p.providerReference, journal: entry.number },
      request,
    });
    await publishEvent(tx, {
      type: "finance.payment.completed",
      aggregate: { type: "payment", id: p.id },
      payload: { id: p.id, voucherId: v.id, voucherNumber: v.number, vendorId: p.vendorId, amount: normalise(p.amount), wht, currency: p.currency },
      actor,
    });
    return row;
  });
}

export async function failPayment(paymentId: string, reason: string, actor: Actor, request?: RequestContext): Promise<PaymentRow> {
  return dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(Payments).where(eq(Payments.id, paymentId)).for("update");
    if (!p) throw new ApiError("Payment not found", 404);
    if (p.status === "FAILED") return p;
    if (p.status !== "QUEUED" && p.status !== "SENT") throw new ApiError(`This payment is ${p.status.toLowerCase()}`, 409, "NOT_FAILABLE");
    const [row] = await tx.update(Payments).set({ status: "FAILED", lastError: reason.slice(0, 500), completedAt: new Date() }).where(eq(Payments.id, p.id)).returning();
    await tx.update(PaymentVouchers).set({ status: "APPROVED", updatedAt: new Date() }).where(and(eq(PaymentVouchers.id, p.voucherId), eq(PaymentVouchers.status, "IN_BATCH")));
    await recordAuditEvent(tx, { actor, module: "finance", action: "payment.failed", resource: { type: "payment", id: p.id }, reason, request });
    await publishEvent(tx, { type: "finance.payment.failed", aggregate: { type: "payment", id: p.id }, payload: { id: p.id, voucherId: p.voucherId, vendorId: p.vendorId, amount: normalise(p.amount), reason }, actor });
    return row;
  });
}

/** A transfer that succeeded and was later reversed by the provider: undo the books, reopen the bills. */
export async function reversePayment(paymentId: string, reason: string, actor: Actor): Promise<PaymentRow> {
  return dbClient.db.transaction(async (tx) => {
    const [p] = await tx.select().from(Payments).where(eq(Payments.id, paymentId)).for("update");
    if (p.status === "REVERSED") return p;
    if (p.status !== "SUCCESS" || !p.journalEntryId) throw new ApiError("Only successful payments can be reversed", 409);
    const entity = await getEntityById(p.entityId, tx);
    await reverseJournal(p.journalEntryId, { postingDate: localToday(entity.timezone), reason }, actor, { tx, allowSoftClosed: true });
    const items = await tx.select().from(PaymentVoucherItems).where(eq(PaymentVoucherItems.voucherId, p.voucherId)).orderBy(asc(PaymentVoucherItems.billId));
    for (const i of items) {
      const [b] = await tx.select().from(Bills).where(eq(Bills.id, i.billId)).for("update");
      const paid = toUnits(normalise(b.amountPaid)) - toUnits(normalise(i.gross));
      await tx.update(Bills).set({ amountPaid: fromUnits(paid), status: paid > 0n ? "PARTIALLY_PAID" : "APPROVED", updatedAt: new Date() }).where(eq(Bills.id, b.id));
    }
    const [row] = await tx.update(Payments).set({ status: "REVERSED", lastError: reason }).where(eq(Payments.id, p.id)).returning();
    await tx.update(PaymentVouchers).set({ status: "APPROVED", paidAt: null, updatedAt: new Date() }).where(and(eq(PaymentVouchers.id, p.voucherId), eq(PaymentVouchers.status, "PAID")));
    await recordAuditEvent(tx, { actor, module: "finance", action: "payment.reversed", resource: { type: "payment", id: p.id }, reason });
    await publishEvent(tx, { type: "finance.payment.reversed", aggregate: { type: "payment", id: p.id }, payload: { id: p.id, voucherId: p.voucherId, amount: normalise(p.amount), reason }, actor });
    return row;
  });
}

// ─── Manual transfers ───────────────────────────────────────────────────────

async function manualPaymentFor(tx: Tx, paymentId: string, by: string) {
  const [p] = await tx.select().from(Payments).where(eq(Payments.id, paymentId));
  if (!p) throw new ApiError("Payment not found", 404);
  if (p.rail !== "MANUAL") throw new ApiError("Paystack payments are confirmed by Paystack, not by hand", 409, "NOT_MANUAL");
  const [batch] = await tx.select().from(PaymentBatches).where(eq(PaymentBatches.id, p.batchId));
  if ((await conflictedPeople(tx, batch, [p.voucherId])).has(by)) throw new ApiError("You prepared or approved this payment, so someone else must confirm it", 403, "SOD_SELF_APPROVAL");
  return p;
}

export async function confirmManualPayment(paymentId: string, reference: string, actor: Actor, auth: SessionAuthState, request?: RequestContext): Promise<PaymentRow> {
  const by = requireUser(actor);
  if (!hasFreshStepUp(auth)) throw new ApiError("Confirm with your authenticator first", 403, "STEP_UP_REQUIRED");
  await dbClient.db.transaction((tx) => manualPaymentFor(tx, paymentId, by));
  return completePayment(paymentId, { manualReference: reference.trim() }, actor, request);
}

export async function failManualPayment(paymentId: string, reason: string, actor: Actor, request?: RequestContext): Promise<PaymentRow> {
  const by = requireUser(actor);
  await dbClient.db.transaction((tx) => manualPaymentFor(tx, paymentId, by));
  return failPayment(paymentId, reason, actor, request);
}

// ─── Webhooks and polling ───────────────────────────────────────────────────

/**
 * Paystack transfer.* webhook: only the reference is taken from the body;
 * the outcome comes from asking Paystack directly.
 */
export async function handleTransferWebhook(payload: { event?: string; data?: { reference?: string } }): Promise<{ handled: boolean; status?: string }> {
  const reference = payload.data?.reference;
  if (!reference || !reference.startsWith("ypf_pay_")) return { handled: false };
  const [p] = await dbClient.db.select().from(Payments).where(eq(Payments.providerReference, reference));
  if (!p) return { handled: false };
  const verified = await getPayoutRail().verify(reference);
  if (!verified) return { handled: true, status: p.status };
  return { handled: true, status: await applyProviderStatus(p.id, verified.status, verified.transferCode, verified.reason) };
}

/** Every few minutes: send anything left queued, and check on transfers still pending. */
export async function pollPayments(now = new Date()): Promise<{ dispatched: number; verified: number; failed: number }> {
  const out = { dispatched: 0, verified: 0, failed: 0 };
  const queued = await dbClient.db
    .select({ id: Payments.id })
    .from(Payments)
    .innerJoin(PaymentBatches, eq(Payments.batchId, PaymentBatches.id))
    .where(and(eq(Payments.status, "QUEUED"), eq(Payments.rail, "PAYSTACK"), eq(PaymentBatches.status, "RELEASED"), lt(PaymentBatches.releasedAt, new Date(now.getTime() - 60_000))))
    .limit(100);
  for (const q of queued) {
    const r = await dispatchPayment(q.id).catch((err) => logger.error({ err, paymentId: q.id }, "Payout dispatch failed"));
    if (r && r !== "SKIPPED" && r !== "FROZEN") out.dispatched++;
  }

  const sent = await dbClient.db.select().from(Payments).where(and(eq(Payments.status, "SENT"), eq(Payments.rail, "PAYSTACK"))).orderBy(asc(Payments.sentAt)).limit(200);
  for (const p of sent) {
    const pol = await paymentPolicy(p.entityId);
    if (!p.sentAt || now.getTime() - p.sentAt.getTime() < pol.verifyAfterMinutes * 60_000) continue;
    try {
      const v = await getPayoutRail().verify(p.providerReference);
      out.verified++;
      if (v) {
        const s = await applyProviderStatus(p.id, v.status, v.transferCode, v.reason);
        if (s === "FAILED") out.failed++;
        continue;
      }
      // Paystack never received it. Same reference, so a retry can't pay twice.
      if (p.attempts >= pol.maxSendAttempts) {
        await failPayment(p.id, `Paystack never received the transfer after ${p.attempts} attempts${p.lastError ? `: ${p.lastError}` : ""}`, systemActor("finance.payouts"));
        out.failed++;
        continue;
      }
      if (await payoutsFrozen(p.entityId)) continue;
      const [row] = await dbClient.db
        .update(Payments)
        .set({ attempts: sql`${Payments.attempts} + 1`, sentAt: now })
        .where(and(eq(Payments.id, p.id), eq(Payments.status, "SENT")))
        .returning();
      if (row) await sendTransfer(row, await recipientFor(row.paymentMethodId!));
    } catch (err) {
      logger.warn({ err, paymentId: p.id }, "Transfer check failed; will retry");
    }
  }
  return out;
}

/** End-of-day summary for treasury (event → notifications). */
export async function publishPaymentDigest(entityId: string, date: string) {
  const entity = await getEntityById(entityId);
  const rows = await dbClient.db.execute<{ status: string; n: number; amount: string }>(sql`
    SELECT status, count(*)::int AS n, coalesce(sum(amount), 0)::text AS amount
    FROM fin.payments
    WHERE entity_id = ${entityId}
      AND (status IN ('QUEUED', 'SENT') OR (coalesce(completed_at, created_at) AT TIME ZONE ${entity.timezone})::date = ${date}::date)
    GROUP BY status`);
  const byStatus = Object.fromEntries(rows.map((r) => [r.status, { count: r.n, amount: normalise(r.amount) }]));
  const frozen = await payoutsFrozen(entityId);
  const digest = { entityId, date, byStatus, frozen: !!frozen };
  if (rows.length === 0 && !frozen) return digest;
  await dbClient.db.transaction((tx) =>
    publishEvent(tx, { type: "finance.payments.daily_digest", aggregate: { type: "legal_entity", id: entityId }, payload: digest, actor: systemActor("finance.payouts") }),
  );
  return digest;
}

// ─── Reading ────────────────────────────────────────────────────────────────

export async function getVoucher(id: string) {
  const [v] = await dbClient.db.select({ v: PaymentVouchers, vendorName: Vendors.legalName }).from(PaymentVouchers).innerJoin(Vendors, eq(PaymentVouchers.vendorId, Vendors.id)).where(eq(PaymentVouchers.id, id));
  if (!v) return null;
  const items = await dbClient.db
    .select({ item: PaymentVoucherItems, billNumber: Bills.number, vendorInvoiceNo: Bills.vendorInvoiceNo })
    .from(PaymentVoucherItems)
    .innerJoin(Bills, eq(PaymentVoucherItems.billId, Bills.id))
    .where(eq(PaymentVoucherItems.voucherId, id));
  const payments = await dbClient.db.select().from(Payments).where(eq(Payments.voucherId, id)).orderBy(desc(Payments.createdAt));
  const notes = await documentNotes(FinanceWorkflows.PAYMENT_VOUCHER, id, v.v.status);
  return {
    ...v.v,
    ...notes,
    vendorName: v.vendorName,
    gross: normalise(v.v.gross),
    wht: normalise(v.v.wht),
    net: normalise(v.v.net),
    items: items.map((i) => ({ ...i.item, gross: normalise(i.item.gross), wht: normalise(i.item.wht), billNumber: i.billNumber, vendorInvoiceNo: i.vendorInvoiceNo })),
    payments: payments.map(publicPayment),
  };
}

export function publicPayment(p: PaymentRow) {
  return { ...p, amount: normalise(p.amount) };
}

/**
 * A supplier's bills and payments: what's owed now and what was paid to them
 * this calendar year (successful payments, net of withholding tax).
 */
export async function vendorHistory(entityId: string, vendorId: string, year = new Date().getUTCFullYear()) {
  const bills = await dbClient.db
    .select({ bill: Bills, vendorName: Vendors.legalName })
    .from(Bills)
    .innerJoin(Vendors, eq(Bills.vendorId, Vendors.id))
    .where(and(eq(Bills.entityId, entityId), eq(Bills.vendorId, vendorId)))
    .orderBy(desc(Bills.createdAt))
    .limit(500);
  const payments = await dbClient.db
    .select({ p: Payments, voucherNumber: PaymentVouchers.number, batchNumber: PaymentBatches.number, vendorName: Vendors.legalName })
    .from(Payments)
    .innerJoin(PaymentVouchers, eq(Payments.voucherId, PaymentVouchers.id))
    .innerJoin(PaymentBatches, eq(Payments.batchId, PaymentBatches.id))
    .innerJoin(Vendors, eq(Payments.vendorId, Vendors.id))
    .where(and(eq(Payments.entityId, entityId), eq(Payments.vendorId, vendorId)))
    .orderBy(desc(Payments.createdAt))
    .limit(500);
  const owed = bills.filter((b) => PAYABLE_BILL.includes(b.bill.status)).reduce((a, b) => a + toUnits(normalise(b.bill.total)) - toUnits(normalise(b.bill.amountPaid)), 0n);
  const paid = payments.filter((p) => p.p.status === "SUCCESS" && p.p.completedAt && p.p.completedAt.getUTCFullYear() === year).reduce((a, p) => a + toUnits(normalise(p.p.amount)), 0n);
  return {
    bills: bills.map((b) => ({ ...b.bill, vendorName: b.vendorName, total: normalise(b.bill.total), whtAmount: normalise(b.bill.whtAmount), amountPaid: normalise(b.bill.amountPaid) })),
    payments: payments.map((r) => ({ ...publicPayment(r.p), voucherNumber: r.voucherNumber, batchNumber: r.batchNumber, vendorName: r.vendorName, date: r.p.completedAt?.toISOString() ?? null })),
    owed: fromUnits(owed),
    paidThisYear: fromUnits(paid),
  };
}

export async function listVouchers(filters: { entityId: string; status?: string; vendorId?: string; limit?: number }) {
  const c: SQL[] = [eq(PaymentVouchers.entityId, filters.entityId)];
  if (filters.status) c.push(eq(PaymentVouchers.status, filters.status));
  if (filters.vendorId) c.push(eq(PaymentVouchers.vendorId, filters.vendorId));
  const rows = await dbClient.db
    .select({ v: PaymentVouchers, vendorName: Vendors.legalName })
    .from(PaymentVouchers)
    .innerJoin(Vendors, eq(PaymentVouchers.vendorId, Vendors.id))
    .where(and(...c))
    .orderBy(desc(PaymentVouchers.createdAt))
    .limit(Math.min(filters.limit ?? 100, 500));
  return rows.map((r) => ({ ...r.v, vendorName: r.vendorName, gross: normalise(r.v.gross), wht: normalise(r.v.wht), net: normalise(r.v.net) }));
}

export async function getBatch(id: string) {
  const [b] = await dbClient.db.select().from(PaymentBatches).where(eq(PaymentBatches.id, id));
  if (!b) return null;
  const payments = await dbClient.db
    .select({ p: Payments, voucherNumber: PaymentVouchers.number, vendorName: Vendors.legalName })
    .from(Payments)
    .innerJoin(PaymentVouchers, eq(Payments.voucherId, PaymentVouchers.id))
    .innerJoin(Vendors, eq(Payments.vendorId, Vendors.id))
    .where(eq(Payments.batchId, id))
    .orderBy(asc(PaymentVouchers.number));
  const { batchHash: _h, ...rest } = b;
  void _h;
  return { ...rest, total: normalise(b.total), payments: payments.map((r) => ({ ...publicPayment(r.p), voucherNumber: r.voucherNumber, vendorName: r.vendorName })) };
}

export async function listBatches(entityId: string, status?: string) {
  const rows = await dbClient.db
    .select()
    .from(PaymentBatches)
    .where(and(eq(PaymentBatches.entityId, entityId), status ? eq(PaymentBatches.status, status) : undefined))
    .orderBy(desc(PaymentBatches.createdAt))
    .limit(200);
  return rows.map(({ batchHash: _h, ...b }) => {
    void _h;
    return { ...b, total: normalise(b.total) };
  });
}
