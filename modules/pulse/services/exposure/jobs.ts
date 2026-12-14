import type PgBoss from "pg-boss";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import logger from "@/configs/logger";
import { PulseAssets } from "../../db/schema/exposure";
import { db } from "./common";
import { runCheck, withdrawProof } from "./ownership";
import { recordPostureSnapshot } from "./posture";
import { runBuiltinScan } from "./scans/runner";
import { slaSweep } from "./sweep";

export const ExposureQueues = { SCAN: "pulse.exposure.scan", SLA: "pulse.exposure.sla", POSTURE: "pulse.exposure.posture" } as const;

/** Re-checks the proof of every web asset: if the record or file is gone (the domain moved on), scanning stops. Errors never withdraw proof. */
export async function recheckProofs(): Promise<number> {
  const rows = await db().select().from(PulseAssets).where(and(isNull(PulseAssets.archivedAt), isNotNull(PulseAssets.verifiedAt), inArray(PulseAssets.verifyMethod, ["dns_txt", "well_known"])));
  let withdrawn = 0;
  for (const a of rows) {
    const r = await runCheck(a, a.verifyMethod as "dns_txt" | "well_known");
    if (!r.found && r.definite) {
      await withdrawProof(a, r.reason);
      withdrawn++;
    }
  }
  return withdrawn;
}

/** Nightly: every proven web asset, one after another. One failing site never stops the rest. */
export async function scanAllProven(): Promise<{ scanned: number; failed: number }> {
  await recheckProofs();
  const rows = await db().select().from(PulseAssets).where(and(isNull(PulseAssets.archivedAt), isNotNull(PulseAssets.verifiedAt), inArray(PulseAssets.type, ["domain", "app", "host"]), eq(PulseAssets.exposure, "internet")));
  let failed = 0;
  for (const a of rows) {
    try {
      await runBuiltinScan(a, { trigger: "schedule" });
    } catch (err) {
      failed++;
      logger.warn({ asset: a.name, err: (err as Error).message }, "Pulse nightly scan failed for an asset");
    }
  }
  return { scanned: rows.length - failed, failed };
}

/** Wired from configs/jobs/workers.ts. */
export async function registerPulseExposureJobs(boss: PgBoss): Promise<void> {
  for (const q of Object.values(ExposureQueues)) await boss.createQueue(q);
  await boss.work(ExposureQueues.SCAN, { batchSize: 1 }, async () => void logger.info(await scanAllProven(), "Pulse nightly exposure scan done"));
  await boss.work(ExposureQueues.SLA, { batchSize: 1 }, async () => void logger.info(await slaSweep(), "Pulse finding deadlines checked"));
  await boss.work(ExposureQueues.POSTURE, { batchSize: 1 }, async () => void logger.info({ score: await recordPostureSnapshot() }, "Pulse posture recorded"));
  await boss.schedule(ExposureQueues.SCAN, "30 1 * * *", {}, { tz: "Africa/Accra" });
  await boss.schedule(ExposureQueues.SLA, "0 7,15 * * *", {}, { tz: "Africa/Accra" });
  await boss.schedule(ExposureQueues.POSTURE, "55 23 * * *", {}, { tz: "Africa/Accra" });
}
