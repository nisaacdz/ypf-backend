/**
 * Suppliers and their payment details.
 *
 * Supplier records: entered by an accountant, verified by someone else
 * before bills can be approved (PENDING_VERIFICATION → ACTIVE). TINs are
 * encrypted, with a keyed hash so the same TIN can't be registered twice.
 *
 * Payment details (bank or MoMo), the controls against payment diversion:
 *  1. Every new or changed account is a request: encrypted, shown as last-4.
 *  2. The account name is checked with the payment provider and compared
 *     with the supplier's name; a mismatch must be explicitly confirmed.
 *  3. Risk flags: the same account used by another supplier, or details
 *     changed recently.
 *  4. The supplier's existing contact is alerted (event for notifications).
 *  5. A second person approves (DB check: approver ≠ requester), recording
 *     how they verified it, e.g. a call-back to the number already on file.
 *  6. Cooling-off: no payment can use the new details for 48 hours
 *     (configurable).
 *  7. Revealing a full number needs a dedicated permission + step-up, and is audited.
 */
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { getFieldEncryptor, publishEvent, recordAuditEvent, type Actor, type DbOrTx, type RequestContext, type Tx } from "@/modules/core/public";
import { VendorPaymentMethods, Vendors } from "../db/schema";
import { last4, NAME_MATCH_THRESHOLD, nameMatchScore, normaliseAccountNumber } from "../domain/payables";
import { getAccountNameResolver } from "../providers/accountNames";
import { getSetting } from "./setup";

export type VendorRow = typeof Vendors.$inferSelect;
export type PaymentMethodRow = typeof VendorPaymentMethods.$inferSelect;

const NUMBER_CONTEXT = "fin.vendor_payment_methods.number";
/** Shared with HR employee payment details, so overlaps across both are found. */
export const PAYEE_ACCOUNT_BIDX = "payee.account_no";
const TIN_CONTEXT = "fin.vendors.tin";
export const VENDOR_POLICY_SETTING = "vendor_policy";
export const DEFAULT_VENDOR_POLICY = { coolingOffHours: 48 };

function requireUser(actor: Actor): string {
  if (actor.type !== "USER") throw new ApiError("This action needs a person", 400);
  return actor.constituentId;
}

/** Vendor as shown to people: no encrypted fields. */
export function publicVendor(v: VendorRow) {
  const { tinEnc: _t, tinBidx: _b, ...rest } = v;
  void _t;
  void _b;
  return { ...rest, hasTin: !!v.tinEnc };
}

export function publicMethod(m: PaymentMethodRow, now = new Date()) {
  const { numberEnc: _e, numberBidx: _b, ...rest } = m;
  void _e;
  void _b;
  return {
    ...rest,
    numberMasked: `••••${m.numberLast4}`,
    usableForPayment: m.status === "ACTIVE" && !!m.activeFrom && m.activeFrom.getTime() <= now.getTime(),
  };
}

export interface VendorInput {
  legalName: string;
  tradingName?: string | null;
  kind: "COMPANY" | "INDIVIDUAL" | "NGO" | "GOVERNMENT";
  tin?: string | null;
  registrationNo?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  whtCategory: "GOODS" | "SERVICES" | "WORKS" | "RENT" | "EXEMPT";
  notes?: string | null;
}

export async function createVendor(entityId: string, input: VendorInput, actor: Actor, request?: RequestContext): Promise<VendorRow> {
  const by = requireUser(actor);
  const enc = input.tin ? getFieldEncryptor() : null;
  const tinEnc = input.tin && enc ? await enc.encrypt(input.tin.trim(), TIN_CONTEXT) : null;
  const tinBidx = input.tin && enc ? enc.blindIndex(input.tin, TIN_CONTEXT) : null;
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(Vendors)
      .values({
        entityId,
        legalName: input.legalName.trim(),
        tradingName: input.tradingName?.trim() || null,
        kind: input.kind,
        tinEnc,
        tinBidx,
        registrationNo: input.registrationNo ?? null,
        email: input.email ?? null,
        phone: input.phone ?? null,
        address: input.address ?? null,
        whtCategory: input.whtCategory,
        notes: input.notes ?? null,
        createdBy: by,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ApiError("A supplier with this TIN already exists", 409, "DUPLICATE_TIN");
    await recordAuditEvent(tx, { actor, module: "finance", action: "vendor.created", resource: { type: "vendor", id: row.id }, after: publicVendor(row), request });
    return row;
  });
}

