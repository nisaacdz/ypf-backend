/**
 * Where money physically moved: bank, mobile money or a petty cash float.
 * Petty cash postings are always tagged with their fund
 * ({ pettyCashFund: <id> } in line dims), so each float's balance is exact.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { Accounts, JournalEntries, JournalLines, PettyCashFunds } from "../db/schema";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import { normalise } from "../domain/money";

export const CASH_SOURCES = ["BANK", "MOMO", "PETTY_CASH"] as const;
export type CashSource = (typeof CASH_SOURCES)[number];

const ACCOUNT_FOR: Record<CashSource, string> = {
  BANK: POSTING_ACCOUNTS.BANK,
  MOMO: POSTING_ACCOUNTS.MOMO,
  PETTY_CASH: POSTING_ACCOUNTS.PETTY_CASH,
};

export async function accountIdByCode(db: DbOrTx, entityId: string, code: string): Promise<string> {
  const [a] = await db.select({ id: Accounts.id }).from(Accounts).where(and(eq(Accounts.entityId, entityId), eq(Accounts.code, code)));
  if (!a) throw new ApiError(`Account ${code} is missing; run the ledger setup again`, 500);
  return a.id;
}

/** The journal line target for a cash movement (account + petty cash tag). */
export async function cashTarget(
  db: DbOrTx,
  entityId: string,
  source: CashSource,
  pettyCashFundId?: string | null,
): Promise<{ accountId: string; dims: Record<string, string> | null }> {
  if (source === "PETTY_CASH") {
    if (!pettyCashFundId) throw new ApiError("Say which petty cash float the money came from or went to", 400, "PETTY_CASH_FUND_REQUIRED");
    const [f] = await db.select().from(PettyCashFunds).where(eq(PettyCashFunds.id, pettyCashFundId));
    if (!f || f.entityId !== entityId || !f.active) throw new ApiError("Petty cash float not found", 404);
    return { accountId: await accountIdByCode(db, entityId, ACCOUNT_FOR.PETTY_CASH), dims: { pettyCashFund: f.id } };
  }
  return { accountId: await accountIdByCode(db, entityId, ACCOUNT_FOR[source]), dims: null };
}

/** Ledger balance of one petty cash float. */
export async function pettyCashBalance(db: DbOrTx, entityId: string, pettyCashFundId: string): Promise<string> {
  const accountId = await accountIdByCode(db, entityId, ACCOUNT_FOR.PETTY_CASH);
  const [r] = await db
    .select({ v: sql<string>`coalesce(sum(${JournalLines.debit} - ${JournalLines.credit}), 0)::text` })
    .from(JournalLines)
    .innerJoin(JournalEntries, eq(JournalLines.entryId, JournalEntries.id))
    .where(
      and(
        eq(JournalEntries.status, "POSTED"),
        eq(JournalLines.accountId, accountId),
        sql`${JournalLines.dims}->>'pettyCashFund' = ${pettyCashFundId}`,
      ),
    );
  return normalise(r.v);
}

/**
 * Where the money of each journal came from or went to (bank, MoMo or a
 * petty cash float), read from its cash line. Journals without one are left
 * out.
 */
export async function cashSourcesOf(db: DbOrTx, journalIds: string[]): Promise<Map<string, { source: CashSource; pettyCashFundId: string | null }>> {
  const out = new Map<string, { source: CashSource; pettyCashFundId: string | null }>();
  if (journalIds.length === 0) return out;
  const byCode = new Map(Object.entries(ACCOUNT_FOR).map(([source, code]) => [code, source as CashSource]));
  const rows = await db
    .select({ entryId: JournalLines.entryId, code: Accounts.code, dims: JournalLines.dims })
    .from(JournalLines)
    .innerJoin(Accounts, eq(JournalLines.accountId, Accounts.id))
    .where(and(inArray(JournalLines.entryId, journalIds), inArray(Accounts.code, [...byCode.keys()])));
  for (const r of rows) {
    if (out.has(r.entryId)) continue;
    const dims = r.dims as Record<string, string> | null;
    out.set(r.entryId, { source: byCode.get(r.code)!, pettyCashFundId: dims?.pettyCashFund ?? null });
  }
  return out;
}
