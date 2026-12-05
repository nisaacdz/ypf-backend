/**
 * Pure tests for the finance ledger: exact money maths, journal validation,
 * the fiscal calendar, the chart-of-accounts template and how sub-ledger
 * transactions are classified for posting.
 */
import { describe, it, expect } from "vitest";
import { compare, fromUnits, normalise, sum, toUnits } from "@/modules/finance/domain/money";
import { reverseLines, validateJournalLines, type AccountForValidation } from "@/modules/finance/domain/journal";
import { NPO_GHANA_COA, POSTING_ACCOUNTS } from "@/modules/finance/domain/coaTemplate";
import { fiscalYearPeriods } from "@/modules/finance/services/setup";
import { classifyTransaction, type SubledgerTransaction } from "@/modules/finance/services/revenueSync";

describe("money", () => {
  it("adds exactly, with no floating-point drift", () => {
    expect(sum(["0.1", "0.2"])).toBe("0.30");
    expect(sum(Array.from({ length: 1000 }, () => "0.01"))).toBe("10.00");
    expect(sum(["999999999999999.9999", "0.0001"])).toBe("1000000000000000.00");
  });

  it("normalises database numerics and compares", () => {
    expect(normalise("12.5000")).toBe("12.50");
    expect(normalise("0")).toBe("0.00");
    expect(normalise("3.1415")).toBe("3.1415");
    expect(compare("20000", "20000.00")).toBe(0);
    expect(compare("1999.99", "2000")).toBe(-1);
    expect(fromUnits(toUnits("-4.5"))).toBe("-4.50");
  });

  it("rejects malformed amounts", () => {
    expect(() => toUnits("1e3")).toThrow();
    expect(() => toUnits("12.34567")).toThrow();
    expect(() => toUnits("1,000")).toThrow();
  });
});

describe("journal validation", () => {
  const acct = (id: string, extra: Partial<AccountForValidation> = {}): AccountForValidation => ({
    id,
    code: id,
    name: `Account ${id}`,
    postable: true,
    active: true,
    isControl: false,
    requiredDims: [],
    ...extra,
  });
  const accounts = new Map([
    ["bank", acct("bank")],
    ["rent", acct("rent", { requiredDims: ["fund"] })],
    ["header", acct("header", { postable: false })],
    ["old", acct("old", { active: false })],
    ["ap", acct("ap", { isControl: true })],
  ]);

  it("accepts a balanced entry", () => {
    const r = validateJournalLines(
      [
        { accountId: "rent", debit: "1500.00", fundId: "f1" },
        { accountId: "bank", credit: "1500" },
      ],
      accounts,
    );
    expect(r).toEqual({ problems: [], totalDebit: "1500.00", totalCredit: "1500.00" });
  });

  it("reports unbalanced, one-sided and zero entries", () => {
    expect(validateJournalLines([{ accountId: "bank", debit: "10" }, { accountId: "bank", credit: "9.99" }], accounts).problems[0].message).toMatch(/must be equal/);
    expect(validateJournalLines([{ accountId: "bank", debit: "10", credit: "10" }, { accountId: "bank", credit: "10" }], accounts).problems[0]).toMatchObject({ line: 1 });
    expect(validateJournalLines([{ accountId: "bank", debit: "10" }], accounts).problems[0].message).toMatch(/at least two/);
    expect(validateJournalLines([{ accountId: "bank", debit: "-5" }, { accountId: "bank", credit: "5" }], accounts).problems[0].message).toMatch(/negative/);
  });

  it("enforces postable, active, control-account and dimension rules", () => {
    const msgs = (lines: Parameters<typeof validateJournalLines>[0], opts = {}) =>
      validateJournalLines(lines, accounts, opts).problems.map((p) => p.message).join(" | ");
    expect(msgs([{ accountId: "header", debit: "1" }, { accountId: "bank", credit: "1" }])).toMatch(/heading/);
    expect(msgs([{ accountId: "old", debit: "1" }, { accountId: "bank", credit: "1" }])).toMatch(/inactive/);
    expect(msgs([{ accountId: "ap", debit: "1" }, { accountId: "bank", credit: "1" }])).toMatch(/control account/);
    expect(msgs([{ accountId: "ap", debit: "1" }, { accountId: "bank", credit: "1" }], { allowControlAccounts: true })).toBe("");
    expect(msgs([{ accountId: "rent", debit: "1" }, { accountId: "bank", credit: "1" }])).toMatch(/needs a fund/);
    expect(msgs([{ accountId: "missing", debit: "1" }, { accountId: "bank", credit: "1" }])).toMatch(/Unknown account/);
  });

  it("reversal swaps every line", () => {
    expect(reverseLines([{ debit: "5.00", credit: "0.00" }, { debit: "0.00", credit: "5.00" }])).toEqual([
      { debit: "0.00", credit: "5.00" },
      { debit: "5.00", credit: "0.00" },
    ]);
  });
});