async function lockVendor(tx: Tx, id: string) {
  const [v] = await tx.select().from(Vendors).where(eq(Vendors.id, id)).for("update");
  if (!v) throw new ApiError("Supplier not found", 404);
  return v;
}

/** A second person confirms the supplier is real (documents, registration). */
export async function verifyVendor(id: string, note: string, actor: Actor, request?: RequestContext): Promise<VendorRow> {
  const by = requireUser(actor);
  if (!note.trim()) throw new ApiError("Say how you verified the supplier", 400);
  return dbClient.db.transaction(async (tx) => {
    const v = await lockVendor(tx, id);
    if (v.status !== "PENDING_VERIFICATION") throw new ApiError(`This supplier is ${v.status.toLowerCase().replace("_", " ")}`, 409);
    if (v.createdBy === by) throw new ApiError("A different person must verify the supplier", 403, "SOD_SELF_APPROVAL");
    const [row] = await tx.update(Vendors).set({ status: "ACTIVE", verifiedBy: by, verifiedAt: new Date(), updatedAt: new Date() }).where(eq(Vendors.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "vendor.verified", resource: { type: "vendor", id }, reason: note, request });
    return row;
  });
}

export async function blockVendor(id: string, reason: string, actor: Actor, request?: RequestContext): Promise<VendorRow> {
  requireUser(actor);
  if (!reason.trim()) throw new ApiError("A reason is required", 400);
  return dbClient.db.transaction(async (tx) => {
    await lockVendor(tx, id);
    const [row] = await tx.update(Vendors).set({ status: "BLOCKED", blockedReason: reason, updatedAt: new Date() }).where(eq(Vendors.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "vendor.blocked", resource: { type: "vendor", id }, reason, request });
    return row;
  });
}

/**
 * Changes a supplier's contact and tax details (not the TIN or bank details,
 * which have their own checks). A new legal name sends a verified supplier
 * back for verification, so a rename can't slip past the second person.
 */
export async function updateVendor(
  id: string,
  input: Partial<Pick<VendorInput, "legalName" | "tradingName" | "kind" | "email" | "phone" | "address" | "whtCategory" | "notes">>,
  actor: Actor,
  request?: RequestContext,
): Promise<VendorRow> {
  requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const v = await lockVendor(tx, id);
    const legalName = input.legalName?.trim();
    const renamed = !!legalName && legalName !== v.legalName;
    const patch = {
      ...(legalName ? { legalName } : {}),
      ...(input.tradingName !== undefined ? { tradingName: input.tradingName?.trim() || null } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.email !== undefined ? { email: input.email || null } : {}),
      ...(input.phone !== undefined ? { phone: input.phone?.trim() || null } : {}),
      ...(input.address !== undefined ? { address: input.address?.trim() || null } : {}),
      ...(input.whtCategory ? { whtCategory: input.whtCategory } : {}),
      ...(input.notes !== undefined ? { notes: input.notes?.trim() || null } : {}),
      ...(renamed && v.status === "ACTIVE" ? { status: "PENDING_VERIFICATION", verifiedBy: null, verifiedAt: null } : {}),
      updatedAt: new Date(),
    };
    const [row] = await tx.update(Vendors).set(patch).where(eq(Vendors.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "vendor.updated", resource: { type: "vendor", id }, before: publicVendor(v), after: publicVendor(row), request });
    return row;
  });
}

