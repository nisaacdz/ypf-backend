/**
 * Paying suppliers against a real database: vouchers with WHT and partial
 * payments, approval, batches, release controls (step-up, segregation of
 * duties, dual release, emergency stop, fingerprint), Paystack transfers
 * confirmed only via verify (webhooks and polling), manual transfers,
 * failures, reversals, pre-release holds and the HTTP API.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHmac, randomUUID } from "crypto";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import variables from "@/configs/env";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { systemActor, type Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markApprovalPinEntered, markMfaVerified } from "@/modules/core/identity/sessions";
import { activatePolicy, createPolicyDraft } from "@/modules/core/workflow/policies";
import { DEFAULT_BILL_POLICY, DEFAULT_PAYMENT_VOUCHER_POLICY, FinanceRoles, FinanceWorkflows } from "@/modules/finance/public";
import { Accounts, BudgetLines, Budgets, FiscalYears, Funds, Payments, TaxCodes, VendorPaymentMethods } from "@/modules/finance/db/schema";
import { setAccountNameResolver, paystackAccountNames } from "@/modules/finance/providers/accountNames";
import { PayoutProviderError, paystackTransfers, setPayoutRail, type PayoutRail, type TransferStatus } from "@/modules/finance/providers/payouts";
import { approvePaymentMethod, createVendor, proposePaymentMethod, verifyVendor } from "@/modules/finance/services/vendors";
import { confirmTaxCode } from "@/modules/finance/services/taxes";
import { apAging, createBill, decideBill, getBill, submitBill } from "@/modules/finance/services/bills";
import {
  cancelBatch,
  cancelVoucher,
  confirmManualPayment,
  createBatch,
  createVoucher,
  decideVoucher,
  getBatch,
  getVoucher,
  pollPayments,
  releaseBatch,
  setPayoutsFrozen,
  submitVoucher,
  PAYMENT_POLICY_SETTING,
} from "@/modules/finance/services/payments";
import { getJournal } from "@/modules/finance/services/journals";
import { setSetting, setupLedger, type EntityRow } from "@/modules/finance/services/setup";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });
const stale = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date(Date.now() - 3_600_000) });

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Pay", lastName: label, email: `pv-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return { id: c.id, email: c.email ?? "", actor: { type: "USER", constituentId: c.id } as Actor };
}

async function ensurePolicy(docType: string, rules: unknown, a: Actor, b: Actor) {
  const [{ n }] = await dbClient.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM core.approval_policies WHERE doc_type = ${docType} AND status = 'ACTIVE'`);
  if (n > 0) return;
  const d = await createPolicyDraft({ docType, rules }, a);
  await activatePolicy(d.id, b);
}

const pgError = (q: ReturnType<typeof sql>) => dbClient.db.execute(q).then(() => "ok", (e) => (e.cause?.message as string) ?? String(e));

/** Paystack stand-in: verify answers come from `verifyAs`, never from the webhook body. */
const fake = {
  recipients: 0,
  initiated: [] as Parameters<PayoutRail["initiate"]>[0][],
  initiateAs: "pending" as TransferStatus | "throw",
  verifyAs: new Map<string, TransferStatus | null>(),
};
const fakeRail: PayoutRail = {
  async createRecipient() {
    fake.recipients++;
    return "RCP_fake";
  },
  async initiate(i) {
    fake.initiated.push(i);
    if (fake.initiateAs === "throw") throw new PayoutProviderError("Paystack unreachable: timeout", null);
    return { status: fake.initiateAs, transferCode: `TRF_${i.reference.slice(-6)}` };
  },
  async verify(reference) {
    const s = fake.verifyAs.get(reference);
    return s ? { status: s, transferCode: `TRF_${reference.slice(-6)}`, reason: s === "failed" ? "Account could not be credited" : null } : null;
  },
};

function signed(body: object) {
  const raw = JSON.stringify(body);
  return { raw, sig: createHmac("sha512", variables.services.paystack.secretKey).update(raw).digest("hex") };
}

