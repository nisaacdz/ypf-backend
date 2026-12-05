/**
 * Money in: dues, donations and shop sales.
 *
 * Website payments (Paystack) live in the website's sub-ledger
 * (finance.financial_transactions with donations, dues payments and shop
 * order payments) and reach the general ledger through the revenue sync.
 *
 * Money paid by hand (cash, cheque, bank transfer, MoMo) is recorded here by
 * finance with an official receipt number (fin.income_receipts):
 *
 *  - dues and donations are also written to the website's sub-ledger
 *    (provider MANUAL) so the member's and donor's history shows them, and
 *    posted at once under the same source the revenue sync uses, so the sync
 *    never posts them twice;
 *  - shop sales in person post directly (the shop's orders need a website
 *    account, which walk-in customers don't have);
 *  - cash and cheques go to "awaiting deposit" (1102) until banked, bank
 *    transfers to the bank (1110), MoMo to the MoMo wallet (1120);
 *  - voiding (wrong amount, duplicate, wrong person) needs someone other
 *    than the recorder, with step-up: the posting is reversed and the
 *    sub-ledger payment marked failed, so it no longer counts as paid.
 */
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { Chapters, ChapterMemberships, Constituents, Members } from "@/db/schema/core";
import { Donations, Dues, DuesPayments, FinancialTransactions } from "@/db/schema/finance";
import { OrderItems, OrderPayments, Orders, Products } from "@/db/schema/shop";
import { Projects } from "@/db/schema/activities";
import { ensureCurrentMonthDues, getActiveDuesPolicy } from "@/shared/services/duesService";
import { hasFreshStepUp, nextDocumentNumber, recordAuditEvent, type Actor, type RequestContext, type SessionAuthState, type Tx } from "@/modules/core/public";
import { Funds, IncomeReceipts } from "../db/schema";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import { fromUnits, isMoney, normalise, toUnits } from "../domain/money";
import { accountIdByCode } from "./cash";
import { postSystemJournal, reverseJournal } from "./journals";
import { TX_SOURCE } from "./revenueSync";
import { getEntityById } from "./setup";

export type Channel = "PAYSTACK" | "MOMO" | "BANK" | "CASH" | "CHEQUE";
type HandChannel = Exclude<Channel, "PAYSTACK">;
type ReceiptRow = typeof IncomeReceipts.$inferSelect;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DEBIT_OF: Record<HandChannel, string> = {
  CASH: POSTING_ACCOUNTS.CASH_AWAITING_DEPOSIT,
  CHEQUE: POSTING_ACCOUNTS.CASH_AWAITING_DEPOSIT,
  BANK: POSTING_ACCOUNTS.BANK,
  MOMO: POSTING_ACCOUNTS.MOMO,
};
const METHOD_OF: Record<HandChannel, "CASH" | "BANK_TRANSFER" | "MOBILE_MONEY"> = { CASH: "CASH", CHEQUE: "BANK_TRANSFER", BANK: "BANK_TRANSFER", MOMO: "MOBILE_MONEY" };
const CHANNEL_NAME: Record<Channel, string> = { PAYSTACK: "Paystack", MOMO: "MoMo", BANK: "bank transfer", CASH: "cash", CHEQUE: "cheque" };
const localToday = (tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const atNoon = (date: string) => `${date}T12:00:00.000Z`;

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("This action needs a person", 400);
  return actor.constituentId;
}

function channelOf(provider: string, method: string | null): Channel {
  if (provider === "PAYSTACK") return "PAYSTACK";
  return method === "CASH" ? "CASH" : method === "MOBILE_MONEY" ? "MOMO" : "BANK";
}

