/**
 * Expense claims end to end with a scripted AI provider: receipt upload and
 * AI reading, duplicate detection, policy checks, budget checks and
 * spend-request commitments, approval → ledger posting, reimbursement with
 * segregation of duties, locked lines, and the HTTP API.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { FakeProvider, setAiProvider, systemActor, type Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { activatePolicy, createPolicyDraft } from "@/modules/core/workflow/policies";
import { DEFAULT_EXPENSE_CLAIM_POLICY, DEFAULT_SPEND_REQUEST_POLICY, FinanceRoles, FinanceWorkflows } from "@/modules/finance/public";
import { Accounts, BudgetLines, Budgets, Commitments, FiscalYears, Funds, Receipts } from "@/modules/finance/db/schema";
import { setReceiptStorage, uploadReceipt } from "@/modules/finance/services/receipts";
import { createClaim, decideClaim, markClaimPaid, submitClaim, updateClaim } from "@/modules/finance/services/claims";
import { createSpendRequest, decideSpendRequest, submitSpendRequest } from "@/modules/finance/services/spendRequests";
import { getJournal } from "@/modules/finance/services/journals";
import { trialBalance } from "@/modules/finance/services/reports";
import { setupLedger, type EntityRow } from "@/modules/finance/services/setup";
import { testImage } from "../receiptImages";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });
const stored = new Map<string, Buffer>();

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Clm", lastName: label, email: `clm-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return { id: c.id, email: c.email ?? "", actor: { type: "USER", constituentId: c.id } as Actor };
}

async function ensurePolicy(docType: string, rules: unknown, a: Actor, b: Actor) {
  const [{ n }] = await dbClient.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM core.approval_policies WHERE doc_type = ${docType} AND status = 'ACTIVE'`);
  if (n > 0) return;
  const d = await createPolicyDraft({ docType, rules }, a);
  await activatePolicy(d.id, b);
}

describe("expense claims", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let gen: string;
  let fake: FakeProvider;
  let claimant: Awaited<ReturnType<typeof person>>;
  let holder: Awaited<ReturnType<typeof person>>;
  let fd: Awaited<ReturnType<typeof person>>;
  let treasurer: Awaited<ReturnType<typeof person>>;

  const code = `C${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "Z")}`;
  const extraction = (over: Record<string, unknown> = {}) => ({
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          merchant: "Melcom Accra Mall",
          receiptDate: "2026-11-15",
          total: "245.50",
          currency: "GHS",
          receiptNumber: "INV-88812",
          taxes: [{ name: "VAT", amount: "29.40" }],
          items: [{ description: "Printer paper (5 reams)", amount: "245.50" }],
          suggestedAccountCode: "6300",
          confidence: { merchant: 0.97, receiptDate: 0.92, total: 0.99 },
          notes: null,
          ...over,
        }),
      },
    ],
  });

  beforeAll(async () => {
    setReceiptStorage(async (f) => {
      const id = `test-receipt:${randomUUID()}`;
      stored.set(id, f.buffer);
      return { externalId: id };
    });
    fake = new FakeProvider();
    setAiProvider(fake);

    entity = (await setupLedger({ years: [2026], actor: systemActor("t"), entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    gen = (await dbClient.db.select().from(Funds).where(and(eq(Funds.entityId, entity.id), eq(Funds.code, "GEN"))))[0].id;

    // An approved HARD budget: office supplies 1,000; travel 2,000.
    const [fy] = await dbClient.db.select().from(FiscalYears).where(eq(FiscalYears.entityId, entity.id));
    const [b] = await dbClient.db.insert(Budgets).values({ entityId: entity.id, fiscalYearId: fy.id, name: "2026", version: 1, controlLevel: "HARD" }).returning();
    await dbClient.db.insert(BudgetLines).values([
      { budgetId: b.id, accountId: acct["6300"], amount: "1000.00", fundId: gen },
      { budgetId: b.id, accountId: acct["6700"], amount: "2000.00", fundId: gen },
    ]);
    await dbClient.db.update(Budgets).set({ status: "APPROVED", approvedAt: new Date() }).where(eq(Budgets.id, b.id));

    const [adminA, adminB] = await Promise.all([person("adminA"), person("adminB")]);
    [claimant, holder, fd, treasurer] = await Promise.all(["claimant", "holder", "fd", "treasurer"].map(person));
    await dbClient.db.insert(RoleAssignments).values([
      { constituentId: holder.id, role: FinanceRoles.BUDGET_HOLDER, scopeType: "entity", scopeId: entity.id, attributes: { approvalLimit: "5000", currency: "GHS" } },
      { constituentId: fd.id, role: FinanceRoles.DIRECTOR, scopeType: "global" },
      { constituentId: treasurer.id, role: FinanceRoles.TREASURER, scopeType: "entity", scopeId: entity.id },
    ]);
    await ensurePolicy(FinanceWorkflows.EXPENSE_CLAIM, DEFAULT_EXPENSE_CLAIM_POLICY, adminA.actor, adminB.actor);
    await ensurePolicy(FinanceWorkflows.SPEND_REQUEST, DEFAULT_SPEND_REQUEST_POLICY, adminA.actor, adminB.actor);
  });

  afterAll(() => setAiProvider(null));

  const line = (receiptId: string | null, over: Record<string, unknown> = {}) => ({
    expenseDate: "2026-11-15",
    merchant: "Melcom Accra Mall",
    description: "Printer paper",
    amount: "245.50",
    accountId: acct["6300"],
    fundId: gen,
    receiptId,
    ...over,
  });

  let receiptA: string;
  let claimId: string;

  it("reads a receipt photo with AI, sending the image and the account list", async () => {
    fake.enqueue(extraction());
    const img = await testImage(21);
    const r = await uploadReceipt(entity.id, { buffer: img, originalname: "IMG_0001.jpg" }, claimant.actor);
    expect(r.receipt).toMatchObject({ extractionStatus: "DONE", merchant: "Melcom Accra Mall", receiptDate: "2026-11-15", currency: "GHS" });
    expect(r.receipt.total).toBe("245.5000");
    expect(r.suggestedAccountId).toBe(acct["6300"]);
    expect(r.duplicates).toEqual([]);

    const sent = fake.requests[0];
    const blocks = sent.messages[0].content as { type: string; mediaType?: string; text?: string }[];
    expect(blocks[0]).toMatchObject({ type: "attachment", mediaType: "image/jpeg" });
    expect(blocks[1].text).toContain("6300 Office supplies");
    expect(sent.system).toMatch(/untrusted_document/); // outside content rules apply to images too
    receiptA = r.receipt.id;
  });

  it("claim → budget holder approves → posted to the ledger → treasurer records payment", async () => {
    const c = await createClaim(entity.id, { title: "Office paper", lines: [line(receiptA)] }, claimant.actor);
    const { claim, policy } = await submitClaim(c.id, claimant.actor);
    expect(policy).toMatchObject({ canSubmit: true, hasFlags: false });
    expect(claim).toMatchObject({ status: "PENDING_APPROVAL", number: `EC-${code}-2026-000001` });

    const { claim: approved, outcome } = await decideClaim(c.id, "APPROVE", undefined, holder.actor, fresh());
    expect(outcome).toBe("APPROVED");
    const je = (await getJournal(approved.accrualJournalId!))!;
    expect(je.lines.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ["6300", "245.50", "0.00"],
      ["2150", "0.00", "245.50"],
    ]);

    await expect(markClaimPaid(c.id, { paidFrom: "MOMO", paidOn: "2026-11-19", reference: "MOMO-123" }, claimant.actor)).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    await expect(markClaimPaid(c.id, { paidFrom: "MOMO", paidOn: "2026-11-19", reference: "MOMO-123" }, holder.actor)).rejects.toMatchObject({ code: "SOD_PRIOR_STEP" });
    const paid = await markClaimPaid(c.id, { paidFrom: "MOMO", paidOn: "2026-11-19", reference: "MTN-7781234" }, treasurer.actor);
    expect(paid.status).toBe("PAID");

    const tb = await trialBalance({ entityId: entity.id, to: "2026-12-31" });
    expect(tb.balanced).toBe(true);
    expect(tb.rows.find((r) => r.code === "2150")).toMatchObject({ balance: "0.00" });
    expect(tb.rows.find((r) => r.code === "1120")).toMatchObject({ balance: "-245.50" });
    claimId = c.id;

    const msg = await dbClient.db.execute(sql`UPDATE fin.expense_lines SET amount = 1 WHERE claim_id = ${c.id}`).then(() => "ok", (e) => e.cause?.message as string);
    expect(msg).toMatch(/CLAIM_LOCKED/);
  });

  it("blocks the same receipt file on a second claim", async () => {
    fake.enqueue(extraction());
    const again = await uploadReceipt(entity.id, { buffer: await testImage(21), originalname: "copy.jpg" }, claimant.actor);
    expect(again.duplicates[0]).toMatchObject({ kind: "EXACT", claimId, claimNumber: `EC-${code}-2026-000001` });
    const c = await createClaim(entity.id, { title: "Paper again", lines: [line(again.receipt.id, { justification: "honest" })] }, claimant.actor);
    await expect(submitClaim(c.id, claimant.actor)).rejects.toMatchObject({ code: "POLICY_VIOLATIONS" });
  });

  it("flags a re-photographed receipt: needs a justification and a Finance review", async () => {
    fake.enqueue(extraction({ merchant: null, total: null, receiptDate: null }));
    const reshot = await uploadReceipt(entity.id, { buffer: await testImage(21, { brightness: 12 }), originalname: "reshot.jpg" }, claimant.actor);
    expect(reshot.duplicates[0]?.kind).toBe("NEAR");

    const c = await createClaim(entity.id, { title: "Second paper order", lines: [line(reshot.receipt.id, { amount: "100.00", expenseDate: "2026-11-16" })] }, claimant.actor);
    await expect(submitClaim(c.id, claimant.actor)).rejects.toMatchObject({ code: "POLICY_VIOLATIONS" });

    // Add a justification to the same draft and resubmit.
    await updateClaim(c.id, { title: "Second paper order", lines: [line(reshot.receipt.id, { amount: "100.00", expenseDate: "2026-11-16", justification: "Second purchase at the same shop; same layout of receipt" })] }, claimant.actor);
    const { claim, policy } = await submitClaim(c.id, claimant.actor);
    expect(policy.hasFlags).toBe(true);
    expect((await decideClaim(claim.id, "APPROVE", undefined, holder.actor, fresh())).outcome).toBe("PENDING"); // finance review added
    expect((await decideClaim(claim.id, "APPROVE", undefined, fd.actor, fresh())).outcome).toBe("APPROVED");
  });

  it("refuses claims that would break a hard budget", async () => {
    const c = await createClaim(entity.id, { title: "Big paper order", lines: [line(null, { amount: "900.00", justification: "Supplier invoice to follow" })] }, claimant.actor);
    await expect(submitClaim(c.id, claimant.actor)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" }); // 1,000 − 245.50 − 100 = 654.50 left
  });

  it("claims against an approved spend request draw down its commitment", async () => {
    const sr = await createSpendRequest(entity.id, { title: "Trip to Kumasi", purpose: "Chapter visit", requestDate: "2026-11-10", lines: [{ description: "Bus fares", quantity: "1", unitCost: "600.00", accountId: acct["6700"], fundId: gen }] }, claimant.actor);
    await submitSpendRequest(sr.id, claimant.actor);
    await decideSpendRequest(sr.id, "APPROVE", undefined, holder.actor, fresh());

    const c = await createClaim(entity.id, { title: "Kumasi trip", spendRequestId: sr.id, lines: [line(null, { merchant: "VIP Bus", description: "Bus fares", amount: "600.00", accountId: acct["6700"], justification: "Bus tickets collected by driver" })] }, claimant.actor);
    await submitClaim(c.id, claimant.actor);
    await decideClaim(c.id, "APPROVE", undefined, holder.actor, fresh());
    await decideClaim(c.id, "APPROVE", undefined, fd.actor, fresh()); // receipt flag → finance review
    const [commitment] = await dbClient.db.select().from(Commitments).where(and(eq(Commitments.entityId, entity.id), eq(Commitments.accountId, acct["6700"])));
    expect(commitment).toMatchObject({ status: "CLOSED", consumed: "600.0000" });
  });

  it("serves uploads and claims over HTTP; AI being off doesn't stop uploads", async () => {
    setAiProvider({ name: "off", isConfigured: () => false, complete: async () => { throw new Error("unreachable"); } });
    const cookie = `access_token=${encodeData({ id: randomUUID(), constituentId: claimant.id, email: claimant.email, fullName: "C", roles: [], profiles: ["MEMBER"] }, { expiresIn: "1h" })}`;
    const up = await request(server)
      .post(`/api/v1/finance/receipts?entity=${code}`)
      .set("Cookie", cookie)
      .attach("file", await testImage(55), { filename: "receipt.jpg", contentType: "image/jpeg" })
      .expect(201);
    expect(up.body.data.receipt.extractionStatus).toBe("UNAVAILABLE");

    await request(server).post(`/api/v1/finance/receipts?entity=${code}`).set("Cookie", cookie).attach("file", Buffer.from("not an image"), { filename: "x.jpg", contentType: "image/jpeg" }).expect(400);

    const mine = await request(server).get(`/api/v1/finance/claims?entity=${code}`).set("Cookie", cookie).expect(200);
    expect(mine.body.data.length).toBeGreaterThan(0);
    const one = await request(server).get(`/api/v1/finance/claims/${claimId}?entity=${code}`).set("Cookie", cookie).expect(200);
    expect(one.body.data.status).toBe("PAID");

    const stranger = await person("stranger");
    const sc = `access_token=${encodeData({ id: randomUUID(), constituentId: stranger.id, email: stranger.email, fullName: "S", roles: [], profiles: ["MEMBER"] }, { expiresIn: "1h" })}`;
    await request(server).get(`/api/v1/finance/claims/${claimId}?entity=${code}`).set("Cookie", sc).expect(404);
    const [{ n }] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(Receipts).where(eq(Receipts.entityId, entity.id));
    expect(n).toBeGreaterThanOrEqual(4);
  });
});
