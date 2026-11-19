import type PgBoss from "pg-boss";
import { eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { LegalEntities } from "@/modules/core/public";
import { syncRevenue } from "./services/revenueSync";

export const FinanceQueues = {
  REVENUE_SYNC: "finance-revenue-sync",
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
}
