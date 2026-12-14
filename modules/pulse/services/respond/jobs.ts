import type PgBoss from "pg-boss";
import { sendWeeklyDigest } from "./digest";

export const PulseRespondQueues = { WEEKLY_DIGEST: "pulse.weekly-digest" } as const;

/**
 * The respond area's scheduled job. Wired in configs/jobs/workers.ts next to registerStudioAiJobs:
 *   import { registerPulseRespondJobs } from "@/modules/pulse/public"; ... await registerPulseRespondJobs(boss);
 */
export async function registerPulseRespondJobs(boss: PgBoss): Promise<void> {
  await boss.createQueue(PulseRespondQueues.WEEKLY_DIGEST);
  await boss.work(PulseRespondQueues.WEEKLY_DIGEST, { batchSize: 1 }, async () => void (await sendWeeklyDigest()));
  // Monday 07:30 Accra. Safe to run twice: one digest per person per week.
  await boss.schedule(PulseRespondQueues.WEEKLY_DIGEST, "30 7 * * 1", {}, { tz: "Africa/Accra" });
}
