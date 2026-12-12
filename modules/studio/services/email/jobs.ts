import type PgBoss from "pg-boss";
import logger from "@/configs/logger";
import { runEmailDigest } from "./digest";

export const StudioEmailQueues = { NOTIFY: "studio.notify-email" } as const;

/** Every 10 minutes: email the people who switched Email on for some Studio updates (services/email/digest.ts). */
export async function registerStudioEmailJobs(boss: PgBoss): Promise<void> {
  await boss.createQueue(StudioEmailQueues.NOTIFY);
  await boss.work(StudioEmailQueues.NOTIFY, { batchSize: 1 }, async () => {
    const r = await runEmailDigest();
    if (r.emails) logger.info(r, "Studio notification emails sent");
  });
  await boss.schedule(StudioEmailQueues.NOTIFY, "*/10 * * * *", {}, { tz: "Africa/Accra" });
}
