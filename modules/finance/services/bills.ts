/**
 * Bills (supplier invoices).
 *
 *   draft (lines, invoice file, optional spend request)
 *    → submit: supplier must be verified; duplicate invoice numbers are
 *      refused (unique index) and look-alike invoices need a justification;
 *      expected withholding tax worked out from the supplier's category;
 *      budget: drawn from the spend request's commitments, the rest checked;
 *      numbered BL-GH-2026-000001; approval chain finance.bill
 *    → APPROVED: commitments consumed; journal posted
 *        Dr expense lines (fund, project…)   Cr 2100 accounts payable {vendor}
 *    (payment, with WHT deducted, comes with payment vouchers)
 *
 * Bill lines are locked once a bill leaves draft (DB trigger).
 */
import { createHash } from "crypto";
import { and, asc, desc, eq, gte, inArray, lte, ne, notInArray, sql, type SQL } from "drizzle-orm";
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
import { Accounts, BillLines, Bills, Receipts, SpendRequests, Vendors } from "../db/schema";
import { BUDGET_DIMS, type DimValues } from "../domain/budget";
import { validateJournalLines } from "../domain/journal";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import { fromUnits, isMoney, normalise, sum, toUnits } from "../domain/money";
import { withholdingTax } from "../domain/payables";
import { FinanceWorkflows } from "../policies";
import { checkAvailability, fiscalYearFor, lockBudget, type AvailabilityResult } from "./availability";
import { withDefaultFund } from "./accounts";
import { accountIdByCode } from "./cash";
import { allocate, consume, openCommitmentsFor } from "./commitmentCoverage";
import { postSystemJournal } from "./journals";
import { documentNotes } from "./documents";
import { getEntityById } from "./setup";
import { approvalScope } from "./spendRequests";
import { whtCodeFor } from "./taxes";

export type BillRow = typeof Bills.$inferSelect;
export type BillLineRow = typeof BillLines.$inferSelect;

export const BILL_SOURCE = "finance.bill";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (iso: string, d: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
const localToday = (tz: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

export interface BillLineInput extends DimValues {
  description: string;
  amount: string;
  accountId: string;
}

export interface BillInput {
  vendorId: string;
  vendorInvoiceNo: string;
  invoiceDate: string;
  dueDate?: string;
  spendRequestId?: string | null;
  documentReceiptId?: string | null;
  justification?: string | null;
  lines: BillLineInput[];
}

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("Bills are entered by people", 400);
  return actor.constituentId;
}

async function validateInput(db: Tx | typeof dbClient.db, entityId: string, input: BillInput) {
  if (!input.vendorInvoiceNo.trim()) throw new ApiError("The supplier's invoice number is required", 400);
  if (!DATE.test(input.invoiceDate) || (input.dueDate && !DATE.test(input.dueDate))) throw new ApiError("Dates must be YYYY-MM-DD", 400);
  if (input.lines.length === 0 || input.lines.length > 200) throw new ApiError("A bill needs 1–200 lines", 400);
  input.lines.forEach((l, i) => {
    if (!isMoney(l.amount) || toUnits(l.amount) <= 0n) throw new ApiError(`Line ${i + 1}: amount must be positive`, 422, "INVALID_BILL");
  });
  const [vendor] = await db.select().from(Vendors).where(eq(Vendors.id, input.vendorId));
  if (!vendor || vendor.entityId !== entityId) throw new ApiError("Supplier not found", 404);
  if (vendor.status === "BLOCKED") throw new ApiError("This supplier is blocked", 409, "VENDOR_BLOCKED");

  const ids = [...new Set(input.lines.map((l) => l.accountId))];
  const accounts = await db.select().from(Accounts).where(and(eq(Accounts.entityId, entityId), inArray(Accounts.id, ids)));
  const byId = new Map(accounts.map((a) => [a.id, a]));
  for (const [i, l] of input.lines.entries()) {
    const a = byId.get(l.accountId);
    if (a && a.type !== "EXPENSE" && a.type !== "ASSET") throw new ApiError(`Line ${i + 1}: ${a.code} ${a.name} isn't a spending account`, 422, "INVALID_BILL");
  }
  const v = validateJournalLines([...input.lines.map((l) => ({ ...l, debit: l.amount })), { accountId: "__balancing__", credit: "0" }], byId as never);
  const p = v.problems.find((x) => x.line !== null && x.line <= input.lines.length);
  if (p) throw new ApiError(`Line ${p.line}: ${p.message}`, 422, "INVALID_BILL");

  if (input.spendRequestId) {
    const [sr] = await db.select().from(SpendRequests).where(eq(SpendRequests.id, input.spendRequestId));
    if (!sr || sr.entityId !== entityId) throw new ApiError("Spend request not found", 404);
    if (sr.status !== "APPROVED") throw new ApiError(`Spend request ${sr.number ?? ""} isn't approved`, 409, "SPEND_REQUEST_NOT_APPROVED");
  }
  if (input.documentReceiptId) {
    const [r] = await db.select().from(Receipts).where(eq(Receipts.id, input.documentReceiptId));
    if (!r || r.entityId !== entityId) throw new ApiError("Invoice file not found", 404);
    if (r.purpose !== "RECEIPT") throw new ApiError("Upload the supplier's invoice itself, not an attachment", 422, "INVALID_BILL");
  }
  return vendor;
}

async function expectedWht(db: Tx | typeof dbClient.db, entityId: string, category: string, date: string, total: string) {
  if (category === "EXEMPT") return { taxCodeId: null, amount: "0.00", warning: null as string | null };
  const code = await whtCodeFor(db, entityId, category, date);
  if (!code) return { taxCodeId: null, amount: "0.00", warning: `No confirmed withholding-tax rate for ${category.toLowerCase()} yet; ask the Finance Director to confirm it.` };
  return { taxCodeId: code.id, amount: withholdingTax(total, normalise(code.ratePercent)), warning: null };
}

function lineRows(billId: string, lines: BillLineInput[]) {
  return lines.map((l, i) => ({
    billId,
    lineNo: i + 1,
    description: l.description.trim(),
    amount: normalise(l.amount),
    accountId: l.accountId,
    ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, l[d] ?? null])),
  }));
}

