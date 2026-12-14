/** The pg-boss jobs of the run area, registered from configs/jobs/workers.ts through "@/modules/pulse/public". */
import type PgBoss from "pg-boss";
import logger from "@/configs/logger";
import { pruneResults, sweepAll } from "./checker";
import { readAllNow } from "./credits";
import { syncExpiryAlerts } from "./expiry";
import { discoverScheduled, sweepHeartbeats } from "./heartbeats";
import { runIntegrity } from "./integrity";
import { syncDrillAlert } from "./jobs";
import { registerRunHubs } from "./hubs";
import { registerRunSources } from "./overview";
import { seedRunDefaults } from "./seed";

export const PulseRunQueues = {
  HEALTH_SWEEP: "pulse.health-sweep",
  HOURLY: "pulse.hourly-readings",
  HEARTBEAT_SWEEP: "pulse.heartbeat-sweep",
  DAILY: "pulse.daily-checks",
} as const;

async function guarded(name: string, fn: () => Promise<unknown>) {
  try { await fn(); } catch (e) { logger.error({ err: e, job: name }, "A Pulse job failed"); throw e; }
}

export async function registerPulseRunJobs(boss: PgBoss): Promise<void> {
  await seedRunDefaults().catch((e) => logger.error({ err: e }, "Pulse could not set up its default services"));
  await discoverScheduled().catch(() => undefined);
  registerRunSources();
  registerRunHubs();
  const Q = PulseRunQueues;
  for (const q of Object.values(Q)) await boss.createQueue(q);

  // Every minute: run every service's checks.
  await boss.work(Q.HEALTH_SWEEP, { batchSize: 1 }, () => guarded(Q.HEALTH_SWEEP, sweepAll));
  await boss.schedule(Q.HEALTH_SWEEP, "* * * * *", {}, { singletonKey: "sweep" });
  // Every 5 minutes: late-job alarms.
  await boss.work(Q.HEARTBEAT_SWEEP, { batchSize: 1 }, () => guarded(Q.HEARTBEAT_SWEEP, async () => { await discoverScheduled(); await sweepHeartbeats(); }));
  await boss.schedule(Q.HEARTBEAT_SWEEP, "*/5 * * * *", {});
  // Hourly: credits and quotas, expiry warnings.
  await boss.work(Q.HOURLY, { batchSize: 1 }, () => guarded(Q.HOURLY, async () => { await readAllNow(); await syncExpiryAlerts(); }));
  await boss.schedule(Q.HOURLY, "5 * * * *", {});
  // Nightly 02:45 Accra: integrity checks, restore-test reminder, old results pruned.
  await boss.work(Q.DAILY, { batchSize: 1 }, () => guarded(Q.DAILY, async () => { await runIntegrity(); await syncDrillAlert(); await pruneResults(); }));
  await boss.schedule(Q.DAILY, "45 2 * * *", {}, { tz: "Africa/Accra" });
  logger.info("Pulse run jobs scheduled");
}
