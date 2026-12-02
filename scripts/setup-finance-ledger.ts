/**
 * Set up the YPF Finance ledger for YPF Ghana: legal entity, fiscal years
 * with monthly periods, the starter chart of accounts and default funds.
 *
 * Idempotent: existing entities, periods, accounts and funds are kept.
 * Migrations must already be applied.
 *
 *   DATABASE_URL='postgresql://…' LEDGER_YEARS='2026,2027' \
 *     npx tsx scripts/setup-finance-ledger.ts
 *
 * Afterwards, in the Finance app (or the API):
 *   1. Review the chart of accounts with the finance lead and auditors.
 *   2. Post opening balances as of the go-live date.
 *   3. Set the revenue sync start date (PUT /api/v1/finance/settings/revenue-sync-start-date).
 *   4. Draft and activate the manual-journal approval policy (two different people).
 */
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { systemActor } from "@/modules/core/public";
import { setupLedger } from "@/modules/finance/public";

async function main() {
  await dbClient.initialize();
  const thisYear = new Date().getUTCFullYear();
  const years = (process.env.LEDGER_YEARS ?? `${thisYear},${thisYear + 1}`)
    .split(",")
    .map((y) => Number(y.trim()))
    .filter((y) => Number.isInteger(y) && y >= 2020 && y <= 2100);
  if (years.length === 0) throw new Error("LEDGER_YEARS must list years such as 2026,2027");

  const result = await setupLedger({ years, actor: systemActor("setup-finance-ledger") });
  logger.info(
    { entity: result.entity.code, years: result.years, accountsAndFundsCreated: result.accountsAndFundsCreated },
    "Finance ledger is set up",
  );
  await dbClient.pool.end();
}

main().catch((err) => {
  logger.error(err, "Finance ledger setup failed");
  process.exit(1);
});