function mapUnique(err: unknown): unknown {
  const msg = (err as { cause?: { message?: string } })?.cause?.message ?? "";
  if (msg.includes("bills_vendor_invoice_unique")) return new ApiError("This supplier invoice number has already been entered", 409, "DUPLICATE_INVOICE");
  return err;
}

export async function createBill(entityId: string, input: BillInput, actor: Actor, request?: RequestContext): Promise<BillRow> {
  const by = requireUser(actor);
  const entity = await getEntityById(entityId);
  return dbClient.db
    .transaction(async (tx) => {
      input = { ...input, lines: await withDefaultFund(tx, entityId, input.lines) };
      const vendor = await validateInput(tx, entityId, input);
      const total = sum(input.lines.map((l) => l.amount));
      const wht = await expectedWht(tx, entityId, vendor.whtCategory, input.invoiceDate, total);
      const [bill] = await tx
        .insert(Bills)
        .values({
          entityId,
          vendorId: input.vendorId,
          vendorInvoiceNo: input.vendorInvoiceNo.trim(),
          invoiceDate: input.invoiceDate,
          dueDate: input.dueDate ?? addDays(input.invoiceDate, 30),
          currency: entity.baseCurrency,
          total,
          whtTaxCodeId: wht.taxCodeId,
          whtAmount: wht.amount,
          spendRequestId: input.spendRequestId ?? null,
          documentReceiptId: input.documentReceiptId ?? null,
          justification: input.justification?.trim() || null,
          createdBy: by,
        })
        .returning();
      await tx.insert(BillLines).values(lineRows(bill.id, input.lines));
      await recordAuditEvent(tx, { actor, module: "finance", action: "bill.drafted", resource: { type: "bill", id: bill.id }, after: input, request });
      return bill;
    })
    .catch((e) => {
      throw mapUnique(e);
    });
}

async function lockBill(tx: Tx, id: string) {
  const [b] = await tx.select().from(Bills).where(eq(Bills.id, id)).for("update");
  if (!b) throw new ApiError("Bill not found", 404);
  return b;
}

