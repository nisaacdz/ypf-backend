/**
 * Donor funds, grant receipts, budget moves (virements) and opening balances
 * against a real database.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { systemActor, type Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { FinanceRoles } from "@/modules/finance/public";
import { Accounts, BudgetLines, Budgets, FiscalYears, Funds, JournalEntries } from "@/modules/finance/db/schema";
import { getJournal, postSystemJournal } from "@/modules/finance/services/journals";
import { setupLedger, type EntityRow } from "@/modules/finance/services/setup";
import { createOpeningBalances, decideVirement, listVirements, recordGrantReceipt, requestVirement, saveFund } from "@/modules/finance/services/funding";
import { fundSummaries } from "@/modules/finance/services/statements";
import { generateTestProject } from "../factories";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });
const stale = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date(Date.now() - 3600_000) });

async function person(label: string) {
  const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Fund", lastName: label, email: `fund-${label}-${randomUUID().slice(0, 8)}@ypf.test` }).returning();
  return { id: c.id, actor: { type: "USER", constituentId: c.id } as Actor };
}

describe("funds, grants, budget moves, opening balances", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let gen: string;
  let projectId: string;
  let accountant: Awaited<ReturnType<typeof person>>;
  let director: Awaited<ReturnType<typeof person>>;
  const code = `F${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "D")}`;
  const sys = systemActor("test");

  beforeAll(async () => {
    entity = (await setupLedger({ years: [2026], actor: sys, entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    gen = (await dbClient.db.select().from(Funds).where(and(eq(Funds.entityId, entity.id), eq(Funds.code, "GEN"))))[0].id;
    [{ id: projectId }] = await dbClient.db.insert(schema.Projects).values(generateTestProject()).returning();
    [accountant, director] = await Promise.all([person("accountant"), person("director")]);
    await dbClient.db.insert(RoleAssignments).values([
      { constituentId: accountant.id, role: FinanceRoles.ACCOUNTANT, scopeType: "entity", scopeId: entity.id },
      { constituentId: director.id, role: FinanceRoles.DIRECTOR, scopeType: "entity", scopeId: entity.id },
    ]);
  });

  it("opening balances: one OPENING journal for approval, control accounts allowed, the difference to net assets", async () => {
    await expect(createOpeningBalances(entity.id, { date: "2026-01-01", lines: [{ accountId: acct["1110"], amount: "1,000" }] }, accountant.actor)).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      createOpeningBalances(entity.id, { date: "2026-01-01", lines: [{ accountId: acct["1110"], amount: "100.00" }], restricted: "200.00" }, accountant.actor),
    ).rejects.toMatchObject({ statusCode: 422 });
    const j = await createOpeningBalances(
      entity.id,
      {
        date: "2026-01-01",
        lines: [
          { accountId: acct["1110"], amount: "5000.00" },
          { accountId: acct["1230"], amount: "300.00" },
          { accountId: acct["2100"], amount: "800.00" },
          { accountId: acct["1120"], amount: "" },
        ],
        restricted: "1000.00",
      },
      accountant.actor,
    );
    expect(j).toMatchObject({ journalType: "OPENING", status: "PENDING_APPROVAL" });
    const full = (await getJournal(j.id))!;
    expect(full.lines.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ["1110", "5000.00", "0.00"],
      ["1230", "300.00", "0.00"],
      ["2100", "0.00", "800.00"],
      ["3200", "0.00", "1000.00"],
      ["3100", "0.00", "3500.00"],
    ]);
    await expect(createOpeningBalances(entity.id, { date: "2026-01-01", lines: [{ accountId: acct["1110"], amount: "1.00" }] }, accountant.actor)).rejects.toMatchObject({ code: "OPENING_EXISTS" });
    // Leave the books clean for the other tests.
    await dbClient.db.update(JournalEntries).set({ status: "CANCELLED" }).where(eq(JournalEntries.id, j.id));
  });

  it("donor funds and grant receipts: donor required, one posting per reference, step-up", async () => {
    await expect(saveFund(entity.id, null, { code: "UNI-26", name: "UNICEF 2026", restriction: "TEMP_PURPOSE" }, accountant.actor)).rejects.toMatchObject({ statusCode: 422 });
    const f = await saveFund(entity.id, null, { code: "uni-26", name: "UNICEF 2026", restriction: "TEMP_PURPOSE", donor: "UNICEF", projectId, pledged: "10000" }, accountant.actor);
    expect(f).toMatchObject({ code: "UNI-26", donor: "UNICEF", projectId });
    await expect(saveFund(entity.id, null, { code: "UNI-26", name: "Again", restriction: "UNRESTRICTED" }, accountant.actor)).rejects.toMatchObject({ statusCode: 409 });
    await expect(saveFund(entity.id, gen, { code: "GEN", name: "General fund", restriction: "TEMP_PURPOSE", donor: "x" }, accountant.actor)).rejects.toMatchObject({ statusCode: 409 });

    await expect(recordGrantReceipt(entity.id, f.id, { amount: "4000.00", date: "2026-02-01", into: "BANK", reference: "UNI-TR1" }, accountant.actor, stale())).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    const e = await recordGrantReceipt(entity.id, f.id, { amount: "4000.00", date: "2026-02-01", into: "BANK", reference: "UNI-TR1" }, accountant.actor, fresh());
    const j = (await getJournal(e.id))!;
    expect(j.lines.map((l) => [l.accountCode, l.debit, l.credit, l.fundId, l.projectId])).toEqual([
      ["1110", "4000.00", "0.00", null, null],
      ["4110", "0.00", "4000.00", f.id, projectId],
    ]);
    await expect(recordGrantReceipt(entity.id, f.id, { amount: "4000.00", date: "2026-02-01", into: "BANK", reference: "UNI-TR1" }, accountant.actor, fresh())).rejects.toMatchObject({ code: "ALREADY_RECORDED" });

    // Once money is in, the fund can't become unrestricted.
    await expect(saveFund(entity.id, f.id, { code: "UNI-26", name: "UNICEF 2026", restriction: "UNRESTRICTED" }, accountant.actor)).rejects.toMatchObject({ code: "FUND_IN_USE" });
    const renamed = await saveFund(entity.id, f.id, { code: "UNI-26", name: "UNICEF girls' clubs 2026", restriction: "TEMP_PURPOSE", donor: "UNICEF", projectId, pledged: "12000" }, accountant.actor);
    expect(renamed.pledged).toBe("12000.0000");

    // Spending on the programme comes out of the fund it pays for.
    await dbClient.db.transaction((tx) =>
      postSystemJournal(tx, { entityId: entity.id, postingDate: "2026-02-10", memo: "Club kits", source: { type: "test.fund", id: `${code}:kits` }, lines: [{ accountId: acct["5100"], debit: "1500.00", fundId: gen, projectId }, { accountId: acct["1110"], credit: "1500.00" }] }, sys),
    );
    const s = (await fundSummaries(entity.id)).find((x) => x.id === f.id)!;
    expect(s).toMatchObject({ donor: "UNICEF", pledged: "12000.00", received: "4000.00", spent: "1500.00", left: "2500.00" });
  });

  it("budget moves: only free money, someone else decides with step-up, both lines change, the budget stays locked otherwise", async () => {
    const [fy] = await dbClient.db.select().from(FiscalYears).where(and(eq(FiscalYears.entityId, entity.id), eq(FiscalYears.year, 2026)));
    const [b] = await dbClient.db.insert(Budgets).values({ entityId: entity.id, fiscalYearId: fy.id, name: "2026", version: 1, status: "DRAFT", controlLevel: "HARD" }).returning();
    const [from, to] = await dbClient.db
      .insert(BudgetLines)
      .values([
        { budgetId: b.id, accountId: acct["6400"], amount: "1200.00", phasing: Array(12).fill("100.00") },
        { budgetId: b.id, accountId: acct["6300"], amount: "600.00" },
      ])
      .returning();
    await dbClient.db.update(Budgets).set({ status: "APPROVED" }).where(eq(Budgets.id, b.id));
    await dbClient.db.transaction((tx) =>
      postSystemJournal(tx, { entityId: entity.id, postingDate: "2026-03-01", memo: "Internet", source: { type: "test.fund", id: `${code}:net` }, lines: [{ accountId: acct["6400"], debit: "400.00", fundId: gen }, { accountId: acct["1110"], credit: "400.00" }] }, sys),
    );

    await expect(requestVirement(entity.id, { budgetId: b.id, fromLineId: from.id, toLineId: to.id, amount: "900.00", reason: "Printer toner" }, accountant.actor)).rejects.toMatchObject({ code: "NOT_ENOUGH_FREE" });
    await expect(requestVirement(entity.id, { budgetId: b.id, fromLineId: from.id, toLineId: from.id, amount: "1.00", reason: "Printer toner" }, accountant.actor)).rejects.toMatchObject({ statusCode: 422 });
    const v = await requestVirement(entity.id, { budgetId: b.id, fromLineId: from.id, toLineId: to.id, amount: "300.00", reason: "Printer toner for the year" }, accountant.actor);
    expect(v).toMatchObject({ status: "PENDING", amount: "300.00", fromLabel: "Communication and internet · General" });

    await expect(decideVirement(entity.id, v.id, "APPROVE", "", accountant.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    await expect(decideVirement(entity.id, v.id, "APPROVE", "", director.actor, stale())).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    const done = await decideVirement(entity.id, v.id, "APPROVE", "Fine", director.actor, fresh());
    expect(done).toMatchObject({ status: "APPROVED", decidedBy: director.id });
    const lines = await dbClient.db.select().from(BudgetLines).where(eq(BudgetLines.budgetId, b.id));
    const f2 = lines.find((l) => l.id === from.id)!;
    expect([f2.amount, lines.find((l) => l.id === to.id)!.amount]).toEqual(["900.0000", "900.0000"]);
    const phased = f2.phasing!.reduce((a, m) => a + Number(m), 0);
    expect(phased).toBeCloseTo(900, 2);
    await expect(decideVirement(entity.id, v.id, "APPROVE", "", director.actor, fresh())).rejects.toMatchObject({ statusCode: 409 });

    // Outside an approved move the approved budget can't be edited.
    await expect(dbClient.db.update(BudgetLines).set({ amount: "1.00" }).where(eq(BudgetLines.id, to.id))).rejects.toThrow();

    const r = await requestVirement(entity.id, { budgetId: b.id, fromLineId: to.id, toLineId: from.id, amount: "50.00", reason: "Changed my mind" }, accountant.actor);
    await expect(decideVirement(entity.id, r.id, "REJECT", "", director.actor, fresh())).rejects.toMatchObject({ statusCode: 422 });
    expect(await decideVirement(entity.id, r.id, "REJECT", "Not needed", director.actor, fresh())).toMatchObject({ status: "REJECTED", comment: "Not needed" });
    expect((await listVirements(entity.id, b.id)).map((x) => x.status)).toEqual(["REJECTED", "APPROVED"]);
  });
});