describe("fiscal calendar", () => {
  it("builds 12 monthly periods for a January–December year", () => {
    const fy = fiscalYearPeriods(2027, 1);
    expect(fy.startDate).toBe("2027-01-01");
    expect(fy.endDate).toBe("2027-12-31");
    expect(fy.periods).toHaveLength(12);
    expect(fy.periods[1]).toEqual({ periodNo: 2, startDate: "2027-02-01", endDate: "2027-02-28" });
  });

  it("handles leap years and July–June years", () => {
    expect(fiscalYearPeriods(2028, 1).periods[1].endDate).toBe("2028-02-29");
    const jul = fiscalYearPeriods(2027, 7);
    expect(jul.startDate).toBe("2026-07-01");
    expect(jul.endDate).toBe("2027-06-30");
  });
});

describe("chart of accounts template", () => {
  it("has unique codes, valid parents and every posting account", () => {
    const codes = NPO_GHANA_COA.map((a) => a.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const a of NPO_GHANA_COA) {
      if (a.parent) expect(codes).toContain(a.parent);
      if (a.parent) expect(NPO_GHANA_COA.find((p) => p.code === a.parent)!.type).toBe(a.type);
    }
    for (const code of Object.values(POSTING_ACCOUNTS)) {
      const a = NPO_GHANA_COA.find((x) => x.code === code);
      expect(a?.postable ?? true).toBe(true);
    }
    // Every revenue and expense account must carry a fund (donor-restriction reporting).
    for (const a of NPO_GHANA_COA.filter((x) => (x.type === "REVENUE" || x.type === "EXPENSE") && x.postable !== false)) {
      expect(a.requiredDims).toContain("fund");
    }
  });
});

describe("revenue posting rules", () => {
  const base: SubledgerTransaction = {
    id: "t1",
    amount: "100.00",
    currency: "GHS",
    status: "COMPLETED",
    provider: "PAYSTACK",
    method: "MOBILE_MONEY",
    completedAt: new Date("2026-11-19T10:00:00Z"),
    donationId: null,
    projectId: null,
    eventId: null,
    purpose: null,
    duesPaymentId: null,
    chapterId: null,
    orderPaymentId: null,
  };

  it("general donation → Paystack clearing / unrestricted donations, general fund", () => {
    expect(classifyTransaction({ ...base, donationId: "d1" })).toMatchObject({
      debitAccountCode: "1105",
      creditAccountCode: "4100",
      fundCode: "GEN",
    });
  });

  it("project or cause gifts are restricted", () => {
    expect(classifyTransaction({ ...base, donationId: "d1", projectId: "p1" })).toMatchObject({
      creditAccountCode: "4110",
      fundCode: "PROJ",
      dims: { projectId: "p1" },
    });
    expect(classifyTransaction({ ...base, donationId: "d1", purpose: "EDUCATION" })).toMatchObject({
      creditAccountCode: "4110",
      description: "Cause: EDUCATION",
    });
  });

  it("manual receipts go to cash, MoMo or bank by method", () => {
    const manual = { ...base, provider: "MANUAL", donationId: "d1" };
    expect(classifyTransaction({ ...manual, method: "CASH" })).toMatchObject({ debitAccountCode: "1102" });
    expect(classifyTransaction({ ...manual, method: "MOBILE_MONEY" })).toMatchObject({ debitAccountCode: "1120" });
    expect(classifyTransaction({ ...manual, method: "BANK_TRANSFER" })).toMatchObject({ debitAccountCode: "1110" });
  });

  it("dues carry the chapter; shop sales post to sales; unlinked ones become exceptions", () => {
    expect(classifyTransaction({ ...base, duesPaymentId: "x", chapterId: "c1" })).toMatchObject({ creditAccountCode: "4200", dims: { chapterId: "c1" } });
    expect(classifyTransaction({ ...base, orderPaymentId: "o1" })).toMatchObject({ creditAccountCode: "4300" });
    expect(classifyTransaction(base)).toHaveProperty("exception");
  });
});