export async function updateBill(id: string, input: BillInput, actor: Actor, request?: RequestContext): Promise<BillRow> {
  const by = requireUser(actor);
  return dbClient.db
    .transaction(async (tx) => {
      const b = await lockBill(tx, id);
      if (b.status !== "DRAFT") throw new ApiError("Only drafts can be edited", 409, "NOT_DRAFT");
      if (b.createdBy !== by) throw new ApiError("Only the person who entered this bill can edit it", 403);
      input = { ...input, lines: await withDefaultFund(tx, b.entityId, input.lines) };
      const vendor = await validateInput(tx, b.entityId, input);
      const total = sum(input.lines.map((l) => l.amount));
      const wht = await expectedWht(tx, b.entityId, vendor.whtCategory, input.invoiceDate, total);
      await tx.delete(BillLines).where(eq(BillLines.billId, id));
      await tx.insert(BillLines).values(lineRows(id, input.lines));
      const [row] = await tx
        .update(Bills)
        .set({
          vendorId: input.vendorId,
          vendorInvoiceNo: input.vendorInvoiceNo.trim(),
          invoiceDate: input.invoiceDate,
          dueDate: input.dueDate ?? addDays(input.invoiceDate, 30),
          total,
          whtTaxCodeId: wht.taxCodeId,
          whtAmount: wht.amount,
          spendRequestId: input.spendRequestId ?? null,
          documentReceiptId: input.documentReceiptId ?? null,
          justification: input.justification?.trim() || null,
          updatedAt: new Date(),
        })
        .where(eq(Bills.id, id))
        .returning();
      await recordAuditEvent(tx, { actor, module: "finance", action: "bill.updated", resource: { type: "bill", id }, after: input, request });
      return row;
    })
    .catch((e) => {
      throw mapUnique(e);
    });
}

/** Look-alike invoices: same supplier and total within 7 days of each other. */
async function lookAlikes(db: Tx | typeof dbClient.db, b: BillRow) {
  return db
    .select({ id: Bills.id, number: Bills.number, vendorInvoiceNo: Bills.vendorInvoiceNo })
    .from(Bills)
    .where(
      and(
        eq(Bills.vendorId, b.vendorId),
        ne(Bills.id, b.id),
        notInArray(Bills.status, ["CANCELLED", "REJECTED"]),
        sql`${Bills.total} = ${normalise(b.total)}::numeric`,
        gte(Bills.invoiceDate, addDays(b.invoiceDate, -7)),
        lte(Bills.invoiceDate, addDays(b.invoiceDate, 7)),
      ),
    );
}

function contentHash(b: BillRow, lines: BillLineRow[]): string {
  const canonical = lines
    .slice()
    .sort((x, y) => x.lineNo - y.lineNo)
    .map((l) => [l.description, normalise(l.amount), l.accountId, ...BUDGET_DIMS.map((d) => l[d] ?? null)]);
  return createHash("sha256").update(JSON.stringify([b.vendorId, b.vendorInvoiceNo, b.invoiceDate, b.dueDate, b.spendRequestId, b.justification, canonical])).digest("hex");
}

function enforceBudget(av: AvailabilityResult | null) {
  if (!av) return;
  if (av.fundExceeded) {
    const f = av.funds.find((x) => !x.ok)!;
    throw new ApiError(`Fund ${f.code} only has ${f.available} available.`, 422, "FUND_EXCEEDED");
  }
  if (av.overBudget && av.controlLevel === "HARD") {
    const g = av.groups.find((x) => !x.ok)!;
    throw new ApiError(
      g.budgeted ? `This bill would exceed the budget: ${g.available} left on the line.` : "Part of this bill has no budget line and isn't covered by an approved spend request.",
      422,
      "BUDGET_EXCEEDED",
    );
  }
}

async function coverAndCheck(db: Tx | typeof dbClient.db, b: BillRow, lines: BillLineRow[], date: string) {
  const cov = allocate(await openCommitmentsFor(db, { spendRequestId: b.spendRequestId }), lines.map((l) => ({ ...l, amount: normalise(l.amount) })));
  const av = cov.uncovered.length
    ? await checkAvailability(db, b.entityId, date, cov.uncovered.map((u) => ({ accountId: u.accountId, amount: u.amount, ...u.dims })))
    : null;
  return { cov, av };
}