/** The checks every hand-recorded payment shares: channel, reference, date, step-up. */
async function checkReceipt(entityId: string, input: { channel: Channel; reference: string; date: string }, auth: SessionAuthState) {
  if (input.channel === "PAYSTACK") throw new ApiError("Paystack payments arrive automatically; record cash, bank, MoMo or cheque payments here.", 422);
  if (!(input.channel in DEBIT_OF)) throw new ApiError("Choose how it was paid", 422);
  const reference = input.reference.trim();
  if (input.channel !== "CASH" && reference.length < 4) throw new ApiError("Enter the transaction reference from the bank, MoMo or cheque", 422, "REFERENCE_REQUIRED");
  if (!DATE.test(input.date)) throw new ApiError("Dates must be YYYY-MM-DD", 400);
  const entity = await getEntityById(entityId);
  if (input.date > localToday(entity.timezone)) throw new ApiError("The date can't be in the future", 422);
  if (reference) {
    const [dup] = await dbClient.db
      .select({ receiptNo: IncomeReceipts.receiptNo })
      .from(IncomeReceipts)
      .where(and(eq(IncomeReceipts.entityId, entityId), sql`upper(${IncomeReceipts.reference}) = ${reference.toUpperCase()}`, sql`${IncomeReceipts.status} <> 'VOIDED'`));
    if (dup) throw new ApiError(`A payment with this reference is already recorded (${dup.receiptNo}). Check it isn't a duplicate.`, 409, "DUPLICATE_REFERENCE");
  }
  if (!hasFreshStepUp(auth)) throw new ApiError("Confirm with your authenticator to record money received", 403, "STEP_UP_REQUIRED");
  return { entity, reference: reference || `CASH-${Date.now().toString(36).toUpperCase()}` };
}

async function fundId(tx: Tx, entityId: string, code: "GEN" | "PROJ") {
  const [f] = await tx.select({ id: Funds.id }).from(Funds).where(and(eq(Funds.entityId, entityId), eq(Funds.code, code)));
  if (!f) throw new ApiError(`The ${code} fund is missing`, 409, "FUND_REQUIRED");
  return f.id;
}

/** Inserts the receipt, posts it, and links the posting. */
async function receiveAndPost(
  tx: Tx,
  entity: { id: string; code: string },
  row: Omit<typeof IncomeReceipts.$inferInsert, "entityId" | "receiptNo">,
  posting: { memo: string; credit: { code: string; fund: "GEN" | "PROJ"; projectId?: string | null; chapterId?: string | null } },
  actor: Actor,
  /** Writes the website's sub-ledger record; the posting then uses the revenue sync's source so the sync skips it. */
  subledger?: (receiptNo: string) => Promise<string>,
) {
  const year = row.receivedOn.slice(0, 4);
  const { number } = await nextDocumentNumber(tx, { docType: "RC", scope: entity.code, period: year });
  const subledgerTxId = subledger ? await subledger(number) : null;
  const [rec] = await tx.insert(IncomeReceipts).values({ ...row, entityId: entity.id, receiptNo: number, subledgerTxId }).returning();
  const amount = normalise(row.amount);
  const { entry } = await postSystemJournal(
    tx,
    {
      entityId: entity.id,
      postingDate: row.receivedOn,
      memo: `${posting.memo} · ${number}`.slice(0, 500),
      source: subledgerTxId ? { type: TX_SOURCE, id: subledgerTxId } : { type: "finance.income_receipt", id: rec.id },
      lines: [
        { accountId: await accountIdByCode(tx, entity.id, DEBIT_OF[row.channel as HandChannel]), debit: amount, description: `${number} ${row.reference}`.slice(0, 500) },
        {
          accountId: await accountIdByCode(tx, entity.id, posting.credit.code),
          credit: amount,
          fundId: await fundId(tx, entity.id, posting.credit.fund),
          projectId: posting.credit.projectId ?? undefined,
          chapterId: posting.credit.chapterId ?? undefined,
          description: row.payerName.slice(0, 500),
        },
      ],
    },
    actor,
  );
  const [linked] = await tx.update(IncomeReceipts).set({ journalEntryId: entry.id }).where(eq(IncomeReceipts.id, rec.id)).returning();
  await recordAuditEvent(tx, {
    actor,
    module: "finance",
    action: `income.${String(row.kind).toLowerCase()}_recorded`,
    resource: { type: "income_receipt", id: rec.id },
    after: { receiptNo: number, amount, channel: row.channel, reference: row.reference, payer: row.payerName },
  });
  return linked;
}

async function subledgerTx(tx: Tx, input: { amount: string; currency: string; channel: HandChannel; receiptNo: string }) {
  const [t] = await tx
    .insert(FinancialTransactions)
    .values({
      amount: normalise(input.amount),
      currency: input.currency,
      status: "COMPLETED",
      paymentMethod: METHOD_OF[input.channel],
      externalProvider: "MANUAL",
      externalRef: `finance:${input.receiptNo}`,
    })
    .returning({ id: FinancialTransactions.id });
  return t.id;
}