/** Lifts a block: back to active if the supplier was verified, otherwise to verification. */
export async function unblockVendor(id: string, reason: string, actor: Actor, request?: RequestContext): Promise<VendorRow> {
  requireUser(actor);
  if (!reason.trim()) throw new ApiError("A reason is required", 400);
  return dbClient.db.transaction(async (tx) => {
    const v = await lockVendor(tx, id);
    if (v.status !== "BLOCKED") throw new ApiError("This supplier isn't blocked", 409);
    const [row] = await tx
      .update(Vendors)
      .set({ status: v.verifiedBy ? "ACTIVE" : "PENDING_VERIFICATION", blockedReason: null, updatedAt: new Date() })
      .where(eq(Vendors.id, id))
      .returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "vendor.unblocked", resource: { type: "vendor", id }, reason, request });
    return row;
  });
}

// ─── Payment details ────────────────────────────────────────────────────────

export interface PaymentMethodInput {
  kind: "BANK" | "MOMO";
  provider: string;
  providerCode?: string | null;
  branch?: string | null;
  accountName: string;
  accountNumber: string;
  evidence?: string | null;
}

export async function proposePaymentMethod(vendorId: string, input: PaymentMethodInput, actor: Actor, request?: RequestContext): Promise<PaymentMethodRow> {
  const by = requireUser(actor);
  const number = normaliseAccountNumber(input.accountNumber);
  if (!/^\d{6,20}$/.test(number)) throw new ApiError("Account and MoMo numbers are 6–20 digits", 400);
  if (!input.accountName.trim()) throw new ApiError("The account name is required", 400);
  const enc = getFieldEncryptor();
  const numberEnc = await enc.encrypt(number, NUMBER_CONTEXT);
  const numberBidx = enc.blindIndex(number, PAYEE_ACCOUNT_BIDX);
  const resolved = input.providerCode ? await getAccountNameResolver().resolve({ accountNumber: number, providerCode: input.providerCode }) : null;

  return dbClient.db.transaction(async (tx) => {
    const v = await lockVendor(tx, vendorId);
    if (v.status === "BLOCKED") throw new ApiError("This supplier is blocked", 409);

    const flags: { code: string; message: string }[] = [];
    const score = resolved ? nameMatchScore(v.legalName, resolved) : null;
    if (!resolved) flags.push({ code: "NAME_NOT_VERIFIED", message: "The account name couldn't be checked with the payment provider." });
    else if (score! < NAME_MATCH_THRESHOLD) flags.push({ code: "NAME_MISMATCH", message: `The account belongs to "${resolved}", not "${v.legalName}".` });
    const shared = await tx
      .select({ vendorId: VendorPaymentMethods.vendorId })
      .from(VendorPaymentMethods)
      .where(and(eq(VendorPaymentMethods.numberBidx, numberBidx), ne(VendorPaymentMethods.vendorId, vendorId), inArray(VendorPaymentMethods.status, ["ACTIVE", "PENDING_APPROVAL"])));
    if (shared.length) flags.push({ code: "SHARED_ACCOUNT", message: "Another supplier already uses this account." });
    const [{ recent }] = await tx
      .select({ recent: sql<number>`count(*)::int` })
      .from(VendorPaymentMethods)
      .where(and(eq(VendorPaymentMethods.vendorId, vendorId), sql`${VendorPaymentMethods.createdAt} > now() - interval '90 days'`));
    if (recent > 0) flags.push({ code: "RECENT_CHANGE", message: "This supplier's payment details changed in the last 90 days." });

    const [row] = await tx
      .insert(VendorPaymentMethods)
      .values({
        vendorId,
        kind: input.kind,
        provider: input.provider.trim(),
        providerCode: input.providerCode ?? null,
        branch: input.branch ?? null,
        accountName: input.accountName.trim(),
        numberEnc,
        numberBidx,
        numberLast4: last4(number),
        requestedBy: by,
        evidence: input.evidence ?? null,
        resolvedName: resolved,
        nameMatchScore: score === null ? null : String(score),
        riskFlags: flags,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ApiError("A change to this supplier's payment details is already waiting for approval", 409, "CHANGE_PENDING");

    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: "vendor.payment_details_requested",
      resource: { type: "vendor_payment_method", id: row.id },
      metadata: { vendorId, kind: input.kind, provider: input.provider, last4: row.numberLast4, flags: flags.map((f) => f.code) },
      request,
    });
    // Alert the supplier through the contact details we already hold (not the ones in the request).
    await publishEvent(tx, {
      type: "finance.vendor.payment_details_change_requested",
      aggregate: { type: "vendor", id: vendorId },
      payload: { vendorId, vendorName: v.legalName, contactEmail: v.email, contactPhone: v.phone, last4: row.numberLast4, kind: input.kind },
      actor,
    });
    return row;
  });
}