export async function submitBill(id: string, actor: Actor, request?: RequestContext) {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const b = await lockBill(tx, id);
    if (b.status !== "DRAFT") throw new ApiError("Only drafts can be submitted", 409, "NOT_DRAFT");
    if (b.createdBy !== by) throw new ApiError("Only the person who entered this bill can submit it", 403);
    const [vendor] = await tx.select().from(Vendors).where(eq(Vendors.id, b.vendorId));
    if (vendor.status !== "ACTIVE") throw new ApiError("Verify the supplier before submitting their bills", 409, "VENDOR_NOT_VERIFIED");
    const lines = await tx.select().from(BillLines).where(eq(BillLines.billId, id)).orderBy(asc(BillLines.lineNo));

    const flags: { code: string; message: string }[] = [];
    const alike = await lookAlikes(tx, b);
    if (alike.length) flags.push({ code: "POSSIBLE_DUPLICATE", message: `Looks like ${alike.map((a) => a.number ?? a.vendorInvoiceNo).join(", ")} (same supplier and amount within a week).` });
    const wht = await expectedWht(tx, b.entityId, vendor.whtCategory, b.invoiceDate, normalise(b.total));
    if (wht.warning) flags.push({ code: "WHT_RATE_UNCONFIRMED", message: wht.warning });
    if (!b.documentReceiptId) flags.push({ code: "NO_INVOICE_FILE", message: "No copy of the supplier's invoice is attached." });
    const needsJustification = flags.some((f) => f.code === "POSSIBLE_DUPLICATE" || f.code === "NO_INVOICE_FILE");
    if (needsJustification && !b.justification) {
      const err = new ApiError(`${flags[0].message} Add a justification to continue.`, 422, "POLICY_VIOLATIONS");
      (err as ApiError & { details?: unknown }).details = flags;
      throw err;
    }

    const entity = await getEntityById(b.entityId, tx);
    const today = localToday(entity.timezone);
    const fy = await fiscalYearFor(tx, b.entityId, today);
    await lockBudget(tx, b.entityId, fy.id);
    const { av } = await coverAndCheck(tx, b, lines, today);
    enforceBudget(av);
    const overBudget = av?.overBudget ?? false;

    const number = b.number ?? (await nextDocumentNumber(tx, { docType: "BL", scope: entity.code, period: String(fy.year) })).number;
    const { instance } = await submitForApproval(
      {
        docType: FinanceWorkflows.BILL,
        resource: { id },
        facts: {
          amount: { value: normalise(b.total), currency: b.currency },
          scope: approvalScope(b.entityId, lines),
          createdBy: b.createdBy,
          overBudget,
          needsFinanceReview: overBudget || flags.length > 0,
          linkedToSpendRequest: !!b.spendRequestId,
          contentHash: contentHash(b, lines),
        },
        actor,
        request,
      },
      tx,
    );
    const [pending] = await tx
      .update(Bills)
      .set({ status: "PENDING_APPROVAL", number, overBudget, flags, whtTaxCodeId: wht.taxCodeId, whtAmount: wht.amount, workflowInstanceId: instance.id, updatedAt: new Date() })
      .where(eq(Bills.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "bill.submitted", resource: { type: "bill", id }, metadata: { number, total: normalise(b.total), wht: wht.amount, flags: flags.map((f) => f.code) }, request });
    if (instance.status === "APPROVED") return { bill: await approveBill(tx, pending, lines, actor, request), flags };
    return { bill: pending, flags };
  });
}