// ─── Dues ───────────────────────────────────────────────────────────────────

async function memberName(memberId: string) {
  const [m] = await dbClient.db
    .select({ id: Members.id, status: Members.status, first: Constituents.firstName, last: Constituents.lastName, preferred: Constituents.preferredName, email: Constituents.email })
    .from(Members)
    .innerJoin(Constituents, eq(Members.constituentId, Constituents.id))
    .where(eq(Members.id, memberId));
  if (!m) throw new ApiError("Member not found", 404);
  return { ...m, name: `${m.preferred || m.first} ${m.last}`.trim() };
}

/** The dues period covering a date (the current month's is created from the policy if needed). */
async function duesFor(date: string) {
  const find = () =>
    dbClient.db
      .select()
      .from(Dues)
      .where(and(isNull(Dues.chapterId), sql`${Dues.periodStart} <= ${date}::date`, sql`${Dues.periodEnd} >= ${date}::date`))
      .orderBy(desc(Dues.periodStart))
      .limit(1);
  let [d] = await find();
  if (!d && date.slice(0, 7) === new Date().toISOString().slice(0, 7)) {
    await ensureCurrentMonthDues();
    [d] = await find();
  }
  if (!d) throw new ApiError(`No dues are set for ${date.slice(0, 7)}. Set the dues amount in the UMS first.`, 422, "NO_DUES_PERIOD");
  return d;
}

export async function recordDues(
  entityId: string,
  input: { memberId: string; channel: Channel; reference: string; date: string; note?: string | null },
  actor: Actor,
  auth: SessionAuthState,
) {
  const by = requireUser(actor);
  const member = await memberName(input.memberId);
  const dues = await duesFor(input.date);
  const { entity, reference } = await checkReceipt(entityId, input, auth);
  if (dues.currency !== entity.baseCurrency) throw new ApiError(`These dues are in ${dues.currency}; record them with a journal`, 422);
  const row = await dbClient.db.transaction(async (tx) => {
    // One payment at a time per member and period.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('fin.dues'), hashtext(${`${member.id}:${dues.id}`}))`);
    const [paid] = await tx
      .select({ v: sql<string>`coalesce(sum(${FinancialTransactions.amount}), 0)::text` })
      .from(DuesPayments)
      .innerJoin(FinancialTransactions, eq(DuesPayments.transactionId, FinancialTransactions.id))
      .where(and(eq(DuesPayments.memberId, member.id), eq(DuesPayments.duesId, dues.id), eq(FinancialTransactions.status, "COMPLETED")));
    const owed = toUnits(normalise(dues.amount)) - toUnits(normalise(paid.v));
    if (owed <= 0n) throw new ApiError(`${member.name} has already paid the dues for ${input.date.slice(0, 7)}.`, 409, "ALREADY_PAID");
    const amount = fromUnits(owed);
    const channel = input.channel as HandChannel;
    const rec = await receiveAndPost(
      tx,
      entity,
      { kind: "DUES", payerName: member.name, payerEmail: member.email, memberId: member.id, amount, channel, reference, receivedOn: input.date, note: input.note?.trim() || null, recordedBy: by },
      { memo: `Dues: ${member.name} (${CHANNEL_NAME[channel]})`, credit: { code: POSTING_ACCOUNTS.DUES, fund: "GEN", chapterId: dues.chapterId } },
      actor,
      async (receiptNo) => {
        const txId = await subledgerTx(tx, { amount, currency: dues.currency, channel, receiptNo });
        await tx.insert(DuesPayments).values({ transactionId: txId, duesId: dues.id, memberId: member.id });
        return txId;
      },
    );
    return rec;
  });
  return (await listDues(entityId, { receiptIds: [row.id] }))[0];
}

// ─── Donations ──────────────────────────────────────────────────────────────