export async function approvePaymentMethod(
  methodId: string,
  input: { verificationMethod: "CALLBACK" | "BANK_LETTER" | "IN_PERSON"; note: string; confirmNameMismatch?: boolean },
  actor: Actor,
  request?: RequestContext,
): Promise<PaymentMethodRow> {
  const by = requireUser(actor);
  if (!input.note.trim()) throw new ApiError("Record how you verified the details (who you called, on which number)", 400);
  return dbClient.db.transaction(async (tx) => {
    const [m] = await tx.select().from(VendorPaymentMethods).where(eq(VendorPaymentMethods.id, methodId)).for("update");
    if (!m) throw new ApiError("Payment details not found", 404);
    if (m.status !== "PENDING_APPROVAL") throw new ApiError("These payment details aren't waiting for approval", 409);
    if (m.requestedBy === by) throw new ApiError("A different person must approve payment details", 403, "SOD_SELF_APPROVAL");
    const flags = (m.riskFlags as { code: string }[] | null) ?? [];
    if (flags.some((f) => f.code === "NAME_MISMATCH") && !input.confirmNameMismatch) {
      throw new ApiError("The account name doesn't match the supplier. Confirm you've checked this before approving.", 409, "NAME_MISMATCH");
    }
    const policy = { ...DEFAULT_VENDOR_POLICY, ...((await getSetting<object>((await tx.select().from(Vendors).where(eq(Vendors.id, m.vendorId)))[0].entityId, VENDOR_POLICY_SETTING, tx)) ?? {}) };
    const activeFrom = new Date(Date.now() + policy.coolingOffHours * 3_600_000);

    await tx
      .update(VendorPaymentMethods)
      .set({ status: "RETIRED", retiredAt: new Date() })
      .where(and(eq(VendorPaymentMethods.vendorId, m.vendorId), eq(VendorPaymentMethods.status, "ACTIVE")));
    const [row] = await tx
      .update(VendorPaymentMethods)
      .set({ status: "ACTIVE", approvedBy: by, approvedAt: new Date(), verificationMethod: input.verificationMethod, verificationNote: input.note.trim(), activeFrom })
      .where(eq(VendorPaymentMethods.id, methodId))
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: "vendor.payment_details_approved",
      resource: { type: "vendor_payment_method", id: methodId },
      metadata: { vendorId: m.vendorId, last4: m.numberLast4, verificationMethod: input.verificationMethod, activeFrom, nameMismatchConfirmed: !!input.confirmNameMismatch },
      reason: input.note,
      request,
    });
    return row;
  });
}

export async function rejectPaymentMethod(methodId: string, reason: string, actor: Actor, request?: RequestContext): Promise<PaymentMethodRow> {
  const by = requireUser(actor);
  return dbClient.db.transaction(async (tx) => {
    const [m] = await tx.select().from(VendorPaymentMethods).where(eq(VendorPaymentMethods.id, methodId)).for("update");
    if (!m || m.status !== "PENDING_APPROVAL") throw new ApiError("Payment details not waiting for approval", 409);
    if (m.requestedBy === by) throw new ApiError("Withdraw your own request by asking someone else to reject it", 403, "SOD_SELF_APPROVAL");
    const [row] = await tx.update(VendorPaymentMethods).set({ status: "REJECTED", approvedBy: by, verificationNote: reason }).where(eq(VendorPaymentMethods.id, methodId)).returning();
    await recordAuditEvent(tx, { actor, module: "finance", action: "vendor.payment_details_rejected", resource: { type: "vendor_payment_method", id: methodId }, reason, request });
    return row;
  });
}