async function approveBill(tx: Tx, b: BillRow, lines: BillLineRow[], actor: Actor, request?: RequestContext): Promise<BillRow> {
  const entity = await getEntityById(b.entityId, tx);
  const today = localToday(entity.timezone);
  const { cov, av } = await coverAndCheck(tx, b, lines, today);
  enforceBudget(av);
  await consume(tx, cov.draws);
  const ap = await accountIdByCode(tx, b.entityId, POSTING_ACCOUNTS.ACCOUNTS_PAYABLE);
  const [vendor] = await tx.select().from(Vendors).where(eq(Vendors.id, b.vendorId));
  const { entry } = await postSystemJournal(
    tx,
    {
      entityId: b.entityId,
      postingDate: today,
      memo: `Bill ${b.number}: ${vendor.legalName} invoice ${b.vendorInvoiceNo}`,
      source: { type: BILL_SOURCE, id: b.id },
      lines: [
        ...lines.map((l) => ({ accountId: l.accountId, debit: normalise(l.amount), description: l.description.slice(0, 500), ...Object.fromEntries(BUDGET_DIMS.map((d) => [d, l[d]])) })),
        { accountId: ap, credit: normalise(b.total), description: `${vendor.legalName} ${b.vendorInvoiceNo}`.slice(0, 500), dims: { vendor: b.vendorId } },
      ],
    },
    actor,
  );
  const [approved] = await tx.update(Bills).set({ status: "APPROVED", journalEntryId: entry.id, approvedAt: new Date(), updatedAt: new Date() }).where(eq(Bills.id, b.id)).returning();
  await recordAuditEvent(tx, { actor, module: "finance", action: "bill.approved", resource: { type: "bill", id: b.id }, metadata: { number: b.number, journal: entry.number }, request });
  await publishEvent(tx, { type: "finance.bill.approved", aggregate: { type: "bill", id: b.id }, payload: { id: b.id, number: b.number, vendorId: b.vendorId, total: normalise(b.total), dueDate: b.dueDate }, actor });
  return approved;
}

export async function decideBill(
  id: string,
  decision: ApprovalDecision,
  comment: string | undefined,
  actor: Actor,
  auth: SessionAuthState,
  request?: RequestContext,
): Promise<{ bill: BillRow; outcome: string }> {
  return dbClient.db.transaction(async (tx) => {
    const b = await lockBill(tx, id);
    if (b.status !== "PENDING_APPROVAL" || !b.workflowInstanceId) throw new ApiError("This bill isn't waiting for approval", 409, "NOT_PENDING");
    const lines = await tx.select().from(BillLines).where(eq(BillLines.billId, id)).orderBy(asc(BillLines.lineNo));
    const entity = await getEntityById(b.entityId, tx);
    const fy = await fiscalYearFor(tx, b.entityId, localToday(entity.timezone));
    await lockBudget(tx, b.entityId, fy.id);
    const submitted = (await tx.execute<{ facts: Record<string, unknown> }>(sql`SELECT facts FROM core.workflow_instances WHERE id = ${b.workflowInstanceId}`))[0].facts;
    const outcome = await decide(
      { instanceId: b.workflowInstanceId, decision, comment, currentFacts: { ...submitted, amount: { value: normalise(b.total), currency: b.currency }, contentHash: contentHash(b, lines) }, actor, auth, request },
      tx,
    );
    if (outcome.status === "APPROVED") return { bill: await approveBill(tx, b, lines, actor, request), outcome: outcome.status };
    let row = b;
    if (outcome.status === "REJECTED") [row] = await tx.update(Bills).set({ status: "REJECTED", updatedAt: new Date() }).where(eq(Bills.id, id)).returning();
    else if (outcome.status === "RETURNED" || outcome.status === "INVALIDATED") {
      [row] = await tx.update(Bills).set({ status: "DRAFT", workflowInstanceId: null, updatedAt: new Date() }).where(eq(Bills.id, id)).returning();
    }
    return { bill: row, outcome: outcome.status };
  });
}

export async function cancelBill(id: string, reason: string, actor: Actor, request?: RequestContext): Promise<BillRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const b = await lockBill(tx, id);
    if (b.status !== "DRAFT") throw new ApiError("Only drafts can be cancelled", 409, "NOT_DRAFT");
    if (b.createdBy !== by) throw new ApiError("Only the person who entered this bill can cancel it", 403);
    const [row] = await tx.update(Bills).set({ status: "CANCELLED", updatedAt: new Date() }).where(eq(Bills.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "bill.cancelled", resource: { type: "bill", id }, reason, request });
    return row;
  });
}

// ─── Reading ────────────────────────────────────────────────────────────────

export function outstanding(b: Pick<BillRow, "total" | "amountPaid">): string {
  return fromUnits(toUnits(normalise(b.total)) - toUnits(normalise(b.amountPaid)));
}