export async function recordDonation(
  entityId: string,
  input: { donorType: "INDIVIDUAL" | "ORGANISATION" | "ANONYMOUS"; donorName: string; donorEmail?: string | null; amount: string; projectId: string | null; channel: Channel; reference: string; date: string; message?: string | null },
  actor: Actor,
  auth: SessionAuthState,
) {
  const by = requireUser(actor);
  if (!isMoney(input.amount) || toUnits(input.amount) <= 0n) throw new ApiError("Enter the amount received", 422);
  const anonymous = input.donorType === "ANONYMOUS";
  const donorName = anonymous ? "Anonymous" : input.donorName.trim();
  if (!anonymous && donorName.length < 2) throw new ApiError("Enter the donor's name", 422);
  let project: { id: string; title: string } | undefined;
  if (input.projectId) {
    [project] = await dbClient.db.select({ id: Projects.id, title: Projects.title }).from(Projects).where(eq(Projects.id, input.projectId));
    if (!project) throw new ApiError("Programme not found", 404);
  }
  const { entity, reference } = await checkReceipt(entityId, input, auth);
  const amount = normalise(input.amount);
  const channel = input.channel as HandChannel;
  const row = await dbClient.db.transaction(async (tx) => {
    const rec = await receiveAndPost(
      tx,
      entity,
      {
        kind: "DONATION",
        payerName: donorName,
        payerEmail: anonymous ? null : input.donorEmail?.trim() || null,
        donorType: input.donorType,
        projectId: project?.id ?? null,
        purpose: project?.title ?? "General support",
        amount,
        channel,
        reference,
        receivedOn: input.date,
        note: input.message?.trim() || null,
        recordedBy: by,
      },
      {
        memo: `Donation: ${donorName} (${CHANNEL_NAME[channel]})`,
        credit: project ? { code: POSTING_ACCOUNTS.DONATIONS_RESTRICTED, fund: "PROJ", projectId: project.id } : { code: POSTING_ACCOUNTS.DONATIONS_UNRESTRICTED, fund: "GEN" },
      },
      actor,
      async (receiptNo) => {
        const txId = await subledgerTx(tx, { amount, currency: entity.baseCurrency, channel, receiptNo });
        await tx.insert(Donations).values({ transactionId: txId, projectId: project?.id ?? null, guestName: anonymous ? null : donorName, guestEmail: anonymous ? null : input.donorEmail?.trim() || null, note: input.message?.trim() || null });
        return txId;
      },
    );
    return rec;
  });
  return (await listDonations(entityId, { receiptIds: [row.id] }))[0];
}

// ─── Shop sales in person ───────────────────────────────────────────────────

/** What's for sale, for the in-person sale form. */
export async function listProducts() {
  const rows = await dbClient.db.select().from(Products).where(eq(Products.isActive, true)).orderBy(Products.name);
  return rows.map((p) => {
    const attrs = (p.attributes ?? {}) as { sizes?: string[] };
    return { sku: p.sku, name: p.name, price: normalise(p.price), variants: attrs.sizes?.length ? attrs.sizes : null };
  });
}

export async function recordSale(
  entityId: string,
  input: { customerName?: string | null; customerPhone?: string | null; items: { sku: string; variant: string | null; qty: number }[]; channel: Channel; reference: string; date: string },
  actor: Actor,
  auth: SessionAuthState,
) {
  const by = requireUser(actor);
  const wanted = input.items.filter((i) => i.qty > 0);
  if (!wanted.length) throw new ApiError("Add at least one item", 422);
  const products = await dbClient.db.select().from(Products).where(inArray(Products.sku, [...new Set(wanted.map((i) => i.sku))]));
  const items = wanted.map((i) => {
    const p = products.find((x) => x.sku === i.sku);
    if (!p || !p.isActive) throw new ApiError("Unknown product", 422);
    if (!Number.isInteger(i.qty) || i.qty > 1000) throw new ApiError("Check the quantities", 422);
    const unit = normalise(p.price);
    return { productId: p.id, sku: p.sku, name: p.name, variant: i.variant, qty: i.qty, unitPrice: unit, amount: fromUnits(toUnits(unit) * BigInt(i.qty)) };
  });
  const total = fromUnits(items.reduce((a, i) => a + toUnits(i.amount), 0n));
  const { entity, reference } = await checkReceipt(entityId, input, auth);
  const channel = input.channel as HandChannel;
  const customer = input.customerName?.trim() || "Walk-in customer";
  const row = await dbClient.db.transaction((tx) =>
    receiveAndPost(
      tx,
      entity,
      { kind: "SALE", payerName: customer, payerPhone: input.customerPhone?.trim() || null, items, amount: total, channel, reference, receivedOn: input.date, recordedBy: by },
      { memo: `Shop sale in person: ${customer} (${CHANNEL_NAME[channel]})`, credit: { code: POSTING_ACCOUNTS.SHOP_SALES, fund: "GEN" } },
      actor,
    ),
  );
  return (await listSales(entityId, { receiptIds: [row.id] }))[0];
}

