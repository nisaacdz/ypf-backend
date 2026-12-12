import type PgBoss from "pg-boss";
import logger from "@/configs/logger";
import { previousMonth, publishMonthlySpend } from "./report";

export const StudioAiQueues = {
  AI_SPEND_REPORT: "studio.ai-spend-report",
} as const;

/**
 * The AI-budget area's scheduled job. Wire it in configs/jobs/workers.ts next to registerHrJobs:
 *   import { registerStudioAiJobs } from "@/modules/studio/services/ai/jobs"; ... await registerStudioAiJobs(boss);
 */
export async function registerStudioAiJobs(boss: PgBoss): Promise<void> {
  // 03:30 on the 1st: last month's AI spend goes to Finance (once; safe to run again).
  await boss.createQueue(StudioAiQueues.AI_SPEND_REPORT);
  await boss.work(StudioAiQueues.AI_SPEND_REPORT, { batchSize: 1 }, async () => {
    const r = await publishMonthlySpend(previousMonth());
    logger.info({ month: r.summary.month, published: r.published, totalGhs: r.summary.totalGhs }, "Studio AI spend reported");
  });
  await boss.schedule(StudioAiQueues.AI_SPEND_REPORT, "30 3 1 * *", {}, { tz: "Africa/Accra" });
}
