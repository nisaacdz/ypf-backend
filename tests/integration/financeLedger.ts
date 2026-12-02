/**
 * The finance ledger against a real database: setup, DB integrity guards,
 * manual journals through the approval workflow, reversals, period
 * closing, trial balance, revenue sync and the HTTP API.
 *
 * Each run uses its own throwaway legal entity, so hard-closing periods here
 * never affects other tests.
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
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { activatePolicy, createPolicyDraft } from "@/modules/core/workflow/policies";
import { DEFAULT_MANUAL_JOURNAL_POLICY, FinanceRoles, FinanceWorkflows } from "@/modules/finance/public";
import { Accounts, FiscalPeriods, Funds, JournalEntries, JournalLines, PostingExceptions } from "@/modules/finance/db/schema";
import {
  cancelDraft,
  createDraft,
  decideJournal,
  getJournal,
  reverseJournal,
  submitDraft,
  updateDraft,
} from "@/modules/finance/services/journals";
import { closePeriod, reopenPeriod } from "@/modules/finance/services/periods";
import { generalLedger, trialBalance } from "@/modules/finance/services/reports";
import { syncRevenue, TX_SOURCE } from "@/modules/finance/services/revenueSync";
import { setSetting, setupLedger, SettingKeys, type EntityRow } from "@/modules/finance/services/setup";

const SYSTEM = systemActor("finance-tests");
const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });

async function person(label: string) {
  const [c] = await dbClient.db
    .insert(schema.Constituents)
    .values({ firstName: "Fin", lastName: label, email: `fin-${label}-${randomUUID().slice(0, 8)}@ypf.test` })
    .returning();
  return { id: c.id, email: c.email ?? "", actor: { type: "USER", constituentId: c.id } as Actor };
}

async function pgError(q: ReturnType<typeof sql>): Promise<string> {
  try {
    await dbClient.db.execute(q);
    return "no error";
  } catch (e) {
    return (e as { cause?: { message?: string } }).cause?.message ?? String(e);
  }
}

describe("finance ledger", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let fundGen: string;
  let fundProj: string;
  let accountant: Awaited<ReturnType<typeof person>>;
  let director: Awaited<ReturnType<typeof person>>;
  let adminA: Awaited<ReturnType<typeof person>>;
  let adminB: Awaited<ReturnType<typeof person>>;

  const code = `T${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "X")}`;

  beforeAll(async () => {
    const result = await setupLedger({
      years: [2026, 2027],
      actor: SYSTEM,
      entity: { code, name: `Test entity ${code}`, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 },
    });
    entity = result.entity;
    const accounts = await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id));
    acct = Object.fromEntries(accounts.map((a) => [a.code, a.id]));
    const funds = await dbClient.db.select().from(Funds).where(eq(Funds.entityId, entity.id));
    fundGen = funds.find((f) => f.code === "GEN")!.id;
    fundProj = funds.find((f) => f.code === "PROJ")!.id;

    [accountant, director, adminA, adminB] = await Promise.all(["accountant", "director", "adminA", "adminB"].map(person));
    await dbClient.db.insert(RoleAssignments).values([
      { constituentId: accountant.id, role: FinanceRoles.ACCOUNTANT, scopeType: "entity", scopeId: entity.id },
      { constituentId: director.id, role: FinanceRoles.DIRECTOR, scopeType: "entity", scopeId: entity.id },
    ]);

    // Approval policy for manual journals (needs two different people). Only one can be active.
    const [{ n }] = await dbClient.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM core.approval_policies WHERE doc_type = ${FinanceWorkflows.MANUAL_JOURNAL} AND status = 'ACTIVE'`,
    );
    if (n === 0) {
      const draft = await createPolicyDraft({ docType: FinanceWorkflows.MANUAL_JOURNAL, rules: DEFAULT_MANUAL_JOURNAL_POLICY }, adminA.actor);
      await activatePolicy(draft.id, adminB.actor);
    }
  });

  it("setup is idempotent and creates 24 periods, the CoA and two funds", async () => {
    const again = await setupLedger({ years: [2026, 2027], actor: SYSTEM, entity: { code, name: "x", country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } });
    expect(again.accountsAndFundsCreated).toBe(0);
    const [{ n }] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(FiscalPeriods).where(eq(FiscalPeriods.entityId, entity.id));
    expect(n).toBe(24);
    expect(acct["4100"]).toBeDefined();
    expect(fundProj).toBeDefined();
  });

  const rentLines = (amount = "1500.00") => [
    { accountId: acct["6200"], debit: amount, fundId: fundGen, description: "November rent" },
    { accountId: acct["1110"], credit: amount, description: "Paid from CBG" },
  ];

  it("database refuses unbalanced or invalid postings", async () => {
    const [e] = await dbClient.db
      .insert(JournalEntries)
      .values({ entityId: entity.id, journalType: "MANUAL", postingDate: "2026-11-10", memo: "raw", currency: "GHS" })
      .returning();
    await dbClient.db.insert(JournalLines).values([
      { entryId: e.id, lineNo: 1, accountId: acct["6200"], debit: "10", fundId: fundGen },
      { entryId: e.id, lineNo: 2, accountId: acct["1110"], credit: "9" },
    ]);
    expect(await pgError(sql`UPDATE fin.journal_entries SET status = 'POSTED', number = ${"X-" + randomUUID()}, posted_at = now() WHERE id = ${e.id}`)).toMatch(/UNBALANCED_ENTRY/);
    expect(await pgError(sql`INSERT INTO fin.journal_lines (entry_id, line_no, account_id, debit, credit) VALUES (${e.id}, 3, ${acct["1110"]}, 5, 5)`)).toMatch(/one_side/);
    await dbClient.db.update(JournalLines).set({ credit: "10" }).where(and(eq(JournalLines.entryId, e.id), eq(JournalLines.lineNo, 2)));
    await dbClient.db.insert(JournalLines).values({ entryId: e.id, lineNo: 3, accountId: acct["1100"], debit: "1" });
    await dbClient.db.insert(JournalLines).values({ entryId: e.id, lineNo: 4, accountId: acct["1110"], credit: "1" });
    expect(await pgError(sql`UPDATE fin.journal_entries SET status = 'POSTED', number = ${"X-" + randomUUID()}, posted_at = now() WHERE id = ${e.id}`)).toMatch(/INVALID_ACCOUNT/); // 1100 is a header
    expect(await pgError(sql`INSERT INTO fin.journal_entries (entity_id, journal_type, posting_date, memo, currency, status) VALUES (${entity.id}, 'MANUAL', '2026-11-10', 'x', 'GHS', 'POSTED')`)).toMatch(/MUST_START_AS_DRAFT/);
  });

  let postedId: string;

  it("manual journal: draft → submit → approved by someone else → posted with a gap-free number", async () => {
    const draft = await createDraft({ entityId: entity.id, postingDate: "2026-11-10", memo: "November office rent", lines: rentLines() }, accountant.actor);
    expect(draft.status).toBe("DRAFT");
    await expect(createDraft({ entityId: entity.id, postingDate: "2026-11-10", memo: "bad", lines: [{ accountId: acct["6200"], debit: "1" }, { accountId: acct["1110"], credit: "1" }] }, accountant.actor)).rejects.toMatchObject({ code: "INVALID_JOURNAL" });

    const pending = await submitDraft(draft.id, accountant.actor);
    expect(pending.status).toBe("PENDING_APPROVAL");

    await expect(decideJournal(draft.id, "APPROVE", undefined, accountant.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    const { entry, outcome } = await decideJournal(draft.id, "APPROVE", "ok", director.actor, fresh());
    expect(outcome).toBe("APPROVED");
    expect(entry.status).toBe("POSTED");
    expect(entry.number).toBe(`JE-${code}-2026-000001`);
    postedId = entry.id;
  });

  it("posted journals can never be edited or deleted", async () => {
    expect(await pgError(sql`UPDATE fin.journal_entries SET memo = 'edited' WHERE id = ${postedId}`)).toMatch(/POSTED_ENTRY_IMMUTABLE/);
    expect(await pgError(sql`UPDATE fin.journal_lines SET debit = 1 WHERE entry_id = ${postedId}`)).toMatch(/POSTED_ENTRY_IMMUTABLE/);
    expect(await pgError(sql`DELETE FROM fin.journal_lines WHERE entry_id = ${postedId}`)).toMatch(/POSTED_ENTRY_IMMUTABLE/);
    expect(await pgError(sql`DELETE FROM fin.journal_entries WHERE id = ${postedId}`)).toMatch(/POSTED_ENTRY_IMMUTABLE/);
    expect(await pgError(sql`TRUNCATE fin.journal_lines`)).toMatch(/not allowed/);
  });

  it("edits after submission invalidate the approval; returned journals go back to draft", async () => {
    const d = await createDraft({ entityId: entity.id, postingDate: "2026-11-11", memo: "Internet bill", lines: rentLines("300.00") }, accountant.actor);
    await submitDraft(d.id, accountant.actor);
    // Someone changes a line behind the workflow's back.
    await dbClient.db.update(JournalLines).set({ debit: "3000.00" }).where(and(eq(JournalLines.entryId, d.id), eq(JournalLines.lineNo, 1)));
    await expect(decideJournal(d.id, "APPROVE", undefined, director.actor, fresh())).resolves.toMatchObject({ outcome: "INVALIDATED", entry: { status: "DRAFT" } });

    await updateDraft(d.id, { postingDate: "2026-11-11", memo: "Internet bill", lines: rentLines("300.00") }, accountant.actor);
    await submitDraft(d.id, accountant.actor);
    const returned = await decideJournal(d.id, "RETURN", "attach the invoice", director.actor, fresh());
    expect(returned).toMatchObject({ outcome: "RETURNED", entry: { status: "DRAFT" } });
    expect((await cancelDraft(d.id, "duplicate", accountant.actor)).status).toBe("CANCELLED");
  });

  it("reversal posts the mirror entry and marks the original, once", async () => {
    const { original, reversal } = await reverseJournal(postedId, { postingDate: "2026-11-12", reason: "wrong month" }, director.actor);
    expect(original.reversedById).toBe(reversal.id);
    expect(reversal.number).toBe(`JE-${code}-2026-000002`);
    const r = await getJournal(reversal.id);
    expect(r!.lines.map((l) => [l.debit, l.credit])).toEqual([
      ["0.00", "1500.00"],
      ["1500.00", "0.00"],
    ]);
    await expect(reverseJournal(postedId, { postingDate: "2026-11-12", reason: "again" }, director.actor)).rejects.toMatchObject({ code: "ALREADY_REVERSED" });
  });

  it("trial balance always balances and nets reversals to zero", async () => {
    const tb = await trialBalance({ entityId: entity.id, to: "2026-12-31" });
    expect(tb.balanced).toBe(true);
    const rent = tb.rows.find((r) => r.code === "6200")!;
    expect(rent).toMatchObject({ debit: "1500.00", credit: "1500.00", balance: "0.00" });
    const gl = await generalLedger({ entityId: entity.id, accountId: acct["6200"], from: "2026-11-01", to: "2026-11-30" });
    expect(gl).toMatchObject({ openingBalance: "0.00", closingBalance: "0.00" });
    expect(gl.lines.map((l) => l.balance)).toEqual(["1500.00", "0.00"]);
  });

  it("closing periods: soft close limits posting, hard close is final", async () => {
    const [oct] = await dbClient.db.select().from(FiscalPeriods).where(and(eq(FiscalPeriods.entityId, entity.id), eq(FiscalPeriods.startDate, "2026-10-01")));
    // Earlier periods must close for good first.
    await expect(closePeriod(oct.id, "HARD", director.actor)).rejects.toMatchObject({ code: "EARLIER_PERIODS_OPEN" });

    await closePeriod(oct.id, "SOFT", director.actor);
    const d = await createDraft({ entityId: entity.id, postingDate: "2026-10-15", memo: "Late October bill", lines: rentLines("50.00") }, accountant.actor);
    await submitDraft(d.id, accountant.actor);
    // The Finance Director holds finance.period.post_soft_closed, so the approval posts.
    expect((await decideJournal(d.id, "APPROVE", undefined, director.actor, fresh())).entry.status).toBe("POSTED");

    await reopenPeriod(oct.id, "correction", director.actor);
    // Close Jan–Oct for good, in order.
    const periods = await dbClient.db.select().from(FiscalPeriods).where(and(eq(FiscalPeriods.entityId, entity.id), sql`start_date <= '2026-10-01'`)).orderBy(FiscalPeriods.startDate);
    for (const p of periods) await closePeriod(p.id, "HARD", director.actor);
    await expect(reopenPeriod(oct.id, "oops", director.actor)).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    expect(await pgError(sql`UPDATE fin.fiscal_periods SET status = 'OPEN' WHERE id = ${oct.id}`)).toMatch(/PERIOD_CLOSED/);

    const late = await createDraft({ entityId: entity.id, postingDate: "2026-10-20", memo: "Too late", lines: rentLines("10.00") }, accountant.actor);
    await expect(submitDraft(late.id, accountant.actor)).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  });

  it("revenue sync posts donations and dues once, reverses refunds, and flags what it can't post", async () => {
    const start = "2026-11-01";
    expect((await syncRevenue(entity.id)).configured).toBe(false); // nothing until a go-live date is set
    await setSetting(entity.id, SettingKeys.REVENUE_SYNC_START, start, director.actor, "go-live");

    const at = new Date("2026-11-18T09:30:00Z");
    const tx = async (values: Partial<typeof schema.FinancialTransactions.$inferInsert>) => {
      const [t] = await dbClient.db
        .insert(schema.FinancialTransactions)
        .values({ amount: "100.00", currency: "GHS", externalProvider: "PAYSTACK", status: "COMPLETED", createdAt: at, updatedAt: at, ...values })
        .returning();
      return t;
    };
    const gift = await tx({ amount: "250.00" });
    await dbClient.db.insert(schema.Donations).values({ transactionId: gift.id });
    const cash = await tx({ amount: "40.00", externalProvider: "MANUAL", paymentMethod: "CASH" });
    await dbClient.db.insert(schema.Donations).values({ transactionId: cash.id, purpose: "EDUCATION" });
    const refunded = await tx({ amount: "75.00", status: "REFUNDED" });
    await dbClient.db.insert(schema.Donations).values({ transactionId: refunded.id });
    const usd = await tx({ amount: "10.00", currency: "USD" });
    await dbClient.db.insert(schema.Donations).values({ transactionId: usd.id });
    const orphan = await tx({ amount: "5.00" });
    const tooEarly = await tx({ amount: "999.00", updatedAt: new Date("2026-10-15T00:00:00Z") });
    await dbClient.db.insert(schema.Donations).values({ transactionId: tooEarly.id });

    const first = await syncRevenue(entity.id);
    expect(first.configured).toBe(true);
    const again = await syncRevenue(entity.id);
    expect(again.posted).toBe(0); // idempotent

    const bySource = async (id: string) =>
      dbClient.db.select().from(JournalEntries).where(and(eq(JournalEntries.sourceType, TX_SOURCE), eq(JournalEntries.sourceId, id)));

    const [giftJe] = await bySource(gift.id);
    expect(giftJe).toMatchObject({ status: "POSTED", journalType: "SYSTEM", postingDate: "2026-11-18", entityId: entity.id });
    const giftLines = (await getJournal(giftJe.id))!.lines;
    expect(giftLines.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ["1105", "250.00", "0.00"],
      ["4100", "0.00", "250.00"],
    ]);
    expect(giftLines.every((l) => l.fundId === fundGen)).toBe(true);

    const cashLines = (await getJournal((await bySource(cash.id))[0].id))!.lines;
    expect(cashLines.map((l) => l.accountCode)).toEqual(["1101", "4110"]);
    expect(cashLines[1].fundId).toBe(fundProj);

    const refundEntries = await bySource(refunded.id);
    expect(refundEntries.map((e) => e.journalType).sort()).toEqual(["REVERSAL", "SYSTEM"]);

    expect(await bySource(usd.id)).toHaveLength(0);
    expect(await bySource(orphan.id)).toHaveLength(0);
    expect(await bySource(tooEarly.id)).toHaveLength(0);
    const exceptions = await dbClient.db.select().from(PostingExceptions).where(sql`source_id IN (${usd.id}, ${orphan.id})`);
    expect(exceptions.map((e) => e.reason).join(" | ")).toMatch(/USD.*|isn't linked/);

    const tb = await trialBalance({ entityId: entity.id, to: "2026-12-31" });
    expect(tb.balanced).toBe(true);
  });

  it("serves the API to an MFA-verified Finance Director and refuses others", async () => {
    const s = await createSession({ constituentId: director.id, userId: randomUUID() });
    await dbClient.db.transaction((t) => markMfaVerified(t, s.id, "TOTP"));
    const cookie = `access_token=${encodeData({ id: randomUUID(), constituentId: director.id, email: director.email, fullName: "FD", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
    const aal1 = await createSession({ constituentId: director.id, userId: randomUUID() });
    const aal1Cookie = `access_token=${encodeData({ id: randomUUID(), constituentId: director.id, email: director.email, fullName: "FD", roles: [], profiles: ["MEMBER"], sid: aal1.id }, { expiresIn: "1h" })}`;

    const noMfa = await request(server).get(`/api/v1/finance/accounts?entity=${code}`).set("Cookie", aal1Cookie).expect(403);
    expect(noMfa.body.code).toBe("MFA_REQUIRED");

    const accounts = await request(server).get(`/api/v1/finance/accounts?entity=${code}`).set("Cookie", cookie).expect(200);
    expect(accounts.body.data.length).toBeGreaterThan(40);
    await request(server).get("/api/v1/finance/accounts?entity=GH").set("Cookie", cookie).expect((r) => expect([403, 404]).toContain(r.status)); // other entity: no grant / not set up

    const tb = await request(server).get(`/api/v1/finance/reports/trial-balance?entity=${code}&to=2026-12-31`).set("Cookie", cookie).expect(200);
    expect(tb.body.data.balanced).toBe(true);

    const created = await request(server)
      .post(`/api/v1/finance/journals?entity=${code}`)
      .set("Cookie", cookie)
      .set("Idempotency-Key", `je-${randomUUID()}`)
      .send({ postingDate: "2026-11-20", memo: "Bank charges November", lines: [{ accountId: acct["6500"], debit: "12.50", fundId: fundGen }, { accountId: acct["1110"], credit: "12.50" }] })
      .expect(201);
    expect(created.body.data).toMatchObject({ status: "DRAFT", totalDebit: "12.50" });

    const bad = await request(server)
      .post(`/api/v1/finance/journals?entity=${code}`)
      .set("Cookie", cookie)
      .set("Idempotency-Key", `je-${randomUUID()}`)
      .send({ postingDate: "2026-11-20", memo: "Unbalanced", lines: [{ accountId: acct["6500"], debit: "12.50", fundId: fundGen }, { accountId: acct["1110"], credit: "12.00" }] })
      .expect(422);
    expect(bad.body.code).toBe("INVALID_JOURNAL");
  });
});
