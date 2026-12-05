/**
 * Reports against a real database: statements that balance and split income
 * and spending by donor restriction, cash flow, the monthly trend, the
 * withholding tax report, fund summaries, programme spending and the
 * dashboard, plus the HTTP routes.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { systemActor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { FinanceRoles } from "@/modules/finance/public";
import { Accounts, Funds } from "@/modules/finance/db/schema";
import { postSystemJournal } from "@/modules/finance/services/journals";
import { setupLedger, type EntityRow } from "@/modules/finance/services/setup";
import { dashboard, fundSummaries, monthlySummary, monthlyTrend, programmeSpending, statements, taxReport } from "@/modules/finance/services/statements";
import { generateTestProject } from "../factories";

describe("finance reports", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let gen: string;
  let edu: string;
  let projectId: string;
  const code = `R${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "C")}`;
  const sys = systemActor("test");
  let n = 0;
  const postJ = (postingDate: string, memo: string, lines: Parameters<typeof postSystemJournal>[1]["lines"]) =>
    dbClient.db.transaction((tx) => postSystemJournal(tx, { entityId: entity.id, postingDate, memo, source: { type: "test.report", id: `${code}:${++n}` }, lines }, sys));

  beforeAll(async () => {
    entity = (await setupLedger({ years: [2026], actor: sys, entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    gen = (await dbClient.db.select().from(Funds).where(and(eq(Funds.entityId, entity.id), eq(Funds.code, "GEN"))))[0].id;
    [{ id: edu }] = await dbClient.db.insert(Funds).values({ entityId: entity.id, code: "EDU", name: "Education grant", restriction: "TEMP_PURPOSE" }).returning();
    [{ id: projectId }] = await dbClient.db.insert(schema.Projects).values(generateTestProject()).returning();

    // October: opening 1,000 in the bank. November: dues, a restricted grant, spending, WHT.
    await postJ("2026-10-01", "Opening", [
      { accountId: acct["1110"], debit: "1000.00" },
      { accountId: acct["3100"], credit: "1000.00", fundId: gen },
    ]);
    await postJ("2026-11-03", "Dues", [
      { accountId: acct["1120"], debit: "600.00" },
      { accountId: acct["4200"], credit: "600.00", fundId: gen },
    ]);
    await postJ("2026-11-04", "Grant received", [
      { accountId: acct["1110"], debit: "2000.00" },
      { accountId: acct["4110"], credit: "2000.00", fundId: edu, projectId },
    ]);
    await postJ("2026-11-10", "Workshop costs", [
      { accountId: acct["5100"], debit: "700.00", fundId: edu, projectId },
      { accountId: acct["1110"], credit: "630.00" },
      { accountId: acct["2400"], credit: "70.00", dims: { vendor: "other" } },
    ]);
    await postJ("2026-11-12", "Internet", [
      { accountId: acct["6400"], debit: "150.00", fundId: gen },
      { accountId: acct["1120"], credit: "150.00" },
    ]);
    await postJ("2026-11-20", "WHT to GRA: GRA-1", [
      { accountId: acct["2400"], debit: "70.00" },
      { accountId: acct["1110"], credit: "70.00" },
    ]);
  });

  it("statements balance and split by donor restriction; cash flow explains the change", async () => {
    const s = await statements(entity.id, "2026-11-01", "2026-11-30");
    expect(s.activities.totalIncome).toMatchObject({ unrestricted: "600.00", restricted: "2000.00", total: "2600.00" });
    expect(s.activities.totalExpenses).toMatchObject({ unrestricted: "150.00", restricted: "700.00", total: "850.00" });
    expect(s.activities.net.total).toBe("1750.00");
    expect(s.position).toMatchObject({ totalAssets: "2750.00", totalLiabilities: "0.00", totalNetAssets: "2750.00", balances: true });
    expect(s.position.netAssets).toEqual([
      { label: "Without donor restrictions", amount: "1450.00" },
      { label: "With donor restrictions", amount: "1300.00" },
    ]);
    expect(s.cashFlow).toMatchObject({ opening: "1000.00", closing: "2750.00", netChange: "1750.00" });
    expect(s.cashFlow.outflows.find((r) => r.label === "Tax paid to GRA")?.amount).toBe("70.00");
  });

  it("trend, tax, funds, programmes, monthly summary and dashboard", async () => {
    const t = await monthlyTrend(entity.id, 2, "2026-11-15");
    expect(t.map((p) => [p.month, p.moneyIn, p.moneyOut, p.cash, p.whtWithheld, p.whtPaid])).toEqual([
      ["2026-10", "0.00", "0.00", "1000.00", "0.00", "0.00"],
      ["2026-11", "2600.00", "850.00", "2750.00", "70.00", "70.00"],
    ]);

    const tax = await taxReport(entity.id, "2026-11-01", "2026-11-30");
    expect(tax).toMatchObject({ withheld: "70.00", paidToGra: "70.00", owedToGra: "0.00" });
    expect(tax.remittances).toEqual([{ date: "2026-11-20", reference: "WHT to GRA: GRA-1", amount: "70.00" }]);

    const funds = await fundSummaries(entity.id);
    expect(funds.find((x) => x.code === "EDU")).toMatchObject({ received: "2000.00", spent: "700.00", committed: "0.00", left: "1300.00" });
    expect(funds.find((x) => x.code === "GEN")).toMatchObject({ received: "600.00", spent: "150.00" });

    const progs = await programmeSpending(entity.id, "2026-11-01", "2026-11-30");
    expect(progs.map((p) => [p.projectId, p.spent])).toEqual([
      [projectId, "700.00"],
      [null, "150.00"],
    ]);
    expect(progs[1].programme).toBe("Running the office");

    const m = await monthlySummary(entity.id, "2026-11");
    expect(m).toMatchObject({ label: "November 2026", previousLabel: "October 2026", totalIn: "2600.00", totalOut: "850.00", previousIn: "0.00", totalCash: "2750.00" });
    expect(m.funds.find((x) => x.name === "Education grant")).toEqual({ name: "Education grant", donor: null, left: "1300.00", received: "2000.00" });

    const d = await dashboard(entity.id);
    expect(d.cash.map((c) => c.code)).toEqual(["1101", "1110", "1120"]);
    expect(d.cash.find((c) => c.code === "1110")?.balance).toBe("2300.00");
    expect(d).toMatchObject({ whtPayable: "0.00", apOutstanding: "0.00", paymentsInFlight: { count: 0, amount: "0.00" } });

    await expect(statements(entity.id, "2026-12-01", "2026-11-01")).rejects.toMatchObject({ statusCode: 422 });
  });

  it("HTTP: reports need finance.report.read", async () => {
    const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Rep", lastName: "Reader", email: `rep-${randomUUID().slice(0, 8)}@ypf.test` }).returning();
    const [m] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Rep", lastName: "Member", email: `repm-${randomUUID().slice(0, 8)}@ypf.test` }).returning();
    await dbClient.db.insert(RoleAssignments).values({ constituentId: c.id, role: FinanceRoles.ACCOUNTANT, scopeType: "entity", scopeId: entity.id });
    const tokenFor = async (id: string, email: string) => {
      const s = await createSession({ constituentId: id, userId: randomUUID() });
      await dbClient.db.transaction((t) => markMfaVerified(t, s.id, "TOTP"));
      return `access_token=${encodeData({ id: randomUUID(), constituentId: id, email, fullName: "R", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
    };
    const reader = await tokenFor(c.id, c.email ?? "");
    const member = await tokenFor(m.id, m.email ?? "");
    const get = (path: string, token: string) => request(server).get(`/api/v1/finance${path}${path.includes("?") ? "&" : "?"}entity=${code}`).set("Cookie", token);

    const s = await get("/reports/statements?from=2026-11-01&to=2026-11-30", reader);
    expect(s.status).toBe(200);
    expect(s.body.data.position.balances).toBe(true);
    expect((await get("/reports/monthly-summary?month=2026-11", reader)).body.data.totalIn).toBe("2600.00");
    expect((await get("/reports/monthly-trend?months=3", reader)).body.data).toHaveLength(3);
    expect((await get("/reports/tax?from=2026-11-01&to=2026-11-30", reader)).body.data.withheld).toBe("70.00");
    expect((await get("/reports/funds", reader)).body.data.length).toBeGreaterThanOrEqual(2);
    expect((await get("/reports/programme-spending?from=2026-11-01&to=2026-11-30", reader)).status).toBe(200);
    expect((await get("/reports/dashboard", reader)).status).toBe(200);
    expect((await get("/reports/monthly-summary?month=2026-13x", reader)).status).toBe(400);
    expect((await get("/reports/dashboard", member)).status).toBe(403);
  });
});
