import type PgBoss from "pg-boss";
import logger from "@/configs/logger";
import { runDueAutomations, runScheduledRule } from "./services/automations";
import { purgeOldPhotos } from "./services/clock";

export const HrQueues = {
  CLOCK_PHOTO_PURGE: "hr.clock-photo-purge",
  LEAVERS_ACCESS: "hr.leavers-access",
  AUTOMATIONS: "hr.automations",
} as const;

export async function registerHrJobs(boss: PgBoss): Promise<void> {
  // 2am daily: delete clock-in selfies older than the keep period.
  await boss.createQueue(HrQueues.CLOCK_PHOTO_PURGE);
  await boss.work(HrQueues.CLOCK_PHOTO_PURGE, { batchSize: 1 }, async () => {
    const n = await purgeOldPhotos();
    if (n) logger.info({ cleared: n }, "Old clock-in selfies deleted");
  });
  await boss.schedule(HrQueues.CLOCK_PHOTO_PURGE, "0 2 * * *", {}, { tz: "Africa/Accra" });

  // 00:15 daily: leavers whose last day has ended lose every staff role and
  // session (the "Remove access on the last day" automation; HR can switch it off).
  await boss.createQueue(HrQueues.LEAVERS_ACCESS);
  await boss.work(HrQueues.LEAVERS_ACCESS, { batchSize: 1 }, async () => {
    const r = await runScheduledRule("revoke-access");
    if (r?.count) logger.info({ leavers: r.count }, "Leavers' access removed");
  });
  await boss.schedule(HrQueues.LEAVERS_ACCESS, "15 0 * * *", {}, { tz: "Africa/Accra" });

  // 06:00 daily: the day's People automations (each rule says which days it runs).
  await boss.createQueue(HrQueues.AUTOMATIONS);
  await boss.work(HrQueues.AUTOMATIONS, { batchSize: 1 }, async () => {
    const out = await runDueAutomations();
    const failed = out.filter((r) => r.error);
    if (failed.length) logger.warn({ failed }, "Some People automations failed");
    else logger.info({ ran: out.length }, "People automations ran");
  });
  await boss.schedule(HrQueues.AUTOMATIONS, "0 6 * * *", {}, { tz: "Africa/Accra" });
}
