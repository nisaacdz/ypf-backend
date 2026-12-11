import type PgBoss from "pg-boss";
import logger from "@/configs/logger";
import { runDue } from "./publish";

export const StudioPublishingQueues = {
  PUBLISH_DUE: "studio.publish-due",
} as const;

/**
 * The scheduler: once a minute it publishes every scheduled channel whose time has come
 * (retrying with a back-off, checking the consent gate and the approval again each time).
 * Wired in configs/jobs/workers.ts next to registerStudioAiJobs.
 */
export async function registerStudioPublishingJobs(boss: PgBoss): Promise<void> {
  await boss.createQueue(StudioPublishingQueues.PUBLISH_DUE);
  await boss.work(StudioPublishingQueues.PUBLISH_DUE, { batchSize: 1 }, async () => {
    const n = await runDue();
    if (n) logger.info({ channels: n }, "Studio scheduled posts processed");
  });
  await boss.schedule(StudioPublishingQueues.PUBLISH_DUE, "* * * * *", {}, { tz: "Africa/Accra" });
}