// ─── Voiding ────────────────────────────────────────────────────────────────

export async function voidIncome(entityId: string, id: string, reason: string, actor: Actor, auth: SessionAuthState, request?: RequestContext) {
  const by = requireUser(actor);
  const why = reason.trim();
  if (why.length < 5) throw new ApiError("Say what was wrong", 422);
  const [rec] = await dbClient.db.select().from(IncomeReceipts).where(eq(IncomeReceipts.id, id));
  if (!rec || rec.entityId !== entityId) throw new ApiError("Payments through the website or Paystack are refunded through Paystack, not voided here", 409, "NOT_MANUAL");
  if (rec.status === "VOIDED") throw new ApiError("Already voided", 409);
  if (rec.recordedBy === by) throw new ApiError("Someone other than the person who recorded it must void it", 403, "SOD_VIOLATION");
  if (!hasFreshStepUp(auth)) throw new ApiError("Confirm with your authenticator to void a receipt", 403, "STEP_UP_REQUIRED");
  const entity = await getEntityById(entityId);
  const today = localToday(entity.timezone);
  await dbClient.db.transaction(async (tx) => {
    const [locked] = await tx.select().from(IncomeReceipts).where(eq(IncomeReceipts.id, id)).for("update");
    if (locked.status === "VOIDED") throw new ApiError("Already voided", 409);
    if (locked.journalEntryId) {
      await reverseJournal(locked.journalEntryId, { postingDate: today < locked.receivedOn ? locked.receivedOn : today, reason: `Void receipt ${locked.receiptNo}: ${why}` }, actor, { tx, request });
    }
    if (locked.subledgerTxId) await tx.update(FinancialTransactions).set({ status: "FAILED", updatedAt: new Date() }).where(eq(FinancialTransactions.id, locked.subledgerTxId));
    await tx.update(IncomeReceipts).set({ status: "VOIDED", voidedBy: by, voidedAt: new Date(), voidReason: why }).where(eq(IncomeReceipts.id, id));
    await recordAuditEvent(tx, { actor, module: "finance", action: "income.voided", resource: { type: "income_receipt", id }, reason: why, metadata: { receiptNo: locked.receiptNo, kind: locked.kind }, request });
  });
}

// ─── Lists ──────────────────────────────────────────────────────────────────

const voided = (r: ReceiptRow | null) => (r?.status === "VOIDED" ? { by: r.voidedBy!, at: r.voidedAt!.toISOString(), comment: r.voidReason ?? "" } : null);
const webReceiptNo = (txId: string) => `WEB-${txId.slice(0, 8).toUpperCase()}`;

async function receiptsByTx(txIds: string[]) {
  if (!txIds.length) return new Map<string, ReceiptRow>();
  const rows = await dbClient.db.select().from(IncomeReceipts).where(inArray(IncomeReceipts.subledgerTxId, txIds));
  return new Map(rows.map((r) => [r.subledgerTxId!, r]));
}

/** Current chapter of each member. */
async function chaptersOf(memberIds: string[]) {
  if (!memberIds.length) return new Map<string, string>();
  const rows = await dbClient.db
    .select({ memberId: ChapterMemberships.memberId, name: Chapters.name })
    .from(ChapterMemberships)
    .innerJoin(Chapters, eq(ChapterMemberships.chapterId, Chapters.id))
    .where(and(inArray(ChapterMemberships.memberId, memberIds), isNull(ChapterMemberships.endedAt)));
  return new Map(rows.map((r) => [r.memberId, r.name]));
}

type Filter = { receiptIds?: string[] };

