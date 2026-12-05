/**
 * Cash advances and petty cash against a real database: request → approve →
 * disburse (segregation of duties) → retire with a claim (partial, exact,
 * excess) → refund → retired; overdue blocking; petty cash floats, vouchers,
 * limits, counts with reviewed differences, top-ups, and the API.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { systemActor, type Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { activatePolicy, createPolicyDraft } from "@/modules/core/workflow/policies";
import { DEFAULT_CASH_ADVANCE_POLICY, DEFAULT_EXPENSE_CLAIM_POLICY, FinanceRoles, FinanceWorkflows } from "@/modules/finance/public";
import { Accounts, BudgetLines, Budgets, Commitments, FiscalYears, Funds, Receipts } from "@/modules/finance/db/schema";
import { createAdvance, decideAdvance, disburseAdvance, flagOverdueAdvances, getAdvance, listAdvances, recordRefund, submitAdvance, updateAdvance } from "@/modules/finance/services/advances";
import { createClaim, decideClaim, getClaim, markClaimPaid, submitClaim } from "@/modules/finance/services/claims";
import { acceptCount, countCash, createFloat, floatSummary, listCounts, listVouchers, recordVoucher, topUpFloat, updateFloat } from "@/modules/finance/services/pettyCash";
import { trialBalance } from "@/modules/finance/services/reports";
import { setupLedger, type EntityRow } from "@/modules/finance/services/setup";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Adv", lastName: label, email: `adv-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return { id: c.id, email: c.email ?? "", actor: { type: "USER", constituentId: c.id } as Actor };
}

async function ensurePolicy(docType: string, rules: unknown, a: Actor, b: Actor) {
  const [{ n }] = await dbClient.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM core.approval_policies WHERE doc_type = ${docType} AND status = 'ACTIVE'`);
  if (n > 0) return;
  const d = await createPolicyDraft({ docType, rules }, a);
  await activatePolicy(d.id, b);
}

async function pgError(q: ReturnType<typeof sql>) {
  return dbClient.db.execute(q).then(() => "ok", (e) => (e.cause?.message as string) ?? String(e));
}

describe("cash advances and petty cash", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let gen: string;
  let holder: Awaited<ReturnType<typeof person>>;
  let approver: Awaited<ReturnType<typeof person>>;
  let fd: Awaited<ReturnType<typeof person>>;
  let treasurer: Awaited<ReturnType<typeof person>>;
  let custodian: Awaited<ReturnType<typeof person>>;

  const code = `A${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "W")}`;
  const bal = async (c: string) => (await trialBalance({ entityId: entity.id, to: "2026-12-31" })).rows.find((r) => r.code === c)?.balance ?? "0.00";

  beforeAll(async () => {
    entity = (await setupLedger({ years: [2026], actor: systemActor("t"), entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    gen = (await dbClient.db.select().from(Funds).where(and(eq(Funds.entityId, entity.id), eq(Funds.code, "GEN"))))[0].id;
    const [fy] = await dbClient.db.select().from(FiscalYears).where(eq(FiscalYears.entityId, entity.id));
    const [b] = await dbClient.db.insert(Budgets).values({ entityId: entity.id, fiscalYearId: fy.id, name: "2026", version: 1, controlLevel: "HARD" }).returning();
    await dbClient.db.insert(BudgetLines).values([
      { budgetId: b.id, accountId: acct["6700"], amount: "5000.00", fundId: gen },
      { budgetId: b.id, accountId: acct["6300"], amount: "2000.00", fundId: gen },
    ]);
    await dbClient.db.update(Budgets).set({ status: "APPROVED" }).where(eq(Budgets.id, b.id));

    const [adminA, adminB] = await Promise.all([person("adminA"), person("adminB")]);
    [holder, approver, fd, treasurer, custodian] = await Promise.all(["holder", "approver", "fd", "treasurer", "custodian"].map(person));
    await dbClient.db.insert(RoleAssignments).values([
      { constituentId: approver.id, role: FinanceRoles.BUDGET_HOLDER, scopeType: "entity", scopeId: entity.id, attributes: { approvalLimit: "5000", currency: "GHS" } },
      { constituentId: fd.id, role: FinanceRoles.DIRECTOR, scopeType: "global" },
      { constituentId: treasurer.id, role: FinanceRoles.TREASURER, scopeType: "entity", scopeId: entity.id },
    ]);
    await ensurePolicy(FinanceWorkflows.CASH_ADVANCE, DEFAULT_CASH_ADVANCE_POLICY, adminA.actor, adminB.actor);
    await ensurePolicy(FinanceWorkflows.EXPENSE_CLAIM, DEFAULT_EXPENSE_CLAIM_POLICY, adminA.actor, adminB.actor);
  });

  const travel = (amount: string, extra: Record<string, unknown> = {}) => ({ purpose: "Trip to Tamale chapter", amount, accountId: acct["6700"], fundId: gen, requestDate: "2026-11-18", ...extra });
  const claimLine = (amount: string) => ({ expenseDate: "2026-11-18", merchant: "STC", description: "Bus and lodging", amount, accountId: acct["6700"], fundId: gen, justification: "Lodge gave a handwritten receipt only" });

  let advanceId: string;

  it("request → approve → treasury pays out (not the holder or approver)", async () => {
    const a = await createAdvance(entity.id, travel("1000.00"), holder.actor);
    expect(a.dueDate).toBe("2026-12-02"); // 14 days by default
    await submitAdvance(a.id, holder.actor);
    await expect(decideAdvance(a.id, "APPROVE", undefined, holder.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    expect((await decideAdvance(a.id, "APPROVE", undefined, approver.actor, fresh())).outcome).toBe("APPROVED");

    const move = { source: "BANK" as const, date: "2026-11-18", reference: "CBG-TRF-1001" };
    await expect(disburseAdvance(a.id, move, holder.actor)).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    await expect(disburseAdvance(a.id, move, approver.actor)).rejects.toMatchObject({ code: "SOD_PRIOR_STEP" });
    const paid = await disburseAdvance(a.id, move, treasurer.actor);
    expect(paid.status).toBe("DISBURSED");
    expect(await bal("1230")).toBe("1000.00");
    advanceId = a.id;
  });

  it("a claim against the advance clears it (nothing owed), and the unused cash is refunded", async () => {
    const c = await createClaim(entity.id, { title: "Tamale trip", advanceId, lines: [claimLine("700.00")] }, holder.actor);
    await submitClaim(c.id, holder.actor);
    await decideClaim(c.id, "APPROVE", undefined, approver.actor, fresh());
    const done = await decideClaim(c.id, "APPROVE", undefined, fd.actor, fresh()); // receipt flag → finance review
    expect(done.outcome).toBe("APPROVED");
    expect((await getClaim(c.id))!.payableAmount).toBe("0.00");
    await expect(markClaimPaid(c.id, { paidFrom: "BANK", paidOn: "2026-11-19", reference: "x-123" }, treasurer.actor)).rejects.toMatchObject({ code: "NOTHING_OWED" });

    let adv = (await getAdvance(advanceId))!;
    expect(adv).toMatchObject({ status: "DISBURSED", retiredAmount: "700.00", outstanding: "300.00" });
    expect(await bal("1230")).toBe("300.00");

    await expect(recordRefund(advanceId, { amount: "301.00", source: "BANK", date: "2026-11-19", reference: "CBG-DEP-9" }, treasurer.actor)).rejects.toMatchObject({ code: "REFUND_TOO_LARGE" });
    await recordRefund(advanceId, { amount: "300.00", source: "BANK", date: "2026-11-19", reference: "CBG-DEP-9" }, treasurer.actor);
    adv = (await getAdvance(advanceId))!;
    expect(adv).toMatchObject({ status: "RETIRED", outstanding: "0.00" });
    expect(await bal("1230")).toBe("0.00");
    const [commitment] = await dbClient.db.select().from(Commitments).where(eq(Commitments.sourceId, advanceId));
    expect(commitment.status).toBe("CLOSED");
  });

  it("spending more than the advance: the excess is owed to the holder", async () => {
    const a = await createAdvance(entity.id, travel("500.00"), holder.actor);
    await submitAdvance(a.id, holder.actor);
    await decideAdvance(a.id, "APPROVE", undefined, approver.actor, fresh());
    await disburseAdvance(a.id, { source: "MOMO", date: "2026-11-18", reference: "MTN-555" }, treasurer.actor);

    const c = await createClaim(entity.id, { title: "Longer trip", advanceId: a.id, lines: [claimLine("650.00")] }, holder.actor);
    await submitClaim(c.id, holder.actor);
    await decideClaim(c.id, "APPROVE", undefined, approver.actor, fresh());
    await decideClaim(c.id, "APPROVE", undefined, fd.actor, fresh());
    expect((await getClaim(c.id))!.payableAmount).toBe("150.00");
    expect((await getAdvance(a.id))!.status).toBe("RETIRED");
    expect(await bal("2150")).toBe("150.00");
    await markClaimPaid(c.id, { paidFrom: "MOMO", paidOn: "2026-11-19", reference: "MTN-556" }, treasurer.actor);
    expect(await bal("2150")).toBe("0.00");
  });

  it("an overdue advance blocks new ones and is flagged", async () => {
    const late = await createAdvance(entity.id, travel("200.00", { requestDate: "2026-10-01", dueDate: "2026-10-10" }), holder.actor);
    await submitAdvance(late.id, holder.actor);
    await decideAdvance(late.id, "APPROVE", undefined, approver.actor, fresh());
    await disburseAdvance(late.id, { source: "BANK", date: "2026-10-01", reference: "CBG-1" }, treasurer.actor);

    const next = await createAdvance(entity.id, travel("100.00"), holder.actor);
    await expect(submitAdvance(next.id, holder.actor)).rejects.toMatchObject({ code: "OVERDUE_ADVANCE" });
    expect(await flagOverdueAdvances()).toBeGreaterThanOrEqual(1);
  });

  let floatId: string;

  it("petty cash: float set-up, top-up by treasury, vouchers within limits and rules", async () => {
    const f = await createFloat(entity.id, { name: "Accra office", custodianId: custodian.id, floatAmount: "500.00", maxVoucher: "200.00", fundId: gen }, fd.actor);
    floatId = f.id;
    const voucher = (amount: string, extra: Record<string, unknown> = {}) => ({ voucherDate: "2026-11-18", payee: "Kwame Stationers", description: "Pens and folders", amount, accountId: acct["6300"], fundId: gen, ...extra });

    await expect(recordVoucher(f.id, voucher("10.00"), custodian.actor)).rejects.toMatchObject({ code: "FLOAT_EMPTY" });
    await expect(topUpFloat(f.id, { from: "BANK", date: "2026-11-18", reference: "CBG-W-1" }, custodian.actor)).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    const t = await topUpFloat(f.id, { from: "BANK", date: "2026-11-18", reference: "CBG-W-1" }, treasurer.actor);
    expect(t).toMatchObject({ amount: "500.00", balance: "500.00" });

    await expect(recordVoucher(f.id, voucher("250.00"), custodian.actor)).rejects.toMatchObject({ code: "VOUCHER_LIMIT" });
    await expect(recordVoucher(f.id, voucher("120.00"), custodian.actor)).rejects.toMatchObject({ code: "POLICY_VIOLATIONS" }); // no receipt above 50
    await expect(recordVoucher(f.id, voucher("20.00"), treasurer.actor)).rejects.toThrow(/custodian/);
    const v = await recordVoucher(f.id, voucher("120.00", { justification: "Market seller, no receipt book" }), custodian.actor);
    expect(v.voucher.number).toBe(`PC-${code}-2026-000001`);
    expect(v.balance).toBe("380.00");
    expect((await floatSummary(f.id))!.balance).toBe("380.00");
    expect(await pgError(sql`UPDATE fin.petty_cash_vouchers SET amount = 1 WHERE id = ${v.voucher.id}`)).toMatch(/APPEND_ONLY/);
  });

  it("cash counts: a difference needs someone else to accept it, then it's posted", async () => {
    const c = await countCash(floatId, { denominations: { "100": 3, "20": 3, "10": 1 } }, custodian.actor); // 370
    expect(c).toMatchObject({ status: "PENDING_REVIEW", countedAmount: "370.00", bookBalance: "380.00", variance: "-10.00" });
    await expect(acceptCount(c.id, "short", custodian.actor)).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    await acceptCount(c.id, "Change given wrongly on 18 Nov", fd.actor);
    expect((await floatSummary(floatId))!.balance).toBe("370.00");
    expect((await countCash(floatId, { countedAmount: "370.00" }, custodian.actor)).status).toBe("MATCHED");
    const refill = await topUpFloat(floatId, { from: "BANK", date: "2026-11-19", reference: "CBG-W-2" }, treasurer.actor);
    expect(refill.amount).toBe("130.00");
  });

  it("claims can be reimbursed from a petty cash float; the books balance", async () => {
    const c = await createClaim(entity.id, { title: "Taxi", lines: [{ expenseDate: "2026-11-18", merchant: "Taxi", description: "Office run", amount: "40.00", accountId: acct["6700"], fundId: gen }] }, holder.actor);
    await submitClaim(c.id, holder.actor);
    await decideClaim(c.id, "APPROVE", undefined, approver.actor, fresh());
    await expect(markClaimPaid(c.id, { paidFrom: "PETTY_CASH", paidOn: "2026-11-19", reference: "PC cash" }, treasurer.actor)).rejects.toMatchObject({ code: "PETTY_CASH_FUND_REQUIRED" });
    await markClaimPaid(c.id, { paidFrom: "PETTY_CASH", pettyCashFundId: floatId, paidOn: "2026-11-19", reference: "PC cash" }, treasurer.actor);
    expect((await floatSummary(floatId))!.balance).toBe("460.00");

    const tb = await trialBalance({ entityId: entity.id, to: "2026-12-31" });
    expect(tb.balanced).toBe(true);
    expect(await bal("1101")).toBe("460.00");
  });

  it("serves advances and petty cash over HTTP", async () => {
    const holderCookie = `access_token=${encodeData({ id: randomUUID(), constituentId: holder.id, email: holder.email, fullName: "H", roles: [], profiles: ["MEMBER"] }, { expiresIn: "1h" })}`;
    const mine = await request(server).get(`/api/v1/finance/advances?entity=${code}`).set("Cookie", holderCookie).expect(200);
    expect(mine.body.data.length).toBeGreaterThanOrEqual(3);
    expect(mine.body.data.every((a: { holderId: string }) => a.holderId === holder.id)).toBe(true);

    const custCookie = `access_token=${encodeData({ id: randomUUID(), constituentId: custodian.id, email: custodian.email, fullName: "C", roles: [], profiles: ["MEMBER"] }, { expiresIn: "1h" })}`;
    const floats = await request(server).get(`/api/v1/finance/petty-cash/mine?entity=${code}`).set("Cookie", custCookie).expect(200);
    expect(floats.body.data[0]).toMatchObject({ name: "Accra office", balance: "460.00" });
    const v = await request(server)
      .post(`/api/v1/finance/petty-cash/${floatId}/vouchers?entity=${code}`)
      .set("Cookie", custCookie)
      .set("Idempotency-Key", `pc-${randomUUID()}`)
      .send({ voucherDate: "2026-11-19", payee: "Water vendor", description: "Sachet water for meeting", amount: "15.00", accountId: acct["6300"], fundId: gen })
      .expect(201);
    expect(v.body.data.balance).toBe("445.00");
    await request(server).get(`/api/v1/finance/petty-cash/${floatId}?entity=${code}`).set("Cookie", holderCookie).expect(404);
  });

  it("advance drafts can be edited with attachments; detail shows account, payout source, linked claims and overdue", async () => {
    const h2 = await person("holder2");
    const [quote] = await dbClient.db
      .insert(Receipts)
      .values({ entityId: entity.id, uploadedBy: h2.id, documentExternalId: `local-docs:${randomUUID()}.pdf`, mimeType: "application/pdf", size: 10, sha256: randomUUID(), fileName: "Bus quote.pdf", purpose: "ATTACHMENT" })
      .returning();
    const a = await createAdvance(entity.id, { ...travel("200.00"), attachmentIds: [quote.id] }, h2.actor);
    await expect(updateAdvance(a.id, travel("150.00"), approver.actor)).rejects.toMatchObject({ statusCode: 403 });
    await updateAdvance(a.id, { ...travel("150.00"), purpose: "Trip to Tamale (bus only)" }, h2.actor);
    let detail = (await getAdvance(a.id))!;
    expect(detail).toMatchObject({ amount: "150.00", purpose: "Trip to Tamale (bus only)", accountCode: "6700", attachments: [{ id: quote.id, fileName: "Bus quote.pdf" }], overdue: false, claims: [] });

    await submitAdvance(a.id, h2.actor);
    await decideAdvance(a.id, "RETURN", "Add the return trip", approver.actor, fresh());
    expect((await getAdvance(a.id))!.returned).toMatchObject({ by: approver.id, comment: "Add the return trip" });
    await expect(updateAdvance(a.id, { ...travel("150.00"), dueDate: "2027-06-01" }, h2.actor)).rejects.toMatchObject({ code: "INVALID_ADVANCE" });

    await submitAdvance(a.id, h2.actor);
    await decideAdvance(a.id, "APPROVE", undefined, approver.actor, fresh());
    await disburseAdvance(a.id, { source: "MOMO", date: "2026-11-18", reference: "MOMO-77" }, treasurer.actor);
    detail = (await getAdvance(a.id))!;
    expect(detail).toMatchObject({ status: "DISBURSED", disbursedFrom: "MOMO", outstanding: "150.00" });
    // Due 2 Dec + 3 grace days: overdue in the real calendar once that's passed.
    expect(detail.overdue).toBe(new Date().toISOString().slice(0, 10) > "2026-12-05");

    const c = await createClaim(entity.id, { title: "Tamale bus", advanceId: a.id, lines: [claimLine("150.00")] }, h2.actor);
    detail = (await getAdvance(a.id))!;
    expect(detail.claims).toMatchObject([{ id: c.id, title: "Tamale bus", status: "DRAFT", total: "150.00" }]);
    const listed = (await listAdvances({ entityId: entity.id, holderId: h2.id })).find((x) => x.id === a.id)!;
    expect(listed).toMatchObject({ accountCode: "6700", amount: "150.00", outstanding: "150.00" });
  });

  it("claim detail shows the receipt (with a preview link), the advance and where it was paid from", async () => {
    const [receipt] = await dbClient.db
      .insert(Receipts)
      .values({ entityId: entity.id, uploadedBy: holder.id, documentExternalId: `local-docs:${randomUUID()}.jpg`, mimeType: "image/jpeg", size: 10, sha256: randomUUID(), fileName: "taxi.jpg", purpose: "RECEIPT", extractionStatus: "NONE" })
      .returning();
    const c = await createClaim(entity.id, { title: "Taxi with receipt", lines: [{ expenseDate: "2026-11-18", merchant: "Taxi", description: "Office run", amount: "30.00", accountId: acct["6700"], receiptId: receipt.id }] }, holder.actor);
    await submitClaim(c.id, holder.actor);
    await decideClaim(c.id, "APPROVE", undefined, approver.actor, fresh());
    await markClaimPaid(c.id, { paidFrom: "PETTY_CASH", pettyCashFundId: floatId, paidOn: "2026-11-19", reference: "PC cash 2" }, treasurer.actor);
    const got = (await getClaim(c.id))!;
    expect(got).toMatchObject({ status: "PAID", paidFrom: "PETTY_CASH", paymentReference: "PC cash 2", advanceNumber: null, returned: null, cancelled: null });
    expect(got.lines[0].fundId).toBe(gen); // default fund
    expect(got.lines[0].receipt).toMatchObject({ id: receipt.id, fileName: "taxi.jpg", extraction: null, previewUrl: expect.stringContaining("/files/documents/") });

    const [quote] = await dbClient.db
      .insert(Receipts)
      .values({ entityId: entity.id, uploadedBy: holder.id, documentExternalId: `local-docs:${randomUUID()}.pdf`, mimeType: "application/pdf", size: 10, sha256: randomUUID(), fileName: "quote.pdf", purpose: "ATTACHMENT" })
      .returning();
    await expect(
      createClaim(entity.id, { title: "Wrong file", lines: [{ expenseDate: "2026-11-18", merchant: "Taxi", description: "Office run", amount: "30.00", accountId: acct["6700"], receiptId: quote.id }] }, holder.actor),
    ).rejects.toMatchObject({ code: "INVALID_CLAIM" });
  });

  it("petty cash: paper receipts kept in the box, voucher and count lists, changing and closing a box", async () => {
    const v = await recordVoucher(floatId, { voucherDate: "2026-11-19", payee: "Printer shop", description: "Copies", amount: "80.00", accountId: acct["6300"], receiptKept: true }, custodian.actor);
    expect(v.voucher).toMatchObject({ receiptKept: true, fundId: gen });
    const vouchers = await listVouchers(floatId);
    expect(vouchers[0]).toMatchObject({ number: v.voucher.number, accountCode: "6300", accountName: expect.any(String), hasReceipt: true, amount: "80.00" });
    expect(vouchers.find((x) => x.justification)?.hasReceipt).toBe(false);
    expect((await listCounts(floatId)).map((c) => c.status)).toEqual(["MATCHED", "ACCEPTED"]);

    await expect(updateFloat(floatId, { custodianId: treasurer.id }, fd.actor)).rejects.toMatchObject({ code: "SOD_VIOLATION" });
    await expect(createFloat(entity.id, { name: "Treasurer box", custodianId: treasurer.id, floatAmount: "100.00", maxVoucher: "50.00" }, fd.actor)).rejects.toMatchObject({ code: "SOD_VIOLATION" });
    const balance = (await floatSummary(floatId))!.balance;
    await expect(updateFloat(floatId, { floatAmount: "100.00", maxVoucher: "50.00" }, fd.actor)).rejects.toThrow(/bank the extra/);
    await expect(updateFloat(floatId, { active: false }, fd.actor)).rejects.toMatchObject({ code: "FLOAT_NOT_EMPTY" });
    const renamed = await updateFloat(floatId, { name: "Accra office cash box", maxVoucher: "150.00" }, fd.actor);
    expect(renamed).toMatchObject({ name: "Accra office cash box", active: true });

    // An empty box can be closed, and then takes no vouchers.
    const empty = await createFloat(entity.id, { name: "Kumasi office", custodianId: custodian.id, floatAmount: "100.00", maxVoucher: "50.00" }, fd.actor);
    expect((await updateFloat(empty.id, { active: false }, fd.actor)).active).toBe(false);
    await expect(recordVoucher(empty.id, { voucherDate: "2026-11-19", payee: "x", description: "Closed box", amount: "5.00", accountId: acct["6300"] }, custodian.actor)).rejects.toMatchObject({ code: "FLOAT_CLOSED" });
    expect(balance).not.toBe("0.00");
  });
});
