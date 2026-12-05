/**
 * Bank work against a real database: transfers with charges, bank charges
 * and interest, WHT paid to GRA, banking collected cash, and reconciliation
 * (each journal line once, a second person signs off with step-up).
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { encodeData } from "@/shared/utils/jwt";
import { systemActor, type Actor } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { createSession, markMfaVerified } from "@/modules/core/identity/sessions";
import { FinanceRoles } from "@/modules/finance/public";
import { Accounts, Funds } from "@/modules/finance/db/schema";
import { postSystemJournal, getJournal } from "@/modules/finance/services/journals";
import { setupLedger, type EntityRow } from "@/modules/finance/services/setup";
import {
  accountBalance,
  cashAwaitingDeposit,
  depositCash,
  listReconciliations,
  matchStatement,
  recordBankItem,
  remitWithholdingTax,
  reviewReconciliation,
  saveReconciliation,
  transferFunds,
} from "@/modules/finance/services/bank";

const fresh = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date() });
const stale = () => ({ sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date(Date.now() - 3600_000) });

async function person(label: string) {
  const [c] = await dbClient.db.insert(schema.Constituents).values({ firstName: "Bank", lastName: label, email: `bank-${label}-${randomUUID().slice(0, 8)}@ypf.test` }).returning();
  return { id: c.id, email: c.email ?? "", actor: { type: "USER", constituentId: c.id } as Actor };
}

describe("bank work", () => {
  let entity: EntityRow;
  let acct: Record<string, string>;
  let gen: string;
  let accountant: Awaited<ReturnType<typeof person>>;
  let treasurer: Awaited<ReturnType<typeof person>>;
  const code = `K${randomUUID().replace(/[^A-F]/gi, "").toUpperCase().slice(0, 5).padEnd(5, "B")}`;
  const sys = systemActor("test");

  beforeAll(async () => {
    entity = (await setupLedger({ years: [2026], actor: sys, entity: { code, name: code, country: "GH", baseCurrency: "GHS", timezone: "Africa/Accra", fiscalYearStartMonth: 1 } })).entity;
    acct = Object.fromEntries((await dbClient.db.select().from(Accounts).where(eq(Accounts.entityId, entity.id))).map((a) => [a.code, a.id]));
    gen = (await dbClient.db.select().from(Funds).where(and(eq(Funds.entityId, entity.id), eq(Funds.code, "GEN"))))[0].id;
    [accountant, treasurer] = await Promise.all([person("accountant"), person("treasurer")]);
    await dbClient.db.insert(RoleAssignments).values([
      { constituentId: accountant.id, role: FinanceRoles.ACCOUNTANT, scopeType: "entity", scopeId: entity.id },
      { constituentId: treasurer.id, role: FinanceRoles.TREASURER, scopeType: "entity", scopeId: entity.id },
    ]);
    // Opening position: 5,000 in the bank, 1,000 on Paystack, 300 WHT owed, 400 cash collected.
    await dbClient.db.transaction((tx) =>
      postSystemJournal(
        tx,
        {
          entityId: entity.id,
          postingDate: "2026-11-01",
          memo: "Opening",
          source: { type: "test.opening", id: code },
          lines: [
            { accountId: acct["1110"], debit: "5000.00" },
            { accountId: acct["1105"], debit: "1000.00" },
            { accountId: acct["1102"], debit: "400.00" },
            { accountId: acct["2400"], credit: "300.00" },
            { accountId: acct["3100"], credit: "6100.00", fundId: gen },
          ],
        },
        sys,
      ),
    );
  });

  it("transfers move money between our accounts; a charge is an expense; the same reference can't be posted twice", async () => {
    const e = await transferFunds(entity.id, { from: "PAYSTACK", to: "BANK", amount: "1000.00", fee: "15.00", date: "2026-11-05", reference: "PSK-SETTLE-1" }, treasurer.actor);
    const j = (await getJournal(e.id))!;
    expect(j.lines.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ["1110", "985.00", "0.00"],
      ["6500", "15.00", "0.00"],
      ["1105", "0.00", "1000.00"],
    ]);
    await expect(transferFunds(entity.id, { from: "PAYSTACK", to: "BANK", amount: "1.00", date: "2026-11-05", reference: "PSK-SETTLE-1" }, treasurer.actor)).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    await expect(transferFunds(entity.id, { from: "BANK", to: "MOMO", amount: "100.00", date: "2026-11-06", reference: "PSK-SETTLE-1" }, treasurer.actor)).resolves.toBeTruthy();
    await expect(transferFunds(entity.id, { from: "BANK", to: "MOMO", amount: "100.00", date: "2026-11-06", reference: "PSK-SETTLE-1" }, treasurer.actor)).rejects.toMatchObject({ code: "ALREADY_RECORDED" });
    await expect(transferFunds(entity.id, { from: "BANK", to: "BANK", amount: "1.00", date: "2026-11-06", reference: "X-1" }, treasurer.actor)).rejects.toMatchObject({ statusCode: 422 });
  });

  it("bank charges, interest, WHT to GRA and banking collected cash", async () => {
    await recordBankItem(entity.id, { place: "BANK", kind: "CHARGE", amount: "20.00", date: "2026-11-30", description: "Monthly fee" }, accountant.actor);
    await recordBankItem(entity.id, { place: "BANK", kind: "INTEREST", amount: "5.00", date: "2026-11-30" }, accountant.actor);
    await expect(remitWithholdingTax(entity.id, { amount: "301.00", date: "2026-11-15", from: "BANK", reference: "GRA-778", period: "October 2026" }, treasurer.actor)).rejects.toMatchObject({ code: "OVER_REMITTANCE" });
    await remitWithholdingTax(entity.id, { amount: "300.00", date: "2026-11-15", from: "BANK", reference: "GRA-778", period: "October 2026" }, treasurer.actor);
    expect(await accountBalance(dbClient.db, acct["2400"])).toBe("0.00");
    expect((await cashAwaitingDeposit(entity.id)).balance).toBe("400.00");
    await expect(depositCash(entity.id, { amount: "500.00", date: "2026-11-20", into: "BANK", reference: "SLIP-1" }, accountant.actor)).rejects.toMatchObject({ code: "OVER_DEPOSIT" });
    await depositCash(entity.id, { amount: "400.00", date: "2026-11-20", into: "BANK", reference: "SLIP-1" }, accountant.actor);
    // 5000 + 985 − 100 − 20 + 5 − 300 + 400
    expect(await accountBalance(dbClient.db, acct["1110"])).toBe("5970.00");
  });

  it("reconciliation: suggested matches, each entry once, a second person signs off with step-up", async () => {
    const m = await matchStatement(entity.id, "BANK", [
      { date: "2026-11-06", description: "TRF FROM PAYSTACK", amount: "985.00" },
      { date: "2026-11-30", description: "SERVICE FEE", amount: "-20.00" },
      { date: "2026-11-30", description: "UNKNOWN CREDIT", amount: "12.00" },
    ]);
    expect(m.matches.map((x) => !!x.book)).toEqual([true, true, false]);
    const keys = m.matches.flatMap((x) => (x.book ? [x.book.key] : []));
    const r = await saveReconciliation(entity.id, { place: "BANK", statementDate: "2026-11-30", statementBalance: "5982.00", matchedKeys: keys, unexplained: [{ date: "2026-11-30", description: "UNKNOWN CREDIT", amount: "12.00" }], notOnStatement: 4, note: "Asked the bank about the credit" }, accountant.actor);
    expect(r).toMatchObject({ bookBalance: "5970.0000", difference: "12.0000", matchedCount: 2, status: "PREPARED" });
    await expect(saveReconciliation(entity.id, { place: "BANK", statementDate: "2026-11-30", statementBalance: "0", matchedKeys: keys, unexplained: [], notOnStatement: 0 }, accountant.actor)).rejects.toMatchObject({ code: "ALREADY_RECONCILED" });
    const again = await matchStatement(entity.id, "BANK", [{ date: "2026-11-06", description: "TRF", amount: "985.00" }]);
    expect(again.matches[0].book).toBeNull();
    await expect(reviewReconciliation(r.id, entity.id, accountant.actor, fresh())).rejects.toMatchObject({ code: "SOD_SELF_APPROVAL" });
    await expect(reviewReconciliation(r.id, entity.id, treasurer.actor, stale())).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    expect(await reviewReconciliation(r.id, entity.id, treasurer.actor, fresh())).toMatchObject({ status: "REVIEWED", reviewedBy: treasurer.id });
    expect((await listReconciliations(entity.id))[0]).toMatchObject({ accountCode: "1110", difference: "12.00", status: "REVIEWED" });
  });

  it("serves bank work over HTTP with the right permissions", async () => {
    const cookieFor = async (p: Awaited<ReturnType<typeof person>>) => {
      const s = await createSession({ constituentId: p.id, userId: randomUUID() });
      await dbClient.db.transaction((t) => markMfaVerified(t, s.id, "TOTP"));
      return `access_token=${encodeData({ id: randomUUID(), constituentId: p.id, email: p.email, fullName: "B", roles: [], profiles: ["MEMBER"], sid: s.id }, { expiresIn: "1h" })}`;
    };
    const acc = await cookieFor(accountant);
    // Accountants record and reconcile, but don't move money.
    await request(server).post(`/api/v1/finance/bank/transfers?entity=${code}`).set("Cookie", acc).set("Idempotency-Key", randomUUID()).send({ from: "BANK", to: "MOMO", amount: "10.00", date: "2026-11-30", reference: "T-HTTP" }).expect(403);
    const aw = await request(server).get(`/api/v1/finance/bank/awaiting-deposit?entity=${code}`).set("Cookie", acc).expect(200);
    expect(aw.body.data.balance).toBe("0.00");
    const recs = await request(server).get(`/api/v1/finance/bank/reconciliations?entity=${code}`).set("Cookie", acc).expect(200);
    expect(recs.body.data).toHaveLength(1);
  });
});
