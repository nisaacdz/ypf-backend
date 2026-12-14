/**
 * Background jobs of the defence area (wired in configs/jobs/workers.ts through modules/pulse/public.ts):
 *   pulse.defence-tick   every minute: write buffered signals, run the detection rules, escalate unacknowledged alerts
 *   pulse.defence-daily  06:30 Accra: trim old signals, write the daily security digest
 */
import type PgBoss from "pg-boss";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { PulseDefenceState } from "../../db/schema/security";
import { escalateDue } from "./alertRouting";
import { runDetection } from "./detection";
import { buildDigest } from "./digest";
import { flushEdge } from "./edge";
import { refreshEnforcement } from "./enforcement";
import { pruneSignals } from "./signals";
import { wireDefence, wireDefenceEvents } from "./wire";

export const DefenceQueues = { TICK: "pulse.defence-tick", DAILY: "pulse.defence-daily" } as const;

export async function defenceTick(): Promise<{ matches: number; escalated: number }> {
  await flushEdge();
  await refreshEnforcement();
  const matches = await runDetection();
  const escalated = await escalateDue();
  return { matches, escalated };
}

export async function defenceDaily(): Promise<void> {
  const pruned = await pruneSignals();
  const digest = await buildDigest();
  await dbClient.db.insert(PulseDefenceState).values({ key: "digest.last", value: { ...digest, generatedAt: new Date().toISOString() } }).onConflictDoUpdate({ target: PulseDefenceState.key, set: { value: { ...digest, generatedAt: new Date().toISOString() }, updatedAt: new Date() } });
  logger.info({ pruned }, "Pulse daily security digest written");
}

export async function registerPulseDefenceJobs(boss: PgBoss): Promise<void> {
  wireDefence();
  wireDefenceEvents();
  for (const q of Object.values(DefenceQueues)) await boss.createQueue(q);
  await boss.work(DefenceQueues.TICK, { batchSize: 1 }, async () => {
    const r = await defenceTick();
    if (r.matches || r.escalated) logger.info(r, "Pulse detection ran");
  });
  await boss.work(DefenceQueues.DAILY, { batchSize: 1 }, async () => void (await defenceDaily()));
  await boss.schedule(DefenceQueues.TICK, "* * * * *", {}, { tz: "Africa/Accra" });
  await boss.schedule(DefenceQueues.DAILY, "30 6 * * *", {}, { tz: "Africa/Accra" });
}