export async function listDues(entityId: string, filter: Filter = {}) {
  void entityId;
  let txFilter: string[] | undefined;
  if (filter.receiptIds) {
    txFilter = (await dbClient.db.select({ tx: IncomeReceipts.subledgerTxId }).from(IncomeReceipts).where(inArray(IncomeReceipts.id, filter.receiptIds))).map((r) => r.tx!).filter(Boolean);
    if (!txFilter.length) return [];
  }
  const rows = await dbClient.db
    .select({
      id: DuesPayments.id,
      memberId: DuesPayments.memberId,
      txId: FinancialTransactions.id,
      amount: FinancialTransactions.amount,
      status: FinancialTransactions.status,
      provider: FinancialTransactions.externalProvider,
      method: FinancialTransactions.paymentMethod,
      ref: FinancialTransactions.externalRef,
      at: FinancialTransactions.updatedAt,
      periodStart: Dues.periodStart,
      first: Constituents.firstName,
      last: Constituents.lastName,
      preferred: Constituents.preferredName,
    })
    .from(DuesPayments)
    .innerJoin(FinancialTransactions, eq(DuesPayments.transactionId, FinancialTransactions.id))
    .innerJoin(Dues, eq(DuesPayments.duesId, Dues.id))
    .innerJoin(Members, eq(DuesPayments.memberId, Members.id))
    .innerJoin(Constituents, eq(Members.constituentId, Constituents.id))
    .where(and(inArray(FinancialTransactions.status, ["COMPLETED", "REFUNDED", "FAILED"]), txFilter ? inArray(FinancialTransactions.id, txFilter) : undefined))
    .orderBy(desc(FinancialTransactions.updatedAt))
    .limit(2000);
  const recs = await receiptsByTx(rows.map((r) => r.txId));
  const chapters = await chaptersOf([...new Set(rows.map((r) => r.memberId))]);
  return rows
    .filter((r) => r.status !== "FAILED" || recs.get(r.txId)?.status === "VOIDED")
    .map((r) => {
      const rec = recs.get(r.txId) ?? null;
      return {
        id: rec?.id ?? r.id,
        receiptNo: rec?.receiptNo ?? webReceiptNo(r.txId),
        memberId: r.memberId,
        memberName: `${r.preferred || r.first} ${r.last}`.trim(),
        chapter: chapters.get(r.memberId) ?? "",
        year: new Date(r.periodStart).getFullYear(),
        period: new Date(r.periodStart).toISOString().slice(0, 7),
        amount: normalise(r.amount),
        paidAt: rec ? atNoon(rec.receivedOn) : r.at.toISOString(),
        channel: (rec?.channel as Channel | undefined) ?? channelOf(r.provider, r.method),
        reference: rec?.reference ?? (r.provider === "PAYSTACK" ? (r.ref ?? "") : (r.ref ?? "").split(" — ")[0]),
        status: rec?.status === "VOIDED" ? ("VOIDED" as const) : r.status === "REFUNDED" ? ("REFUNDED" as const) : ("PAID" as const),
        voided: voided(rec),
        source: rec ? ("MANUAL" as const) : ("WEBSITE" as const),
        recordedBy: rec?.recordedBy ?? null,
        note: rec?.note ?? null,
      };
    });
}

