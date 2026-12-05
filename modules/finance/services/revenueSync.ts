/**
 * Revenue sync: posts the existing sub-ledger (finance.financial_transactions
 * with its donations, dues payments and shop order payments) into the
 * general ledger. It reads those tables only. The live payment code is
 * untouched.
 *
 *  COMPLETED → Dr cash/clearing account  Cr revenue (fund + dimensions)
 *              (cash collected in person goes to 1102 until it is banked)
 *  REFUNDED  → receipt reversed (posting the receipt first if it was never posted)
 *
 * Safe to run any time: postings are idempotent per transaction. Nothing is
 * posted until an accountant sets the go-live date (`revenue_sync_start_date`);
 * earlier history is covered by the opening balances. Anything that can't be
 * posted (foreign currency, unknown type, closed period) is recorded in
 * fin.posting_exceptions for a person to resolve.
 */
import { and, eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import { systemActor, type Tx } from "@/modules/core/public";
import { Accounts, Funds, JournalEntries, PostingExceptions } from "../db/schema";
import { POSTING_ACCOUNTS } from "../domain/coaTemplate";
import type { JournalLineInput } from "../domain/journal";
import { normalise } from "../domain/money";
import { postSystemJournal, reverseJournal } from "./journals";
import { getEntityById, getSetting, SettingKeys, type EntityRow } from "./setup";

export const TX_SOURCE = "finance.financial_transaction";
const ACTOR = systemActor("finance-revenue-sync");
const BATCH = 200;

export interface SubledgerTransaction {
  id: string;
  amount: string;
  currency: string;
  status: "COMPLETED" | "REFUNDED";
  provider: string;
  method: string | null;
  completedAt: Date;
  donationId: string | null;
  projectId: string | null;
  eventId: string | null;
  purpose: string | null;
  duesPaymentId: string | null;
  chapterId: string | null;
  orderPaymentId: string | null;
}

export interface RevenuePosting {
  memo: string;
  debitAccountCode: string;
  creditAccountCode: string;
  fundCode: "GEN" | "PROJ";
  dims: Pick<JournalLineInput, "projectId" | "eventId" | "chapterId">;
  description: string;
}

/** Decides how a sub-ledger transaction posts (pure; unit-tested). */
export function classifyTransaction(t: SubledgerTransaction): RevenuePosting | { exception: string } {
  const debitAccountCode =
    t.provider === "PAYSTACK"
      ? POSTING_ACCOUNTS.PAYSTACK_CLEARING
      : t.method === "CASH"
        ? POSTING_ACCOUNTS.CASH_AWAITING_DEPOSIT // collected in person; banked later
        : t.method === "MOBILE_MONEY"
          ? POSTING_ACCOUNTS.MOMO
          : POSTING_ACCOUNTS.BANK;
  const via = t.provider === "PAYSTACK" ? "Paystack" : (t.method ?? "manual").toLowerCase().replace("_", " ");

  if (t.donationId) {
    const restricted = !!t.projectId || !!t.purpose;
    return {
      memo: `Donation received via ${via}`,
      debitAccountCode,
      creditAccountCode: restricted ? POSTING_ACCOUNTS.DONATIONS_RESTRICTED : POSTING_ACCOUNTS.DONATIONS_UNRESTRICTED,
      fundCode: restricted ? "PROJ" : "GEN",
      dims: { projectId: t.projectId, eventId: t.eventId },
      description: t.purpose ? `Cause: ${t.purpose}` : t.projectId ? "Project gift" : "General gift",
    };
  }
  if (t.duesPaymentId) {
    return {
      memo: `Membership dues received via ${via}`,
      debitAccountCode,
      creditAccountCode: POSTING_ACCOUNTS.DUES,
      fundCode: "GEN",
      dims: { chapterId: t.chapterId },
      description: "Membership dues",
    };
  }
  if (t.orderPaymentId) {
    return {
      memo: `Shop sale received via ${via}`,
      debitAccountCode,
      creditAccountCode: POSTING_ACCOUNTS.SHOP_SALES,
      fundCode: "GEN",
      dims: {},
      description: "Shop order",
    };
  }
  return { exception: "Transaction isn't linked to a donation, dues payment or shop order" };
}

function localDate(d: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

async function recordException(entityId: string, sourceId: string, reason: string, details?: unknown) {
  await dbClient.db
    .insert(PostingExceptions)
    .values({ entityId, sourceType: TX_SOURCE, sourceId, reason, details: (details ?? null) as object | null })
    .onConflictDoUpdate({
      target: [PostingExceptions.sourceType, PostingExceptions.sourceId],
      set: { reason, details: (details ?? null) as object | null, lastSeenAt: new Date(), resolvedAt: null },
    });
}

async function resolveException(tx: Tx, sourceId: string) {
  await tx
    .update(PostingExceptions)
    .set({ resolvedAt: new Date() })
    .where(and(eq(PostingExceptions.sourceType, TX_SOURCE), eq(PostingExceptions.sourceId, sourceId), sql`resolved_at IS NULL`));
}

async function postingRefs(entity: EntityRow) {
  const accounts = await dbClient.db.select({ id: Accounts.id, code: Accounts.code }).from(Accounts).where(eq(Accounts.entityId, entity.id));
  const funds = await dbClient.db.select({ id: Funds.id, code: Funds.code }).from(Funds).where(eq(Funds.entityId, entity.id));
  return {
    account: new Map(accounts.map((a) => [a.code, a.id])),
    fund: new Map(funds.map((f) => [f.code, f.id])),
  };
}

export interface SyncResult {
  configured: boolean;
  startDate: string | null;
  posted: number;
  reversed: number;
  exceptions: number;
}

export async function syncRevenue(entityId: string): Promise<SyncResult> {
  const entity = await getEntityById(entityId);
  const startDate = await getSetting<string>(entityId, SettingKeys.REVENUE_SYNC_START);
  if (!startDate) return { configured: false, startDate: null, posted: 0, reversed: 0, exceptions: 0 };

  const refs = await postingRefs(entity);
  let posted = 0;
  let reversed = 0;
  let exceptions = 0;

  // Pass 1: receipts not yet in the ledger (completed, or refunded before we saw them).
  const candidates = await dbClient.db.execute<{
    id: string; amount: string; currency: string; status: "COMPLETED" | "REFUNDED"; provider: string; method: string | null;
    completed_at: Date; donation_id: string | null; project_id: string | null; event_id: string | null; purpose: string | null;
    dues_payment_id: string | null; chapter_id: string | null; order_payment_id: string | null;
  }>(sql`
    SELECT ft.id, ft.amount::text AS amount, ft.currency, ft.status, ft.external_provider AS provider,
           ft.payment_method AS method, ft.updated_at AS completed_at,
           d.id AS donation_id, d.project_id, d.event_id, d.purpose,
           dp.id AS dues_payment_id, du.chapter_id,
           op.id AS order_payment_id
      FROM finance.financial_transactions ft
      LEFT JOIN finance.donations d ON d.transaction_id = ft.id
      LEFT JOIN finance.dues_payments dp ON dp.transaction_id = ft.id
      LEFT JOIN finance.dues du ON du.id = dp.dues_id
      LEFT JOIN shop.order_payments op ON op.transaction_id = ft.id
     WHERE ft.status IN ('COMPLETED', 'REFUNDED')
       AND ft.updated_at >= ${startDate}::date
       AND NOT EXISTS (
         SELECT 1 FROM fin.journal_entries je
          WHERE je.source_type = ${TX_SOURCE} AND je.source_id = ft.id::text
            AND je.journal_type = 'SYSTEM' AND je.status <> 'CANCELLED')
     ORDER BY ft.updated_at
     LIMIT ${BATCH}`);

  for (const r of candidates) {
    const t: SubledgerTransaction = {
      id: r.id, amount: r.amount, currency: r.currency, status: r.status, provider: r.provider, method: r.method,
      completedAt: new Date(r.completed_at), donationId: r.donation_id, projectId: r.project_id, eventId: r.event_id,
      purpose: r.purpose, duesPaymentId: r.dues_payment_id, chapterId: r.chapter_id, orderPaymentId: r.order_payment_id,
    };
    if (t.currency !== entity.baseCurrency) {
      await recordException(entity.id, t.id, `Currency ${t.currency} differs from the ledger's ${entity.baseCurrency}; post it manually at the right exchange rate`, { amount: t.amount });
      exceptions++;
      continue;
    }
    const plan = classifyTransaction(t);
    if ("exception" in plan) {
      await recordException(entity.id, t.id, plan.exception, { amount: t.amount });
      exceptions++;
      continue;
    }
    const debitAccountId = refs.account.get(plan.debitAccountCode);
    const creditAccountId = refs.account.get(plan.creditAccountCode);
    const fundId = refs.fund.get(plan.fundCode);
    if (!debitAccountId || !creditAccountId || !fundId) {
      await recordException(entity.id, t.id, `Posting accounts ${plan.debitAccountCode}/${plan.creditAccountCode} or fund ${plan.fundCode} are missing from the chart of accounts`);
      exceptions++;
      continue;
    }
    const amount = normalise(t.amount);
    const date = localDate(t.completedAt, entity.timezone);
    try {
      await dbClient.db.transaction(async (tx) => {
        await postSystemJournal(
          tx,
          {
            entityId: entity.id,
            postingDate: date,
            memo: plan.memo,
            source: { type: TX_SOURCE, id: t.id },
            lines: [
              { accountId: debitAccountId, debit: amount, description: plan.description, fundId, ...plan.dims },
              { accountId: creditAccountId, credit: amount, description: plan.description, fundId, ...plan.dims },
            ],
          },
          ACTOR,
        );
        await resolveException(tx, t.id);
      });
      posted++;
    } catch (err) {
      const message = err instanceof ApiError ? err.message : (err as Error).message;
      await recordException(entity.id, t.id, message, { amount, date });
      exceptions++;
      logger.warn({ err, transactionId: t.id }, "Revenue sync could not post a transaction");
    }
  }

  // Pass 2: refunds whose receipt is posted but not yet reversed.
  const refunds = await dbClient.db.execute<{ entry_id: string; tx_id: string; refunded_at: Date }>(sql`
    SELECT je.id AS entry_id, ft.id AS tx_id, ft.updated_at AS refunded_at
      FROM finance.financial_transactions ft
      JOIN fin.journal_entries je
        ON je.source_type = ${TX_SOURCE} AND je.source_id = ft.id::text
       AND je.journal_type = 'SYSTEM' AND je.status = 'POSTED'
     WHERE ft.status = 'REFUNDED' AND je.reversed_by_id IS NULL AND je.entity_id = ${entity.id}
     LIMIT ${BATCH}`);
  for (const r of refunds) {
    const [entry] = await dbClient.db.select().from(JournalEntries).where(eq(JournalEntries.id, r.entry_id));
    const refundDate = localDate(new Date(r.refunded_at), entity.timezone);
    try {
      await reverseJournal(
        entry.id,
        { postingDate: refundDate < entry.postingDate ? entry.postingDate : refundDate, reason: "Payment refunded" },
        ACTOR,
      );
      reversed++;
    } catch (err) {
      const message = err instanceof ApiError ? err.message : (err as Error).message;
      await recordException(entity.id, r.tx_id, `Refund not reversed: ${message}`);
      exceptions++;
    }
  }

  return { configured: true, startDate, posted, reversed, exceptions };
}

export async function listPostingExceptions(entityId: string, includeResolved = false) {
  return dbClient.db
    .select()
    .from(PostingExceptions)
    .where(and(eq(PostingExceptions.entityId, entityId), includeResolved ? undefined : sql`resolved_at IS NULL`))
    .orderBy(PostingExceptions.firstSeenAt)
    .limit(500);
}
