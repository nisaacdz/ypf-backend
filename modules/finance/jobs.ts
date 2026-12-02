import type PgBoss from "pg-boss";
import { eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { LegalEntities } from "@/modules/core/public";
import { syncRevenue } from "./services/revenueSync";
import { flagOverdueAdvances } from "./services/advances";
import { pollPayments, publishPaymentDigest } from "./services/payments";

export const FinanceQueues = {
  REVENUE_SYNC: "finance-revenue-sync",
  ADVANCES_OVERDUE: "finance-advances-overdue",
  PAYMENTS_POLL: "finance-payments-poll",
  PAYMENTS_DIGEST: "finance-payments-digest",
} as const;

/** Posts completed donations, dues and shop payments to the ledger every 15 minutes. */
export async function registerFinanceJobs(boss: PgBoss): Promise<void> {
  await boss.createQueue(FinanceQueues.REVENUE_SYNC);
  await boss.work(FinanceQueues.REVENUE_SYNC, { batchSize: 1 }, async () => {
    const entities = await dbClient.db.select().from(LegalEntities).where(eq(LegalEntities.active, true));
    for (const e of entities) {
      const r = await syncRevenue(e.id);
      if (r.posted || r.reversed || r.exceptions) logger.info({ entity: e.code, ...r }, "Revenue sync");
    }
  });
  await boss.schedule(FinanceQueues.REVENUE_SYNC, "*/15 * * * *", {}, { tz: "Africa/Accra" });

  // Daily 7am: flag cash advances past their retirement date (event for reminders).
  await boss.createQueue(FinanceQueues.ADVANCES_OVERDUE);
  await boss.work(FinanceQueues.ADVANCES_OVERDUE, { batchSize: 1 }, async () => {
    const n = await flagOverdueAdvances();
    if (n) logger.info({ flagged: n }, "Overdue cash advances flagged");
  });
  await boss.schedule(FinanceQueues.ADVANCES_OVERDUE, "0 7 * * *", {}, { tz: "Africa/Accra" });

  // Every 5 minutes: send queued supplier payments, check on pending transfers.
  await boss.createQueue(FinanceQueues.PAYMENTS_POLL);
  await boss.work(FinanceQueues.PAYMENTS_POLL, { batchSize: 1 }, async () => {
    const r = await pollPayments();
    if (r.dispatched || r.failed) logger.info(r, "Supplier payments polled");
  });
  await boss.schedule(FinanceQueues.PAYMENTS_POLL, "*/5 * * * *", {}, { tz: "Africa/Accra" });

  // 6pm daily: payments digest for treasury.
  await boss.createQueue(FinanceQueues.PAYMENTS_DIGEST);
  await boss.work(FinanceQueues.PAYMENTS_DIGEST, { batchSize: 1 }, async () => {
    const entities = await dbClient.db.select().from(LegalEntities).where(eq(LegalEntities.active, true));
    for (const e of entities) {
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: e.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
      await publishPaymentDigest(e.id, today);
    }
  });
  await boss.schedule(FinanceQueues.PAYMENTS_DIGEST, "0 18 * * *", {}, { tz: "Africa/Accra" });
}
