import type PgBoss from "pg-boss";
import logger from "@/configs/logger";
import { purgeOldPhotos } from "./services/clock";

export const HrQueues = {
  CLOCK_PHOTO_PURGE: "hr.clock-photo-purge",
} as const;

export async function registerHrJobs(boss: PgBoss): Promise<void> {
  // 2am daily: delete clock-in selfies older than the keep period.
  await boss.createQueue(HrQueues.CLOCK_PHOTO_PURGE);
  await boss.work(HrQueues.CLOCK_PHOTO_PURGE, { batchSize: 1 }, async () => {
    const n = await purgeOldPhotos();
    if (n) logger.info({ cleared: n }, "Old clock-in selfies deleted");
  });
  await boss.schedule(HrQueues.CLOCK_PHOTO_PURGE, "0 2 * * *", {}, { tz: "Africa/Accra" });
}
