/**
 * Suppliers, payment-detail change control and bills against a real
 * database: verification by a second person, encrypted details, account-name
 * check, shared-account and recent-change flags, dual approval, cooling-off,
 * immutability, WHT rate confirmation, duplicate invoices, approval → payables,
 * spend-request draw-down, AP aging and the API.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { systemActor, type Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { activatePolicy, createPolicyDraft } from "@/modules/core/workflow/policies";
import { DEFAULT_BILL_POLICY, DEFAULT_SPEND_REQUEST_POLICY, FinanceRoles, FinanceWorkflows, payoutTarget } from "@/modules/finance/public";
import { Accounts, BudgetLines, Budgets, Commitments, FiscalYears, Funds, TaxCodes, VendorPaymentMethods } from "@/modules/finance/db/schema";
import { setAccountNameResolver, paystackAccountNames } from "@/modules/finance/providers/accountNames";
import {
  approvePaymentMethod,
  createVendor,
  getVendor,
  proposePaymentMethod,
  revealPaymentNumber,
  blockVendor,
  unblockVendor,
  updateVendor,
  verifyVendor,
} from "@/modules/finance/services/vendors";
import { freeToPay, vendorHistory } from "@/modules/finance/services/payments";
import { confirmTaxCode } from "@/modules/finance/services/taxes";
import { apAging, createBill, decideBill, getBill, submitBill, updateBill } from "@/modules/finance/services/bills";
import { createSpendRequest, decideSpendRequest, submitSpendRequest } from "@/modules/finance/services/spendRequests";
import { getJournal } from "@/modules/finance/services/journals";
import { setupLedger, type EntityRow } from "@/modules/finance/services/setup";
import { normalise as normaliseMoney } from "@/modules/finance/domain/money";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Pay", lastName: label, email: `pay-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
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

describe("suppliers, payment details and bills", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let gen: string;
  let accountant: Awaited<ReturnType<typeof person>>;
  let treasurer: Awaited<ReturnType<typeof person>>;
  let holder: Awaited<ReturnType<typeof person>>;
  let fd: Awaited<ReturnType<typeof person>>;
  let vendorId: string;

  const code = `P${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "V")}`;
  // Unique per run: account numbers are compared across every supplier in the database.
  const momo = `024${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
  const bank = `10${String(Math.floor(Math.random() * 1e11)).padStart(11, "0")}`;

  beforeAll(async () => {
    setAccountNameResolver({ resolve: async ({ providerCode }) => (providerCode === "GCB" ? "KOFI PRINTS AND SIGNS LTD" : providerCode === "MTN" ? "YAW MENSAH" : null) });
    entity = (await setupLedger({ years: [2026], actor: systemActor("t"), entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    gen = (await dbClient.db.select().from(Funds).where(and(eq(Funds.entityId, entity.id), eq(Funds.code, "GEN"))))[0].id;
    const [fy] = await dbClient.db.select().from(FiscalYears).where(eq(FiscalYears.entityId, entity.id));
    const [b] = await dbClient.db.insert(Budgets).values({ entityId: entity.id, fiscalYearId: fy.id, name: "2026", version: 1, controlLevel: "HARD" }).returning();
    await dbClient.db.insert(BudgetLines).values([{ budgetId: b.id, accountId: acct["6300"], amount: "20000.00", fundId: gen }]);
    await dbClient.db.update(Budgets).set({ status: "APPROVED" }).where(eq(Budgets.id, b.id));

    const [adminA, adminB] = await Promise.all([person("adminA"), person("adminB")]);
    [accountant, treasurer, holder, fd] = await Promise.all(["accountant", "treasurer", "holder", "fd"].map(person));
    await dbClient.db.insert(RoleAssignments).values([
      { constituentId: accountant.id, role: FinanceRoles.ACCOUNTANT, scopeType: "entity", scopeId: entity.id },
      { constituentId: treasurer.id, role: FinanceRoles.TREASURER, scopeType: "entity", scopeId: entity.id },
      { constituentId: holder.id, role: FinanceRoles.BUDGET_HOLDER, scopeType: "entity", scopeId: entity.id, attributes: { approvalLimit: "50000", currency: "GHS" } },
      { constituentId: fd.id, role: FinanceRoles.DIRECTOR, scopeType: "global" },
    ]);
    await ensurePolicy(FinanceWorkflows.BILL, DEFAULT_BILL_POLICY, adminA.actor, adminB.actor);
    await ensurePolicy(FinanceWorkflows.SPEND_REQUEST, DEFAULT_SPEND_REQUEST_POLICY, adminA.actor, adminB.actor);
  });

  afterAll(() => setAccountNameResolver(paystackAccountNames));

  it("suppliers need a second person to verify them; TINs are encrypted and unique", async () => {
    const v = await createVendor(entity.id, { legalName: "Kofi Prints", kind: "COMPANY", tin: "C0012345678", email: "accounts@kofiprints.test", phone: "0302000000", whtCategory: "SERVICES" }, accountant.actor);
    expect(v.tinEnc?.startsWith("enc:v1:")).toBe(true);
    expect(v.tinEnc).not.toContain("C0012345678");
    await expect(createVendor(entity.id, { legalName: "Copy", kind: "COMPANY", tin: "c0012345678", whtCategory: "GOODS" }, accountant.actor)).rejects.toMatchObject({ code: "DUPLICATE_TIN" });
    await expect(verifyVendor(v.id, "Checked GRA TIN register", accountant.actor)).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    expect((await verifyVendor(v.id, "Checked GRA TIN register and RGD certificate", treasurer.actor)).status).toBe("ACTIVE");
    vendorId = v.id;
  });

  let firstMethodId: string;

  it("payment details: encrypted, name-checked, approved by someone else, then a cooling-off", async () => {
    const m = await proposePaymentMethod(vendorId, { kind: "BANK", provider: "GCB Bank", providerCode: "GCB", accountName: "Kofi Prints", accountNumber: bank, evidence: "Letterhead from supplier" }, accountant.actor);
    expect(m).toMatchObject({ status: "PENDING_APPROVAL", numberLast4: bank.slice(-4), resolvedName: "KOFI PRINTS AND SIGNS LTD", nameMatchScore: "1.000" });
    expect(m.numberEnc).not.toContain(bank);
    expect((m.riskFlags as { code: string }[]).map((f) => f.code)).toEqual([]);
    await expect(proposePaymentMethod(vendorId, { kind: "BANK", provider: "GCB", providerCode: "GCB", accountName: "x", accountNumber: "1111111111" }, accountant.actor)).rejects.toMatchObject({ code: "CHANGE_PENDING" });

    await expect(approvePaymentMethod(m.id, { verificationMethod: "CALLBACK", note: "Called 0302000000" }, accountant.actor)).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    const approved = await approvePaymentMethod(m.id, { verificationMethod: "CALLBACK", note: "Called the number on file (0302000000), spoke to Kofi" }, treasurer.actor);
    expect(approved.activeFrom!.getTime()).toBeGreaterThan(Date.now() + 47 * 3_600_000);
    expect(await payoutTarget(vendorId)).toEqual({ ok: false, reason: "COOLING_OFF" });
    expect((await payoutTarget(vendorId, new Date(Date.now() + 49 * 3_600_000))).ok).toBe(true);
    firstMethodId = m.id;

    // The database itself refuses edits and self-approval.
    expect(await pgError(sql`UPDATE fin.vendor_payment_methods SET number_bidx = 'x' WHERE id = ${m.id}`)).toMatch(/PAYMENT_DETAILS_IMMUTABLE/);
    expect(await pgError(sql`DELETE FROM fin.vendor_payment_methods WHERE id = ${m.id}`)).toMatch(/APPEND_ONLY/);
  });

  it("a change to someone else's name is flagged and needs explicit confirmation; the old details retire", async () => {
    const m = await proposePaymentMethod(vendorId, { kind: "MOMO", provider: "MTN", providerCode: "MTN", accountName: "Kofi Prints", accountNumber: momo }, accountant.actor);
    expect((m.riskFlags as { code: string }[]).map((f) => f.code)).toEqual(["NAME_MISMATCH", "RECENT_CHANGE"]);
    await expect(approvePaymentMethod(m.id, { verificationMethod: "CALLBACK", note: "Called the office number on file" }, treasurer.actor)).rejects.toMatchObject({ code: "NAME_MISMATCH" });
    await approvePaymentMethod(m.id, { verificationMethod: "CALLBACK", note: "Owner confirmed Yaw is the company's MoMo agent", confirmNameMismatch: true }, treasurer.actor);
    const v = (await getVendor(vendorId))!;
    expect(v.paymentMethods.find((x) => x.id === firstMethodId)!.status).toBe("RETIRED");
    expect(JSON.stringify(v)).not.toMatch(new RegExp(`numberEnc|number_enc|${momo}`));
    expect(await revealPaymentNumber(m.id, "Confirming before a manual transfer", fd.actor)).toBe(momo);
  });

  it("flags an account another supplier already uses", async () => {
    const other = await createVendor(entity.id, { legalName: "Yaw Mensah Supplies", kind: "INDIVIDUAL", whtCategory: "GOODS" }, accountant.actor);
    const m = await proposePaymentMethod(other.id, { kind: "MOMO", provider: "MTN", providerCode: "MTN", accountName: "Yaw Mensah", accountNumber: `${momo.slice(0, 4)} ${momo.slice(4, 7)} ${momo.slice(7)}` }, accountant.actor);
    expect((m.riskFlags as { code: string }[]).map((f) => f.code)).toContain("SHARED_ACCOUNT");
  });

  let billId: string;

  it("bills: supplier invoice → approval → accounts payable, with WHT once the rate is confirmed", async () => {
    const line = (amount: string) => ({ description: "Printing of programme brochures", amount, accountId: acct["6300"], fundId: gen });
    const b = await createBill(entity.id, { vendorId, vendorInvoiceNo: "INV-2026-114", invoiceDate: "2026-11-10", lines: [line("1000.00")] }, accountant.actor);
    expect(b.whtAmount).toBe("0.0000"); // seeded WHT rates start unconfirmed
    await expect(submitBill(b.id, accountant.actor)).rejects.toMatchObject({ code: "POLICY_VIOLATIONS" }); // no invoice file, no justification
    await expect(createBill(entity.id, { vendorId, vendorInvoiceNo: "inv-2026-114", invoiceDate: "2026-11-10", lines: [line("5.00")] }, accountant.actor)).rejects.toMatchObject({ code: "DUPLICATE_INVOICE" });

    const [wht] = await dbClient.db.select().from(TaxCodes).where(and(eq(TaxCodes.entityId, entity.id), eq(TaxCodes.code, "WHT_SERVICES")));
    await confirmTaxCode(wht.id, "Checked GRA WHT rates schedule", fd.actor);
    await updateBill(b.id, { vendorId, vendorInvoiceNo: "INV-2026-114", invoiceDate: "2026-11-10", justification: "Invoice emailed; paper copy filed", lines: [line("1000.00")] }, accountant.actor);
    const { bill, flags } = await submitBill(b.id, accountant.actor);
    expect(flags.map((f) => f.code)).toEqual(["NO_INVOICE_FILE"]);
    expect(normaliseMoney(bill.whtAmount)).toBe("75.00");
    expect(await pgError(sql`UPDATE fin.bill_lines SET amount = 1 WHERE bill_id = ${b.id}`)).toMatch(/BILL_LOCKED/);

    await expect(decideBill(b.id, "APPROVE", undefined, accountant.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    expect((await decideBill(b.id, "APPROVE", undefined, holder.actor, fresh())).outcome).toBe("PENDING"); // flagged → finance review
    const done = await decideBill(b.id, "APPROVE", undefined, fd.actor, fresh());
    expect(done.outcome).toBe("APPROVED");
    const je = (await getJournal(done.bill.journalEntryId!))!;
    expect(je.lines.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ["6300", "1000.00", "0.00"],
      ["2100", "0.00", "1000.00"],
    ]);
    expect((await getBill(b.id))!).toMatchObject({ netPayable: "925.00", outstanding: "1000.00" });
    billId = b.id;
  });

  it("refuses bills from unverified suppliers; flags look-alike invoices", async () => {
    const unverified = await createVendor(entity.id, { legalName: "New Caterers", kind: "COMPANY", whtCategory: "SERVICES" }, accountant.actor);
    const b = await createBill(entity.id, { vendorId: unverified.id, vendorInvoiceNo: "A1", invoiceDate: "2026-11-12", justification: "x", lines: [{ description: "Lunch", amount: "300.00", accountId: acct["6300"], fundId: gen }] }, accountant.actor);
    await expect(submitBill(b.id, accountant.actor)).rejects.toMatchObject({ code: "VENDOR_NOT_VERIFIED" });

    const alike = await createBill(entity.id, { vendorId, vendorInvoiceNo: "INV-2026-115", invoiceDate: "2026-11-12", lines: [{ description: "Brochures", amount: "1000.00", accountId: acct["6300"], fundId: gen }] }, accountant.actor);
    await expect(submitBill(alike.id, accountant.actor)).rejects.toMatchObject({ code: "POLICY_VIOLATIONS" });
  });

  it("bills against a spend request draw down its commitment", async () => {
    const sr = await createSpendRequest(entity.id, { title: "Banners", purpose: "Fundraiser", requestDate: "2026-11-05", lines: [{ description: "Banners", quantity: "1", unitCost: "1500.00", accountId: acct["6300"], fundId: gen }] }, accountant.actor);
    await submitSpendRequest(sr.id, accountant.actor);
    expect((await decideSpendRequest(sr.id, "APPROVE", undefined, holder.actor, fresh())).outcome).toBe("APPROVED");

    const b = await createBill(entity.id, { vendorId, vendorInvoiceNo: "INV-2026-200", invoiceDate: "2026-11-15", spendRequestId: sr.id, justification: "Invoice on file", lines: [{ description: "Banners", amount: "1500.00", accountId: acct["6300"], fundId: gen }] }, accountant.actor);
    await submitBill(b.id, accountant.actor);
    await decideBill(b.id, "APPROVE", undefined, holder.actor, fresh());
    expect((await decideBill(b.id, "APPROVE", undefined, fd.actor, fresh())).outcome).toBe("APPROVED");
    const [c] = await dbClient.db.select().from(Commitments).where(and(eq(Commitments.entityId, entity.id), eq(Commitments.sourceType, "finance.spend_request_line")));
    expect(c).toMatchObject({ status: "CLOSED", consumed: "1500.0000" });
  });

  it("AP aging shows what's owed by how overdue it is", async () => {
    const aging = await apAging(entity.id, "2026-12-25"); // due 2026-12-10 → 15 days overdue
    const row = aging.vendors.find((v) => v.vendorId === vendorId)!;
    // INV-2026-114 (1,000, due 10 Dec) and INV-2026-200 (1,500, due 15 Dec) are both 1–30 days overdue.
    expect(row).toMatchObject({ total: "2500.00", "1_30": "2500.00", current: "0.00", over_90: "0.00" });
    expect((await getBill(billId))!.status).toBe("APPROVED");
  });

  it("serves suppliers over HTTP without ever exposing account numbers", async () => {
    const s = await createSession({ constituentId: accountant.id, userId: randomUUID() });
    await dbClient.db.transaction((t) => markMfaVerified(t, s.id, "TOTP"));
    const cookie = `access_token=${encodeData({ id: randomUUID(), constituentId: accountant.id, email: accountant.email, fullName: "A", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
    const res = await request(server).get(`/api/v1/finance/vendors/${vendorId}?entity=${code}`).set("Cookie", cookie).expect(200);
    expect(res.body.data.paymentMethods[0].numberMasked).toMatch(/^••••\d{4}$/);
    expect(JSON.stringify(res.body)).not.toMatch(/enc:v1|numberBidx|tinEnc/);
    // Accountants can't reveal numbers or approve changes.
    const [m] = await dbClient.db.select().from(VendorPaymentMethods).where(eq(VendorPaymentMethods.vendorId, vendorId));
    await request(server).post(`/api/v1/finance/vendor-payment-details/${m.id}/reveal?entity=${code}`).set("Cookie", cookie).send({ reason: "curious" }).expect(403);
  });

  it("editing a supplier: contact changes keep it active, a new legal name needs verifying again; blocks can be lifted", async () => {
    const v = await createVendor(entity.id, { legalName: "Ama Events", kind: "COMPANY", whtCategory: "SERVICES" }, accountant.actor);
    await verifyVendor(v.id, "Checked RGD certificate", treasurer.actor);
    expect(await updateVendor(v.id, { email: "hello@amaevents.test", phone: "0244000000" }, accountant.actor)).toMatchObject({ status: "ACTIVE", email: "hello@amaevents.test" });
    expect(await updateVendor(v.id, { legalName: "Ama Events and Rentals" }, accountant.actor)).toMatchObject({ status: "PENDING_VERIFICATION", verifiedBy: null });
    await blockVendor(v.id, "Disputed invoice under review", treasurer.actor);
    await expect(unblockVendor(v.id, "x", treasurer.actor)).resolves.toMatchObject({ status: "PENDING_VERIFICATION" });
    await expect(unblockVendor(v.id, "Again please", treasurer.actor)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("what's free to pay on a bill, and a supplier's history", async () => {
    expect((await freeToPay([billId])).get(billId)).toBe("1000.00");
    const h = await vendorHistory(entity.id, vendorId);
    expect(h.owed).toBe("2500.00");
    expect(h.bills.some((b) => b.id === billId)).toBe(true);
    expect(h.paidThisYear).toBe("0.00");
  });

  it("serves payable bills, suppliers with their payment details, and people's names over HTTP", async () => {
    const s = await createSession({ constituentId: accountant.id, userId: randomUUID() });
    await dbClient.db.transaction((t) => markMfaVerified(t, s.id, "TOTP"));
    const cookie = `access_token=${encodeData({ id: randomUUID(), constituentId: accountant.id, email: accountant.email, fullName: "A", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
    const payable = await request(server).get(`/api/v1/finance/bills/payable?entity=${code}`).set("Cookie", cookie).expect(200);
    expect(payable.body.data.find((b: { id: string }) => b.id === billId)).toMatchObject({ freeToPay: "1000.00", invoiceFile: null });
    const one = await request(server).get(`/api/v1/finance/bills/${billId}?entity=${code}`).set("Cookie", cookie).expect(200);
    expect(one.body.data).toMatchObject({ freeToPay: "1000.00", amountPaid: "0.00" });
    const list = await request(server).get(`/api/v1/finance/vendors?entity=${code}`).set("Cookie", cookie).expect(200);
    expect(list.body.data.find((v: { id: string }) => v.id === vendorId).paymentMethods.length).toBeGreaterThan(0);
    expect(JSON.stringify(list.body)).not.toMatch(/enc:v1|numberBidx|tinEnc/);
    const people = await request(server).get(`/api/v1/finance/people?entity=${code}`).set("Cookie", cookie).expect(200);
    expect(people.body.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: accountant.id, name: "Pay accountant", financeRole: true })]));
    expect(people.body.data.find((p: { id: string }) => p.id === treasurer.id)?.email).toBeTruthy();
  });
});