describe("supplier payments", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let gen: string;
  let accountant: Awaited<ReturnType<typeof person>>;
  let treasurerA: Awaited<ReturnType<typeof person>>;
  let treasurerB: Awaited<ReturnType<typeof person>>;
  let holder: Awaited<ReturnType<typeof person>>;
  let fd: Awaited<ReturnType<typeof person>>;
  let vendorId: string;
  let methodId: string;
  let invoiceNo = 0;

  const code = `Q${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "W")}`;
  const momo = `054${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;

  async function approvedBill(amount: string) {
    const b = await createBill(
      entity.id,
      { vendorId, vendorInvoiceNo: `PAY-${++invoiceNo}`, invoiceDate: "2026-11-02", justification: "Invoice filed", lines: [{ description: "Event logistics", amount, accountId: acct["6300"], fundId: gen }] },
      accountant.actor,
    );
    await submitBill(b.id, accountant.actor);
    await decideBill(b.id, "APPROVE", undefined, holder.actor, fresh());
    expect((await decideBill(b.id, "APPROVE", undefined, fd.actor, fresh())).outcome).toBe("APPROVED");
    return b.id;
  }

  async function approvedVoucher(items: { billId: string; amount?: string }[]) {
    const v = await createVoucher(entity.id, { vendorId, purpose: "Supplier payment", items }, accountant.actor);
    await submitVoucher(v.id, accountant.actor);
    expect((await decideVoucher(v.id, "APPROVE", undefined, fd.actor, fresh())).outcome).toBe("APPROVED");
    return v.id;
  }

  const paymentsOf = async (batchId: string) => dbClient.db.select().from(Payments).where(eq(Payments.batchId, batchId));
  const journalLines = async (id: string) => (await getJournal(id))!.lines.map((l) => [l.accountCode, l.debit, l.credit]);

  beforeAll(async () => {
    setPayoutRail(fakeRail);
    setAccountNameResolver({ resolve: async () => "ADWOA EVENTS" });
    entity = (await setupLedger({ years: [2026], actor: systemActor("t"), entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    gen = (await dbClient.db.select().from(Funds).where(and(eq(Funds.entityId, entity.id), eq(Funds.code, "GEN"))))[0].id;
    const [fy] = await dbClient.db.select().from(FiscalYears).where(eq(FiscalYears.entityId, entity.id));
    const [b] = await dbClient.db.insert(Budgets).values({ entityId: entity.id, fiscalYearId: fy.id, name: "2026", version: 1, controlLevel: "HARD" }).returning();
    await dbClient.db.insert(BudgetLines).values([{ budgetId: b.id, accountId: acct["6300"], amount: "50000.00", fundId: gen }]);
    await dbClient.db.update(Budgets).set({ status: "APPROVED" }).where(eq(Budgets.id, b.id));

    const [adminA, adminB] = await Promise.all([person("adminA"), person("adminB")]);
    [accountant, treasurerA, treasurerB, holder, fd] = await Promise.all(["accountant", "treasurerA", "treasurerB", "holder", "fd"].map(person));
    await dbClient.db.insert(RoleAssignments).values([
      { constituentId: accountant.id, role: FinanceRoles.ACCOUNTANT, scopeType: "entity", scopeId: entity.id },
      { constituentId: treasurerA.id, role: FinanceRoles.TREASURER, scopeType: "entity", scopeId: entity.id },
      { constituentId: treasurerB.id, role: FinanceRoles.TREASURER, scopeType: "entity", scopeId: entity.id },
      { constituentId: holder.id, role: FinanceRoles.BUDGET_HOLDER, scopeType: "entity", scopeId: entity.id, attributes: { approvalLimit: "50000", currency: "GHS" } },
      { constituentId: fd.id, role: FinanceRoles.DIRECTOR, scopeType: "global" },
    ]);
    await ensurePolicy(FinanceWorkflows.BILL, DEFAULT_BILL_POLICY, adminA.actor, adminB.actor);
    await ensurePolicy(FinanceWorkflows.PAYMENT_VOUCHER, DEFAULT_PAYMENT_VOUCHER_POLICY, adminA.actor, adminB.actor);

    const [wht] = await dbClient.db.select().from(TaxCodes).where(and(eq(TaxCodes.entityId, entity.id), eq(TaxCodes.code, "WHT_SERVICES")));
    await confirmTaxCode(wht.id, "Checked GRA WHT rates schedule", fd.actor);
    const v = await createVendor(entity.id, { legalName: "Adwoa Events", kind: "COMPANY", whtCategory: "SERVICES" }, accountant.actor);
    await verifyVendor(v.id, "Checked registration certificate", treasurerA.actor);
    vendorId = v.id;
    const m = await proposePaymentMethod(vendorId, { kind: "MOMO", provider: "MTN", providerCode: "MTN", accountName: "Adwoa Events", accountNumber: momo }, accountant.actor);
    await approvePaymentMethod(m.id, { verificationMethod: "CALLBACK", note: "Called the office number on file" }, treasurerA.actor);
    methodId = m.id;
  });

  afterAll(() => {
    setPayoutRail(paystackTransfers);
    setAccountNameResolver(paystackAccountNames);
  });

  let billId: string;
  let voucherA: string;
  let voucherB: string;

  it("vouchers: partial payments, WHT deducted per payment, never more than is owed", async () => {
    billId = await approvedBill("1000.00"); // WHT 7.5% = 75.00
    const a = await createVoucher(entity.id, { vendorId, purpose: "Deposit for the gala", items: [{ billId, amount: "400.00" }] }, accountant.actor);
    expect(a).toMatchObject({ gross: "400.0000", wht: "30.0000", net: "370.0000", status: "DRAFT" });
    const b = await createVoucher(entity.id, { vendorId, purpose: "Balance for the gala", items: [{ billId }] }, accountant.actor);
    expect(b).toMatchObject({ gross: "600.0000", wht: "45.0000", net: "555.0000" }); // last payment takes the WHT left
    await expect(createVoucher(entity.id, { vendorId, purpose: "Again", items: [{ billId }] }, accountant.actor)).rejects.toMatchObject({ code: "NOTHING_TO_PAY" });

    await submitVoucher(a.id, accountant.actor);
    expect(await pgError(sql`UPDATE fin.payment_voucher_items SET gross = 1 WHERE voucher_id = ${a.id}`)).toMatch(/VOUCHER_LOCKED/);
    await expect(decideVoucher(a.id, "APPROVE", undefined, accountant.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    expect((await decideVoucher(a.id, "APPROVE", undefined, fd.actor, fresh())).voucher.status).toBe("APPROVED");
    await submitVoucher(b.id, accountant.actor);
    await decideVoucher(b.id, "APPROVE", undefined, fd.actor, fresh());
    voucherA = a.id;
    voucherB = b.id;
  });

  let batchA: string;

  it("batches respect cooling-off; release needs step-up and someone who didn't prepare or approve it", async () => {
    await expect(createBatch(entity.id, { voucherIds: [voucherA], rail: "PAYSTACK" }, accountant.actor)).rejects.toMatchObject({ code: "COOLING_OFF" });
    await dbClient.db.update(VendorPaymentMethods).set({ activeFrom: new Date(Date.now() - 60_000) }).where(eq(VendorPaymentMethods.id, methodId));

    const batch = await createBatch(entity.id, { voucherIds: [voucherA], rail: "PAYSTACK" }, accountant.actor);
    expect(batch).toMatchObject({ total: "370.0000", count: 1, requiredReleasers: 1, sourceAccount: "PAYSTACK_BALANCE" });
    expect((await getVoucher(voucherA))!.status).toBe("IN_BATCH");
    await expect(createBatch(entity.id, { voucherIds: [voucherA], rail: "PAYSTACK" }, accountant.actor)).rejects.toMatchObject({ code: "VOUCHER_NOT_APPROVED" });
    batchA = batch.id;

    await expect(releaseBatch(batchA, accountant.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    await expect(releaseBatch(batchA, fd.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" }); // approved the voucher
    await expect(releaseBatch(batchA, treasurerA.actor, stale())).rejects.toMatchObject({ code: "PIN_REQUIRED" });

    // Payments are fixed once created; the database refuses edits and deletes.
    const [p] = await paymentsOf(batchA);
    expect(p.providerReference).toMatch(/^ypf_pay_[0-9a-f]{32}$/);
    expect(await pgError(sql`UPDATE fin.payments SET amount = 9999 WHERE id = ${p.id}`)).toMatch(/PAYMENT_IMMUTABLE/);
    expect(await pgError(sql`DELETE FROM fin.payments WHERE id = ${p.id}`)).toMatch(/APPEND_ONLY/);
    expect(await pgError(sql`UPDATE fin.payment_batches SET released_by = ARRAY[${accountant.id}::uuid] WHERE id = ${batchA}`)).toMatch(/creator_not_releaser/);
  });

  it("the emergency stop blocks release", async () => {
    await setPayoutsFrozen(entity.id, true, "Suspicious activity on the Paystack account", fd.actor);
    await expect(releaseBatch(batchA, treasurerA.actor, fresh())).rejects.toMatchObject({ code: "PAYOUTS_FROZEN" });
    await setPayoutsFrozen(entity.id, false, "Checked with Paystack; all clear", fd.actor);
  });

  it("a payment row slipped into a batch is caught by the fingerprint", async () => {
    const extraBill = await approvedBill("200.00");
    const draft = await createVoucher(entity.id, { vendorId, purpose: "Not approved", items: [{ billId: extraBill }] }, accountant.actor);
    const other = await createBatch(entity.id, { voucherIds: [voucherB], rail: "MANUAL", sourceAccount: "BANK" }, accountant.actor);
    await dbClient.db.insert(Payments).values({ entityId: entity.id, batchId: other.id, voucherId: draft.id, vendorId, amount: "185.00", currency: "GHS", rail: "MANUAL", providerReference: `ypf_pay_${randomUUID().replace(/-/g, "")}` });
    await expect(releaseBatch(other.id, treasurerA.actor, fresh())).rejects.toMatchObject({ code: "BATCH_TAMPERED" });
    await cancelBatch(other.id, "Tampered batch", treasurerB.actor);
    expect((await getVoucher(voucherB))!.status).toBe("APPROVED");
    expect((await getVoucher(draft.id))!.status).toBe("DRAFT"); // untouched by the cancel
    const [{ n }] = await dbClient.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM core.audit_events WHERE action = 'payment_batch.tamper_detected' AND resource_id = ${other.id}`);
    expect(n).toBe(1);
    await cancelVoucher(draft.id, "Raised in error", accountant.actor);
  });

  it("Paystack: sent on release; a webhook alone can't mark it paid, Paystack's verify does", async () => {
    const r = await releaseBatch(batchA, treasurerA.actor, fresh());
    expect(r).toMatchObject({ waitingForReleasers: 0, held: [] });
    const [p] = await paymentsOf(batchA);
    expect(p.status).toBe("SENT");
    expect(fake.initiated[fake.initiated.length - 1]).toMatchObject({ amountMinor: 37000, recipientCode: "RCP_fake", reference: p.providerReference, currency: "GHS" });

    const body = { event: "transfer.success", data: { reference: p.providerReference, amount: 37000, status: "success" } };
    const bad = await request(server).post("/api/v1/webhooks/paystack").set("Content-Type", "application/json").set("x-paystack-signature", "00".repeat(64)).send(JSON.stringify(body));
    expect(bad.status).toBe(400);

    // Correctly signed, but Paystack still says pending → nothing changes.
    fake.verifyAs.set(p.providerReference, "pending");
    const s1 = signed(body);
    await request(server).post("/api/v1/webhooks/paystack").set("Content-Type", "application/json").set("x-paystack-signature", s1.sig).send(s1.raw).expect(200);
    expect((await paymentsOf(batchA))[0].status).toBe("SENT");

    fake.verifyAs.set(p.providerReference, "success");
    for (let i = 0; i < 2; i++) {
      await request(server).post("/api/v1/webhooks/paystack").set("Content-Type", "application/json").set("x-paystack-signature", s1.sig).send(s1.raw).expect(200);
    }
    const [done] = await paymentsOf(batchA);
    expect(done.status).toBe("SUCCESS");
    expect(await journalLines(done.journalEntryId!)).toEqual([
      ["2100", "400.00", "0.00"],
      ["1105", "0.00", "370.00"],
      ["2400", "0.00", "30.00"],
    ]);
    const [{ n }] = await dbClient.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM fin.journal_entries WHERE source_type = 'finance.payment' AND source_id = ${done.id}`);
    expect(n).toBe(1); // the duplicate webhook posted nothing
    expect((await getBill(billId))!).toMatchObject({ status: "PARTIALLY_PAID", outstanding: "600.00" });
    expect((await getVoucher(voucherA))!.status).toBe("PAID");
  });

  it("manual transfer with two releasers above the threshold, confirmed with the bank reference", async () => {
    await setSetting(entity.id, PAYMENT_POLICY_SETTING, { dualReleaseAbove: "500" }, fd.actor, "Test threshold");
    const batch = await createBatch(entity.id, { voucherIds: [voucherB], rail: "MANUAL", sourceAccount: "BANK" }, accountant.actor);
    expect(batch.requiredReleasers).toBe(2);
    expect((await releaseBatch(batch.id, treasurerA.actor, fresh())).waitingForReleasers).toBe(1);
    await expect(releaseBatch(batch.id, treasurerA.actor, fresh())).rejects.toMatchObject({ code: "ALREADY_RELEASED_BY_YOU" });
    expect((await releaseBatch(batch.id, treasurerB.actor, fresh())).batch.status).toBe("RELEASED");

    const [p] = await paymentsOf(batch.id);
    await expect(confirmManualPayment(p.id, "CBG-TRX-88812", accountant.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    const done = await confirmManualPayment(p.id, "CBG-TRX-88812", treasurerB.actor, fresh());
    expect(done).toMatchObject({ status: "SUCCESS", manualReference: "CBG-TRX-88812" });
    expect(await journalLines(done.journalEntryId!)).toEqual([
      ["2100", "600.00", "0.00"],
      ["1110", "0.00", "555.00"],
      ["2400", "0.00", "45.00"],
    ]);
    expect((await getBill(billId))!).toMatchObject({ status: "PAID", outstanding: "0.00" });
    expect((await apAging(entity.id, "2026-11-20")).vendors.find((v) => v.vendorId === vendorId)?.total).toBe("200.00"); // only the 200 bill is left
    await setSetting(entity.id, PAYMENT_POLICY_SETTING, {}, fd.actor, "Back to defaults");
  });

  it("timeouts are verified before retrying (same reference); failures free the voucher for another batch", async () => {
    const id = await approvedVoucher([{ billId: await approvedBill("300.00") }]);
    fake.initiateAs = "throw";
    const batch = await createBatch(entity.id, { voucherIds: [id], rail: "PAYSTACK" }, accountant.actor);
    await releaseBatch(batch.id, treasurerA.actor, fresh());
    const [p] = await paymentsOf(batch.id);
    expect(p).toMatchObject({ status: "SENT", attempts: 1, lastError: expect.stringMatching(/unreachable/) });

    fake.initiateAs = "pending";
    const later = new Date(Date.now() + 31 * 60_000);
    await pollPayments(later); // Paystack never saw it → retried with the same reference
    const retried = fake.initiated.filter((i) => i.reference === p.providerReference);
    expect(retried.length).toBe(2);
    expect((await paymentsOf(batch.id))[0].attempts).toBe(2);

    fake.verifyAs.set(p.providerReference, "failed");
    expect((await pollPayments(new Date(Date.now() + 62 * 60_000))).failed).toBe(1);
    expect((await paymentsOf(batch.id))[0]).toMatchObject({ status: "FAILED", lastError: "Account could not be credited" });
    expect((await getVoucher(id))!.status).toBe("APPROVED");

    // Paid in a new batch, then Paystack reverses it: the books and the bill are reopened.
    const again = await createBatch(entity.id, { voucherIds: [id], rail: "PAYSTACK" }, accountant.actor);
    await releaseBatch(again.id, treasurerA.actor, fresh());
    const [q] = await paymentsOf(again.id);
    expect(q.providerReference).not.toBe(p.providerReference);
    fake.verifyAs.set(q.providerReference, "success");
    await pollPayments(new Date(Date.now() + 31 * 60_000));
    const v = (await getVoucher(id))!;
    expect(v.status).toBe("PAID");
    fake.verifyAs.set(q.providerReference, "reversed");
    const s = signed({ event: "transfer.reversed", data: { reference: q.providerReference } });
    await request(server).post("/api/v1/webhooks/paystack").set("Content-Type", "application/json").set("x-paystack-signature", s.sig).send(s.raw).expect(200);
    const [rev] = await paymentsOf(again.id);
    expect(rev.status).toBe("REVERSED");
    expect((await getJournal(rev.journalEntryId!))!.reversedById).toBeTruthy();
    expect((await getBill(v.items[0].billId))!).toMatchObject({ status: "APPROVED", outstanding: "300.00" });
    expect((await getVoucher(id))!.status).toBe("APPROVED");
  });

  it("holds a payment whose supplier changed payment details after the batch was made", async () => {
    const [{ id: lastBill }] = await dbClient.db.execute<{ id: string }>(sql`SELECT id FROM fin.bills WHERE entity_id = ${entity.id} AND total = 200 LIMIT 1`);
    const id = await approvedVoucher([{ billId: lastBill }]);
    const batch = await createBatch(entity.id, { voucherIds: [id], rail: "PAYSTACK" }, accountant.actor);
    const m = await proposePaymentMethod(vendorId, { kind: "MOMO", provider: "MTN", providerCode: "MTN", accountName: "Adwoa Events", accountNumber: `055${momo.slice(3)}` }, accountant.actor);
    await approvePaymentMethod(m.id, { verificationMethod: "CALLBACK", note: "Called the office number on file" }, treasurerA.actor);
    const sentBefore = fake.initiated.length;
    const r = await releaseBatch(batch.id, treasurerB.actor, fresh());
    expect(r.held).toEqual([{ paymentId: expect.any(String), reason: "COOLING_OFF" }]);
    expect(fake.initiated.length).toBe(sentBefore); // nothing sent
    expect((await getVoucher(id))!.status).toBe("APPROVED");
  });

  it("serves batches over HTTP; treasurers can freeze, only the Finance Director can unfreeze", async () => {
    const sessionOf = new Map<string, string>(); // cookie → session id
    const cookieFor = async (p: Awaited<ReturnType<typeof person>>) => {
      const s = await createSession({ constituentId: p.id, userId: randomUUID() });
      await dbClient.db.transaction((t) => markMfaVerified(t, s.id, "TOTP"));
      const cookie = `access_token=${encodeData({ id: randomUUID(), constituentId: p.id, email: p.email, fullName: "P", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
      sessionOf.set(cookie, s.id);
      return cookie;
    };
    const sidOf = (cookie: string) => sessionOf.get(cookie)!;
    const t = await cookieFor(treasurerA);
    const list = await request(server).get(`/api/v1/finance/payment-batches?entity=${code}`).set("Cookie", t).expect(200);
    expect(list.body.data.length).toBeGreaterThan(0);
    const one = await request(server).get(`/api/v1/finance/payment-batches/${batchA}?entity=${code}`).set("Cookie", t).expect(200);
    expect(one.body.data.payments[0]).toMatchObject({ status: "SUCCESS", amount: "370.00" });
    expect(JSON.stringify(one.body)).not.toMatch(/batchHash|numberEnc/);

    // Freezing moves no money but is guarded like it: the approval PIN, entered once per action.
    const asked = await request(server).post(`/api/v1/finance/payouts/freeze?entity=${code}`).set("Cookie", t).send({ reason: "Testing the emergency stop" }).expect(403);
    expect(JSON.stringify(asked.body)).toContain("PIN_REQUIRED");
    await markApprovalPinEntered(dbClient.db, sidOf(t));
    await request(server).post(`/api/v1/finance/payouts/freeze?entity=${code}`).set("Cookie", t).send({ reason: "Testing the emergency stop" }).expect(200);
    await markApprovalPinEntered(dbClient.db, sidOf(t));
    await request(server).post(`/api/v1/finance/payouts/unfreeze?entity=${code}`).set("Cookie", t).send({ reason: "Treasurer can't" }).expect(403);
    const f = await cookieFor(fd);
    await markApprovalPinEntered(dbClient.db, sidOf(f));
    await request(server).post(`/api/v1/finance/payouts/unfreeze?entity=${code}`).set("Cookie", f).send({ reason: "All clear after review" }).expect(200);
    const status = await request(server).get(`/api/v1/finance/payouts/status?entity=${code}`).set("Cookie", t).expect(200);
    expect(status.body.data.frozen).toBeNull();

    // Accountants prepare but can't release.
    const a = await cookieFor(accountant);
    await request(server).post(`/api/v1/finance/payment-batches/${batchA}/release?entity=${code}`).set("Cookie", a).expect(403);
    expect((await getBatch(batchA))!.status).toBe("RELEASED");
  });
});