export async function getBill(id: string) {
  const [b] = await dbClient.db.select({ bill: Bills, vendorName: Vendors.legalName }).from(Bills).innerJoin(Vendors, eq(Bills.vendorId, Vendors.id)).where(eq(Bills.id, id));
  if (!b) return null;
  const lines = await dbClient.db
    .select({ line: BillLines, code: Accounts.code, name: Accounts.name })
    .from(BillLines)
    .innerJoin(Accounts, eq(BillLines.accountId, Accounts.id))
    .where(eq(BillLines.billId, id))
    .orderBy(asc(BillLines.lineNo));
  const [[file], notes] = await Promise.all([
    b.bill.documentReceiptId ? dbClient.db.select({ id: Receipts.id, fileName: Receipts.fileName }).from(Receipts).where(eq(Receipts.id, b.bill.documentReceiptId)) : Promise.resolve([]),
    documentNotes(FinanceWorkflows.BILL, id, b.bill.status),
  ]);
  const total = normalise(b.bill.total);
  const wht = normalise(b.bill.whtAmount);
  return {
    ...b.bill,
    vendorName: b.vendorName,
    total,
    whtAmount: wht,
    netPayable: fromUnits(toUnits(total) - toUnits(wht)),
    amountPaid: normalise(b.bill.amountPaid),
    outstanding: outstanding(b.bill),
    invoiceFile: file ? { id: file.id, fileName: file.fileName ?? "invoice" } : null,
    ...notes,
    lines: lines.map((l) => ({ ...l.line, amount: normalise(l.line.amount), accountCode: l.code, accountName: l.name })),
  };
}

export async function listBills(filters: { entityId: string; vendorId?: string; status?: string; limit?: number }) {
  const c: SQL[] = [eq(Bills.entityId, filters.entityId)];
  if (filters.vendorId) c.push(eq(Bills.vendorId, filters.vendorId));
  if (filters.status) c.push(eq(Bills.status, filters.status));
  return dbClient.db
    .select({ bill: Bills, vendorName: Vendors.legalName })
    .from(Bills)
    .innerJoin(Vendors, eq(Bills.vendorId, Vendors.id))
    .where(and(...c))
    .orderBy(desc(Bills.createdAt))
    .limit(Math.min(filters.limit ?? 100, 500));
}

/** What YPF owes each supplier, by how overdue it is. */
export async function apAging(entityId: string, asOf: string) {
  const rows = await dbClient.db
    .select({ bill: Bills, vendorName: Vendors.legalName })
    .from(Bills)
    .innerJoin(Vendors, eq(Bills.vendorId, Vendors.id))
    .where(and(eq(Bills.entityId, entityId), inArray(Bills.status, ["APPROVED", "PARTIALLY_PAID"])));
  type Bucket = "current" | "1_30" | "31_60" | "61_90" | "over_90";
  const byVendor = new Map<string, { vendorId: string; vendorName: string; total: bigint } & Record<Bucket, bigint>>();
  for (const { bill, vendorName } of rows) {
    const owed = toUnits(outstanding(bill));
    if (owed <= 0n) continue;
    const days = Math.round((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${bill.dueDate}T00:00:00Z`)) / 86_400_000);
    const bucket: Bucket = days <= 0 ? "current" : days <= 30 ? "1_30" : days <= 60 ? "31_60" : days <= 90 ? "61_90" : "over_90";
    const v = byVendor.get(bill.vendorId) ?? { vendorId: bill.vendorId, vendorName, total: 0n, current: 0n, "1_30": 0n, "31_60": 0n, "61_90": 0n, over_90: 0n };
    v[bucket] += owed;
    v.total += owed;
    byVendor.set(bill.vendorId, v);
  }
  const vendors = [...byVendor.values()].map((v) => ({
    vendorId: v.vendorId,
    vendorName: v.vendorName,
    total: fromUnits(v.total),
    current: fromUnits(v.current),
    "1_30": fromUnits(v["1_30"]),
    "31_60": fromUnits(v["31_60"]),
    "61_90": fromUnits(v["61_90"]),
    over_90: fromUnits(v.over_90),
  }));
  return { asOf, vendors, total: fromUnits([...byVendor.values()].reduce((a, v) => a + v.total, 0n)) };
}