/** Full number for someone allowed to see it (route requires permission + step-up). */
export async function revealPaymentNumber(methodId: string, reason: string, actor: Actor, request?: RequestContext): Promise<string> {
  requireUser(actor);
  if (!reason.trim()) throw new ApiError("Say why you need the full number", 400);
  const [m] = await dbClient.db.select().from(VendorPaymentMethods).where(eq(VendorPaymentMethods.id, methodId));
  if (!m) throw new ApiError("Payment details not found", 404);
  const number = await getFieldEncryptor().decrypt(m.numberEnc, NUMBER_CONTEXT);
  await recordAuditEvent(dbClient.db, { actor, module: "finance", action: "vendor.payment_number_revealed", resource: { type: "vendor_payment_method", id: methodId }, reason, request });
  return number;
}

/**
 * The payment details a payment to this supplier would use right now, or
 * why it must be held. Payments (slice 4b) call this at release time.
 */
export async function payoutTarget(vendorId: string, now = new Date(), db: DbOrTx = dbClient.db): Promise<{ ok: true; method: PaymentMethodRow } | { ok: false; reason: string }> {
  const [v] = await db.select().from(Vendors).where(eq(Vendors.id, vendorId));
  if (!v || v.status !== "ACTIVE") return { ok: false, reason: "VENDOR_NOT_ACTIVE" };
  const [m] = await db.select().from(VendorPaymentMethods).where(and(eq(VendorPaymentMethods.vendorId, vendorId), eq(VendorPaymentMethods.status, "ACTIVE")));
  if (!m) return { ok: false, reason: "NO_PAYMENT_DETAILS" };
  if (!m.activeFrom || m.activeFrom.getTime() > now.getTime()) return { ok: false, reason: "COOLING_OFF" };
  return { ok: true, method: m };
}

/** Full account number for the payout rail only (never returned over HTTP). */
export async function accountNumberForPayout(m: PaymentMethodRow): Promise<string> {
  return getFieldEncryptor().decrypt(m.numberEnc, NUMBER_CONTEXT);
}

export async function getVendor(id: string) {
  const [v] = await dbClient.db.select().from(Vendors).where(eq(Vendors.id, id));
  if (!v) return null;
  const methods = await dbClient.db.select().from(VendorPaymentMethods).where(eq(VendorPaymentMethods.vendorId, id)).orderBy(desc(VendorPaymentMethods.createdAt));
  return { ...publicVendor(v), paymentMethods: methods.map((m) => publicMethod(m)) };
}

export async function listVendors(entityId: string, status?: string) {
  const rows = await dbClient.db
    .select()
    .from(Vendors)
    .where(and(eq(Vendors.entityId, entityId), status ? eq(Vendors.status, status) : undefined))
    .orderBy(Vendors.legalName)
    .limit(1000);
  const methods = rows.length
    ? await dbClient.db.select().from(VendorPaymentMethods).where(inArray(VendorPaymentMethods.vendorId, rows.map((r) => r.id))).orderBy(desc(VendorPaymentMethods.createdAt))
    : [];
  const now = new Date();
  return rows.map((v) => ({ ...publicVendor(v), paymentMethods: methods.filter((m) => m.vendorId === v.id).map((m) => publicMethod(m, now)) }));
}

export async function pendingPaymentDetailChanges(entityId: string) {
  const rows = await dbClient.db
    .select({ m: VendorPaymentMethods, vendorName: Vendors.legalName })
    .from(VendorPaymentMethods)
    .innerJoin(Vendors, eq(VendorPaymentMethods.vendorId, Vendors.id))
    .where(and(eq(Vendors.entityId, entityId), eq(VendorPaymentMethods.status, "PENDING_APPROVAL")))
    .orderBy(VendorPaymentMethods.createdAt);
  return rows.map((r) => ({ ...publicMethod(r.m), vendorName: r.vendorName }));
}