export async function listDonations(entityId: string, filter: Filter = {}) {
  void entityId;
  let txFilter: string[] | undefined;
  if (filter.receiptIds) {
    txFilter = (await dbClient.db.select({ tx: IncomeReceipts.subledgerTxId }).from(IncomeReceipts).where(inArray(IncomeReceipts.id, filter.receiptIds))).map((r) => r.tx!).filter(Boolean);
    if (!txFilter.length) return [];
  }
  const rows = await dbClient.db
    .select({
      id: Donations.id,
      txId: FinancialTransactions.id,
      amount: FinancialTransactions.amount,
      status: FinancialTransactions.status,
      provider: FinancialTransactions.externalProvider,
      method: FinancialTransactions.paymentMethod,
      ref: FinancialTransactions.externalRef,
      at: FinancialTransactions.updatedAt,
      projectId: Donations.projectId,
      projectTitle: Projects.title,
      purpose: Donations.purpose,
      guestName: Donations.guestName,
      guestEmail: Donations.guestEmail,
      note: Donations.note,
      constituentId: Donations.constituentId,
      first: Constituents.firstName,
      last: Constituents.lastName,
      email: Constituents.email,
    })
    .from(Donations)
    .innerJoin(FinancialTransactions, eq(Donations.transactionId, FinancialTransactions.id))
    .leftJoin(Projects, eq(Donations.projectId, Projects.id))
    .leftJoin(Constituents, eq(Donations.constituentId, Constituents.id))
    .where(and(inArray(FinancialTransactions.status, ["COMPLETED", "REFUNDED", "FAILED"]), txFilter ? inArray(FinancialTransactions.id, txFilter) : undefined))
    .orderBy(desc(FinancialTransactions.updatedAt))
    .limit(2000);
  const recs = await receiptsByTx(rows.map((r) => r.txId));
  return rows
    .filter((r) => r.status !== "FAILED" || recs.get(r.txId)?.status === "VOIDED")
    .map((r) => {
      const rec = recs.get(r.txId) ?? null;
      const name = rec?.payerName ?? (r.constituentId ? `${r.first} ${r.last}` : (r.guestName ?? "Anonymous"));
      return {
        id: rec?.id ?? r.id,
        receiptNo: rec?.receiptNo ?? webReceiptNo(r.txId),
        donorName: name,
        donorEmail: rec ? rec.payerEmail : (r.email ?? r.guestEmail ?? null),
        donorType: ((rec?.donorType as string | null) ?? (r.constituentId || r.guestName ? "INDIVIDUAL" : "ANONYMOUS")) as "INDIVIDUAL" | "ORGANISATION" | "ANONYMOUS",
        amount: normalise(r.amount),
        purpose: r.projectTitle ?? (r.purpose ? r.purpose.charAt(0) + r.purpose.slice(1).toLowerCase() : "General support"),
        projectId: r.projectId,
        channel: (rec?.channel as Channel | undefined) ?? channelOf(r.provider, r.method),
        reference: rec?.reference ?? (r.provider === "PAYSTACK" ? (r.ref ?? "") : (r.ref ?? "").split(" — ")[0]),
        receivedAt: rec ? atNoon(rec.receivedOn) : r.at.toISOString(),
        recurring: false,
        message: rec?.note ?? r.note ?? null,
        status: rec?.status === "VOIDED" ? ("VOIDED" as const) : r.status === "REFUNDED" ? ("REFUNDED" as const) : ("RECEIVED" as const),
        voided: voided(rec),
        source: rec ? ("MANUAL" as const) : ("WEBSITE" as const),
        recordedBy: rec?.recordedBy ?? null,
      };
    });
}

