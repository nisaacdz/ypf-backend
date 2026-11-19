/**
 * Ledger reports built directly from posted journal lines. Sums are done in
 * Postgres numeric (exact) and returned as decimal strings.
 */
import { and, asc, eq, gte, lt, lte, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { Accounts, Funds, JournalEntries, JournalLines } from "../db/schema";
import { compare, normalise, sum, toUnits, fromUnits } from "../domain/money";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface TrialBalanceRow {
  accountId: string;
  code: string;
  name: string;
  type: string;
  normalBalance: string;
  debit: string;
  credit: string;
  /** Balance on the account's normal side (negative = abnormal balance). */
  balance: string;
}

export async function trialBalance(params: { entityId: string; to: string; from?: string; fundId?: string }) {
  if (!DATE.test(params.to) || (params.from && !DATE.test(params.from))) throw new ApiError("Dates must be YYYY-MM-DD", 400);
  const conditions: SQL[] = [
    eq(JournalEntries.entityId, params.entityId),
    eq(JournalEntries.status, "POSTED"),
    lte(JournalEntries.postingDate, params.to),
  ];
  if (params.from) conditions.push(gte(JournalEntries.postingDate, params.from));
  if (params.fundId) conditions.push(eq(JournalLines.fundId, params.fundId));

  const rows = await dbClient.db
    .select({
      accountId: Accounts.id,
      code: Accounts.code,
      name: Accounts.name,
      type: Accounts.type,
      normalBalance: Accounts.normalBalance,
      debit: sql<string>`coalesce(sum(${JournalLines.debit}), 0)::text`,
      credit: sql<string>`coalesce(sum(${JournalLines.credit}), 0)::text`,
    })
    .from(JournalLines)
    .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
    .innerJoin(Accounts, eq(JournalLines.accountId, Accounts.id))
    .where(and(...conditions))
    .groupBy(Accounts.id, Accounts.code, Accounts.name, Accounts.type, Accounts.normalBalance)
    .orderBy(asc(Accounts.code));

  const out: TrialBalanceRow[] = rows.map((r) => {
    const d = toUnits(normalise(r.debit));
    const c = toUnits(normalise(r.credit));
    return {
      ...r,
      debit: fromUnits(d),
      credit: fromUnits(c),
      balance: fromUnits(r.normalBalance === "DEBIT" ? d - c : c - d),
    };
  });
  const totalDebit = out.length ? sum(out.map((r) => r.debit)) : "0.00";
  const totalCredit = out.length ? sum(out.map((r) => r.credit)) : "0.00";
  return { from: params.from ?? null, to: params.to, fundId: params.fundId ?? null, rows: out, totalDebit, totalCredit, balanced: compare(totalDebit, totalCredit) === 0 };
}

export async function generalLedger(params: { entityId: string; accountId: string; from: string; to: string; limit?: number }) {
  if (!DATE.test(params.from) || !DATE.test(params.to)) throw new ApiError("Dates must be YYYY-MM-DD", 400);
  const [account] = await dbClient.db
    .select()
    .from(Accounts)
    .where(and(eq(Accounts.id, params.accountId), eq(Accounts.entityId, params.entityId)));
  if (!account) throw new ApiError("Account not found", 404);

  const sign = (d: bigint, c: bigint) => (account.normalBalance === "DEBIT" ? d - c : c - d);
  const [opening] = await dbClient.db
    .select({
      debit: sql<string>`coalesce(sum(${JournalLines.debit}), 0)::text`,
      credit: sql<string>`coalesce(sum(${JournalLines.credit}), 0)::text`,
    })
    .from(JournalLines)
    .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
    .where(and(eq(JournalLines.accountId, account.id), eq(JournalEntries.status, "POSTED"), lt(JournalEntries.postingDate, params.from)));

  let running = sign(toUnits(normalise(opening.debit)), toUnits(normalise(opening.credit)));
  const openingBalance = fromUnits(running);

  const lines = await dbClient.db
    .select({
      entryId: JournalEntries.id,
      number: JournalEntries.number,
      postingDate: JournalEntries.postingDate,
      memo: JournalEntries.memo,
      journalType: JournalEntries.journalType,
      lineNo: JournalLines.lineNo,
      description: JournalLines.description,
      debit: JournalLines.debit,
      credit: JournalLines.credit,
      fundCode: Funds.code,
      projectId: JournalLines.projectId,
      eventId: JournalLines.eventId,
      chapterId: JournalLines.chapterId,
    })
    .from(JournalLines)
    .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
    .leftJoin(Funds, eq(JournalLines.fundId, Funds.id))
    .where(
      and(
        eq(JournalLines.accountId, account.id),
        eq(JournalEntries.status, "POSTED"),
        gte(JournalEntries.postingDate, params.from),
        lte(JournalEntries.postingDate, params.to),
      ),
    )
    .orderBy(asc(JournalEntries.postingDate), asc(JournalEntries.number), asc(JournalLines.lineNo))
    .limit(Math.min(params.limit ?? 2000, 5000));

  const rows = lines.map((l) => {
    const d = toUnits(normalise(l.debit));
    const c = toUnits(normalise(l.credit));
    running += sign(d, c);
    return { ...l, debit: fromUnits(d), credit: fromUnits(c), balance: fromUnits(running) };
  });

  return {
    account: { id: account.id, code: account.code, name: account.name, normalBalance: account.normalBalance },
    from: params.from,
    to: params.to,
    openingBalance,
    closingBalance: fromUnits(running),
    lines: rows,
  };
}
