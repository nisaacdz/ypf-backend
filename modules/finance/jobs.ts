import type PgBoss from "pg-boss";
import { eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { LegalEntities } from "@/modules/core/public";
import { syncRevenue } from "./services/revenueSync";
import { flagOverdueAdvances } from "./services/advances";

export const FinanceQueues = {
  REVENUE_SYNC: "finance-revenue-sync",
  ADVANCES_OVERDUE: "finance-advances-overdue",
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
}