export async function listSales(entityId: string, filter: Filter = {}) {
  const manual = await dbClient.db
    .select()
    .from(IncomeReceipts)
    .where(and(eq(IncomeReceipts.entityId, entityId), eq(IncomeReceipts.kind, "SALE"), filter.receiptIds ? inArray(IncomeReceipts.id, filter.receiptIds) : undefined))
    .orderBy(desc(IncomeReceipts.receivedOn));
  const fromHand = manual.map((r) => ({
    id: r.id,
    orderNo: r.receiptNo.replace(/^RC-/, "SALE-"),
    receiptNo: r.receiptNo,
    customerName: r.payerName,
    customerEmail: r.payerEmail ?? "",
    customerPhone: r.payerPhone ?? "",
    items: (r.items ?? []).map((i) => ({ sku: i.sku, name: i.name, variant: i.variant, qty: i.qty, unitPrice: i.unitPrice, amount: i.amount })),
    subtotal: normalise(r.amount),
    delivery: "0.00",
    total: normalise(r.amount),
    channel: r.channel as Channel,
    reference: r.reference,
    paidAt: atNoon(r.receivedOn),
    status: r.status === "VOIDED" ? ("VOIDED" as const) : ("FULFILLED" as const),
    voided: voided(r),
    fulfilment: "PICKUP" as const,
    source: "MANUAL" as const,
    recordedBy: r.recordedBy,
  }));
  if (filter.receiptIds) return fromHand;

  const web = await dbClient.db
    .select({
      orderId: Orders.id,
      status: Orders.status,
      total: Orders.totalAmount,
      createdAt: Orders.createdAt,
      txId: FinancialTransactions.id,
      txStatus: FinancialTransactions.status,
      provider: FinancialTransactions.externalProvider,
      method: FinancialTransactions.paymentMethod,
      ref: FinancialTransactions.externalRef,
      paidAt: FinancialTransactions.updatedAt,
      first: Constituents.firstName,
      last: Constituents.lastName,
      email: Constituents.email,
      phone: Constituents.phone,
    })
    .from(OrderPayments)
    .innerJoin(Orders, eq(OrderPayments.orderId, Orders.id))
    .innerJoin(FinancialTransactions, eq(OrderPayments.transactionId, FinancialTransactions.id))
    .innerJoin(Constituents, eq(Orders.constituentId, Constituents.id))
    .where(inArray(FinancialTransactions.status, ["COMPLETED", "REFUNDED"]))
    .orderBy(desc(FinancialTransactions.updatedAt))
    .limit(2000);
  const ids = web.map((w) => w.orderId);
  const items = ids.length
    ? await dbClient.db
        .select({ orderId: OrderItems.orderId, sku: Products.sku, name: Products.name, qty: OrderItems.quantity, price: OrderItems.priceAtPurchase })
        .from(OrderItems)
        .innerJoin(Products, eq(OrderItems.productId, Products.id))
        .where(inArray(OrderItems.orderId, ids))
    : [];
  const fromWeb = web.map((w) => {
    const its = items
      .filter((i) => i.orderId === w.orderId)
      .map((i) => ({ sku: i.sku, name: i.name, variant: null, qty: i.qty, unitPrice: normalise(i.price), amount: fromUnits(toUnits(normalise(i.price)) * BigInt(i.qty)) }));
    const subtotal = fromUnits(its.reduce((a, i) => a + toUnits(i.amount), 0n));
    const total = normalise(w.total);
    const delivery = fromUnits(toUnits(total) - toUnits(subtotal));
    return {
      id: w.orderId,
      orderNo: `YPF-${w.orderId.slice(0, 6).toUpperCase()}`,
      receiptNo: webReceiptNo(w.txId),
      customerName: `${w.first} ${w.last}`,
      customerEmail: w.email ?? "",
      customerPhone: w.phone ?? "",
      items: its,
      subtotal,
      delivery: toUnits(delivery) > 0n ? delivery : "0.00",
      total,
      channel: channelOf(w.provider, w.method),
      reference: w.ref ?? "",
      paidAt: w.paidAt.toISOString(),
      status: w.txStatus === "REFUNDED" ? ("REFUNDED" as const) : w.status === "COMPLETED" ? ("FULFILLED" as const) : ("PAID" as const),
      voided: null,
      fulfilment: "DELIVERY" as const,
      source: "WEBSITE" as const,
      recordedBy: null,
    };
  });
  return [...fromHand, ...fromWeb].sort((a, b) => b.paidAt.localeCompare(a.paidAt));
}

/** Active members, this month's dues and whether they've paid them. */
export async function listMembers(entityId: string) {
  const policy = await getActiveDuesPolicy();
  const rows = await dbClient.db
    .select({ id: Members.id, startedAt: Members.startedAt, first: Constituents.firstName, last: Constituents.lastName, preferred: Constituents.preferredName, email: Constituents.email, phone: Constituents.phone })
    .from(Members)
    .innerJoin(Constituents, eq(Members.constituentId, Constituents.id))
    .where(and(eq(Members.status, "ACTIVE"), isNull(Members.endedAt)))
    .orderBy(Constituents.lastName, Constituents.firstName)
    .limit(5000);
  const month = new Date().toISOString().slice(0, 7);
  const paid = (await listDues(entityId)).filter((p) => p.period === month && p.status === "PAID");
  const byMember = new Map(paid.map((p) => [p.memberId, p]));
  const chapters = await chaptersOf(rows.map((r) => r.id));
  return rows.map((m) => ({
    id: m.id,
    name: `${m.preferred || m.first} ${m.last}`.trim(),
    email: m.email ?? "",
    phone: m.phone ?? "",
    chapter: chapters.get(m.id) ?? "",
    category: "PROFESSIONAL" as const,
    joinedYear: m.startedAt.getFullYear(),
    dues: policy ? normalise(policy.amount) : "0.00",
    paid: byMember.get(m.id) ?? null,
  }));
}
