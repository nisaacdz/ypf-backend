/**
 * Money paid by hand: dues, donations and in-person shop sales get receipt
 * numbers, reach the website's records (dues, donations) and the ledger once
 * (the revenue sync doesn't post them again), and can be voided by someone
 * else with step-up.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { systemActor, type Actor } from "@/modules/core/public";
import { Accounts, JournalEntries } from "@/modules/finance/db/schema";
import { getJournal } from "@/modules/finance/services/journals";
import { setupLedger, setSetting, SettingKeys, type EntityRow } from "@/modules/finance/services/setup";
import { syncRevenue, TX_SOURCE } from "@/modules/finance/services/revenueSync";
import { accountBalance } from "@/modules/finance/services/bank";
import { listDonations, listDues, listSales, recordDonation, recordDues, recordSale, voidIncome } from "@/modules/finance/services/income";
import { generateTestProject } from "../factories";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });
const stale = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date(Date.now() - 3600_000) });

async function person(label: string) {
  const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Inc", lastName: label, email: `inc-${label}-${randomUUID().slice(0, 8)}@ypf.test` }).returning();
  return { id: c.id, actor: { type: "USER", constituentId: c.id } as Actor };
}

describe("money paid by hand", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let memberId: string;
  let projectId: string;
  let sku: string;
  let treasurer: Awaited<ReturnType<typeof person>>;
  let accountant: Awaited<ReturnType<typeof person>>;
  const code = `I${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "E")}`;
  const sys = systemActor("test");
  const ref = (s: string) => `${code}-${s}`;

  beforeAll(async () => {
    entity = (await setupLedger({ years: [2026], actor: sys, entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    [treasurer, accountant] = await Promise.all([person("treasurer"), person("accountant")]);
    const m = await person("member");
    [{ id: memberId }] = await dbClient.db.insert(schema.Members).values({ constituentId: m.id, startedAt: new Date("2025-01-01") }).returning();
    await dbClient.db.insert(schema.Dues).values({ amount: "50.00", currency: "GHS", periodStart: new Date("2026-02-01T00:00:00Z"), periodEnd: new Date("2026-02-28T00:00:00Z"), chapterId: null });
    [{ id: projectId }] = await dbClient.db.insert(schema.Projects).values(generateTestProject()).returning();
    sku = `TS-${code}`;
    await dbClient.db.insert(schema.Products).values({ name: "YPF T-shirt", sku, price: "80.00", attributes: { sizes: ["M", "L"] } });
  });

  it("dues: receipt, the member's record, posted once, no second payment for the month", async () => {
    await expect(recordDues(entity.id, { memberId, channel: "MOMO", reference: ref("MP1"), date: "2026-02-01" }, treasurer.actor, stale())).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    await expect(recordDues(entity.id, { memberId, channel: "BANK", reference: "x", date: "2026-02-01" }, treasurer.actor, fresh())).rejects.toMatchObject({ code: "REFERENCE_REQUIRED" });
    await expect(recordDues(entity.id, { memberId, channel: "PAYSTACK", reference: ref("P"), date: "2026-02-01" }, treasurer.actor, fresh())).rejects.toMatchObject({ statusCode: 422 });
    const d = await recordDues(entity.id, { memberId, channel: "MOMO", reference: ref("MP1"), date: "2026-02-01", note: "Paid at the meeting" }, treasurer.actor, fresh());
    expect(d).toMatchObject({ memberId, amount: "50.00", channel: "MOMO", status: "PAID", source: "MANUAL", recordedBy: treasurer.id, period: "2026-02" });
    expect(d.receiptNo).toMatch(new RegExp(`^RC-${code}-2026-\\d{6}$`));
    await expect(recordDues(entity.id, { memberId, channel: "CASH", reference: "", date: "2026-02-01" }, treasurer.actor, fresh())).rejects.toMatchObject({ code: "ALREADY_PAID" });

    // The sync sees the website record already posted and leaves it.
    await setSetting(entity.id, SettingKeys.REVENUE_SYNC_START, "2026-01-01", sys, "test go-live");
    await syncRevenue(entity.id);
    const [rec] = await dbClient.db.select().from(schema.FinancialTransactions).where(eq(schema.FinancialTransactions.externalRef, `finance:${d.receiptNo}`));
    expect(await dbClient.db.select().from(JournalEntries).where(and(eq(JournalEntries.sourceType, TX_SOURCE), eq(JournalEntries.sourceId, rec.id)))).toHaveLength(1);
    expect(await accountBalance(dbClient.db, acct["1120"])).toBe("50.00");
  });

  it("donations and in-person sales: accounts by channel, restricted when for a programme, duplicates refused", async () => {
    const g = await recordDonation(entity.id, { donorType: "ORGANISATION", donorName: "Rotary Club", amount: "500", projectId, channel: "CHEQUE", reference: ref("CHQ1"), date: "2026-02-03" }, treasurer.actor, fresh());
    expect(g).toMatchObject({ donorName: "Rotary Club", donorType: "ORGANISATION", amount: "500.00", projectId, status: "RECEIVED", source: "MANUAL" });
    await expect(recordDonation(entity.id, { donorType: "INDIVIDUAL", donorName: "Ama", amount: "5", projectId: null, channel: "CHEQUE", reference: ref("chq1"), date: "2026-02-03" }, treasurer.actor, fresh())).rejects.toMatchObject({ code: "DUPLICATE_REFERENCE" });
    const [r] = await dbClient.db.select().from(schema.FinancialTransactions).where(eq(schema.FinancialTransactions.externalRef, `finance:${g.receiptNo}`));
    expect(r.externalProvider).toBe("MANUAL");

    const s = await recordSale(entity.id, { customerName: "", items: [{ sku, variant: "M", qty: 2 }], channel: "CASH", reference: "", date: "2026-02-04" }, treasurer.actor, fresh());
    expect(s).toMatchObject({ customerName: "Walk-in customer", total: "160.00", status: "FULFILLED", source: "MANUAL" });
    expect(s.items).toEqual([{ sku, name: "YPF T-shirt", variant: "M", qty: 2, unitPrice: "80.00", amount: "160.00" }]);
    // Cheque 500 + cash 160 wait to be banked.
    expect(await accountBalance(dbClient.db, acct["1102"])).toBe("660.00");
    expect((await listDonations(entity.id)).some((x) => x.id === g.id)).toBe(true);
    expect((await listSales(entity.id)).some((x) => x.id === s.id)).toBe(true);
  });

  it("voiding: someone else, step-up, the posting reversed, the dues no longer count", async () => {
    const d = (await listDues(entity.id)).find((x) => x.memberId === memberId && x.status === "PAID")!;
    await expect(voidIncome(entity.id, d.id, "Wrong member", treasurer.actor, fresh())).rejects.toMatchObject({ code: "SOD_VIOLATION" });
    await expect(voidIncome(entity.id, d.id, "Wrong member", accountant.actor, stale())).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    await expect(voidIncome(entity.id, randomUUID(), "Wrong member", accountant.actor, fresh())).rejects.toMatchObject({ code: "NOT_MANUAL" });
    await voidIncome(entity.id, d.id, "Wrong member", accountant.actor, fresh());
    const after = (await listDues(entity.id)).find((x) => x.id === d.id)!;
    expect(after).toMatchObject({ status: "VOIDED", voided: { by: accountant.id, comment: "Wrong member" } });
    expect(await accountBalance(dbClient.db, acct["1120"])).toBe("0.00");
    await expect(voidIncome(entity.id, d.id, "Again please", accountant.actor, fresh())).rejects.toMatchObject({ statusCode: 409 });
    // The month can be paid again now.
    const again = await recordDues(entity.id, { memberId, channel: "MOMO", reference: ref("MP2"), date: "2026-02-01" }, treasurer.actor, fresh());
    expect(again.status).toBe("PAID");
    const [tx] = await dbClient.db.select().from(schema.FinancialTransactions).where(eq(schema.FinancialTransactions.externalRef, `finance:${again.receiptNo}`));
    const [rec] = await dbClient.db.select().from(JournalEntries).where(eq(JournalEntries.sourceId, tx.id));
    expect((await getJournal(rec.id))!.lines.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ["1120", "50.00", "0.00"],
      ["4200", "0.00", "50.00"],
    ]);
  });
});
