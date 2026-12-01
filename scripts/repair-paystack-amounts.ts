/**
 * Repairs Paystack transaction amounts inflated 100× by the old webhook.
 *
 * Before commit b0dc7fd the Paystack webhook copied `data.amount` into
 * finance.financial_transactions.amount. Paystack reports minor units
 * (pesewas), our column stores major units (cedis), so a GH₵10 payment
 * settled by the webhook was saved as GH₵1,000.
 *
 * For every Paystack transaction this asks Paystack (verify API) what was
 * actually charged and compares it with what we stored:
 *   - stored == charged            → OK
 *   - stored == charged × 100      → INFLATED (the webhook bug) → fixable
 *   - anything else                → MISMATCH (reported, never changed)
 *   - Paystack has no record       → UNKNOWN (reported, never changed)
 *
 * DRY RUN by default: prints the report and changes nothing.
 *
 *   npm run script -- repair-paystack-amounts            # dry run
 *   npm run script -- repair-paystack-amounts --apply    # fix INFLATED rows
 *
 * Writes a CSV report to ./temp/paystack-amount-repair-<timestamp>.csv.
 * Each fix is a single-row UPDATE guarded on the old amount, so re-running
 * is safe and a row changed in the meantime is left alone.
 */
import fs from "fs";
import path from "path";
import { and, eq, isNotNull } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import variables from "@/configs/env";

const APPLY = process.argv.includes("--apply");
const DELAY_MS = 250; // stay well under Paystack's rate limits

type Verdict = "OK" | "INFLATED" | "MISMATCH" | "UNKNOWN";

type Row = {
  id: string;
  reference: string;
  status: string;
  storedAmount: number;
  currency: string;
  kind: string;
  createdAt: Date;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cents = (n: number) => Math.round(n * 100);

async function paystackCharged(reference: string): Promise<{ major: number; currency: string } | null> {
  const res = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    { headers: { Authorization: `Bearer ${variables.services.paystack.secretKey}` } },
  );
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`Paystack verify ${reference}: HTTP ${res.status}`);
  const body = (await res.json()) as { status: boolean; data?: { amount: number; currency: string } };
  if (!body.status || !body.data) return null;
  return { major: body.data.amount / 100, currency: body.data.currency };
}

async function main() {
  await dbClient.initialize();

  const rows: Row[] = (
    await dbClient.db
      .select({
        id: schema.FinancialTransactions.id,
        reference: schema.FinancialTransactions.externalRef,
        status: schema.FinancialTransactions.status,
        amount: schema.FinancialTransactions.amount,
        currency: schema.FinancialTransactions.currency,
        createdAt: schema.FinancialTransactions.createdAt,
        donationId: schema.Donations.id,
        duesPaymentId: schema.DuesPayments.id,
        orderPaymentId: schema.OrderPayments.id,
      })
      .from(schema.FinancialTransactions)
      .leftJoin(schema.Donations, eq(schema.Donations.transactionId, schema.FinancialTransactions.id))
      .leftJoin(schema.DuesPayments, eq(schema.DuesPayments.transactionId, schema.FinancialTransactions.id))
      .leftJoin(schema.OrderPayments, eq(schema.OrderPayments.transactionId, schema.FinancialTransactions.id))
      .where(
        and(
          eq(schema.FinancialTransactions.externalProvider, "PAYSTACK"),
          isNotNull(schema.FinancialTransactions.externalRef),
        ),
      )
  ).map((r) => ({
    id: r.id,
    reference: r.reference as string,
    status: r.status,
    storedAmount: Number(r.amount),
    currency: r.currency,
    createdAt: r.createdAt,
    kind: r.donationId ? "donation" : r.duesPaymentId ? "dues" : r.orderPaymentId ? "shop order" : "other",
  }));

  console.log(`${APPLY ? "APPLY" : "DRY RUN"}: checking ${rows.length} Paystack transaction(s) against Paystack…\n`);

  const report: Array<Row & { charged: number | null; verdict: Verdict; fixed: boolean }> = [];
  for (const row of rows) {
    let charged: { major: number; currency: string } | null = null;
    try {
      charged = await paystackCharged(row.reference);
    } catch (err) {
      console.error(`  ! ${row.reference}: ${(err as Error).message}`);
    }

    let verdict: Verdict = "UNKNOWN";
    if (charged) {
      if (cents(row.storedAmount) === cents(charged.major)) verdict = "OK";
      else if (cents(row.storedAmount) === cents(charged.major * 100)) verdict = "INFLATED";
      else verdict = "MISMATCH";
    }

    let fixed = false;
    if (APPLY && verdict === "INFLATED" && charged) {
      const updated = await dbClient.db
        .update(schema.FinancialTransactions)
        .set({ amount: charged.major.toFixed(2), updatedAt: new Date() })
        .where(
          and(
            eq(schema.FinancialTransactions.id, row.id),
            // only if nobody changed it since we read it
            eq(schema.FinancialTransactions.amount, row.storedAmount.toFixed(2)),
          ),
        )
        .returning({ id: schema.FinancialTransactions.id });
      fixed = updated.length === 1;
    }

    report.push({ ...row, charged: charged?.major ?? null, verdict, fixed });
    if (verdict !== "OK") {
      console.log(
        `  ${verdict.padEnd(8)} ${row.kind.padEnd(10)} ${row.reference}  stored ${row.currency} ${row.storedAmount.toFixed(2)}` +
          (charged ? `  Paystack charged ${charged.currency} ${charged.major.toFixed(2)}` : "") +
          (fixed ? "  → FIXED" : ""),
      );
    }
    await sleep(DELAY_MS);
  }

  const count = (v: Verdict) => report.filter((r) => r.verdict === v).length;
  console.log(
    `\nSummary: ${count("OK")} OK · ${count("INFLATED")} inflated · ${count("MISMATCH")} other mismatch · ${count("UNKNOWN")} not found on Paystack`,
  );
  if (APPLY) console.log(`Fixed ${report.filter((r) => r.fixed).length} inflated transaction(s).`);
  else if (count("INFLATED")) console.log(`Nothing changed. Re-run with --apply to fix the ${count("INFLATED")} inflated transaction(s).`);

  const dir = path.join(process.cwd(), "temp");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `paystack-amount-repair-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`);
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  fs.writeFileSync(
    file,
    [
      ["transaction_id", "reference", "kind", "status", "currency", "stored_amount", "paystack_amount", "verdict", "fixed", "created_at"],
      ...report.map((r) => [
        r.id, r.reference, r.kind, r.status, r.currency, r.storedAmount.toFixed(2),
        r.charged?.toFixed(2) ?? "", r.verdict, r.fixed ? "yes" : "no", r.createdAt.toISOString(),
      ]),
    ]
      .map((line) => line.map(esc).join(","))
      .join("\n"),
  );
  console.log(`Report: ${file}`);

  await dbClient.pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await dbClient.pool.end().catch(() => {});
  process.exit(1);
});
