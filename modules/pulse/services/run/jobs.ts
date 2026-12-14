/** Jobs & backups page: queues, failed jobs with safe retry, run-now, restore drills, and the whole page's data. */
import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import jobDispatcher from "@/configs/jobs/dispatcher";
import { ApiError } from "@/shared/types";
import { PulseHeartbeats, PulseRestoreDrills } from "../../db/schema";
import { raiseAlert, resolveAlert } from "../alertHub";
import { auditPulse, DAY, notFound, rows, type Caller } from "./common";
import { backupRhythm, listHeartbeats, type HeartbeatDto } from "./heartbeats";
import { latestIntegrity } from "./integrity";
import { failedJobs, hasPgBoss, queueStats, SAFE_RETRY_QUEUES } from "./queues";

export const DrillInput = z.object({ minutes: z.number().int().min(1).max(10_000), ok: z.boolean(), note: z.string().trim().max(300).default("") });

export async function drillList() {
  return (await dbClient.db.select().from(PulseRestoreDrills).orderBy(desc(PulseRestoreDrills.at)).limit(12)).map((d) => ({ id: d.id, at: d.at.toISOString(), by: d.by ?? "", minutes: d.minutes, ok: d.ok, note: d.note }));
}

/** Advice only (never an action): backups that run less often than daily lose up to that long of work if the database is lost. */
function backupAdvice(r: { slow: boolean; schedule: string; everyMin: number }): { title: string; body: string } | null {
  if (!r.slow) return null;
  const every = r.everyMin >= 25 * 24 * 60 ? "monthly" : r.everyMin >= 6 * 24 * 60 ? "weekly" : "every few days";
  return {
    title: `Backups run ${every}: consider daily`,
    body: `The database backup runs ${r.schedule.toLowerCase()}. If the database were lost, everything since the last backup would be gone: up to ${every === "monthly" ? "a month" : every === "weekly" ? "a week" : "a few days"} of members, payments and records. A daily backup would keep that to a day. Ask the engineer who looks after the servers to change the schedule; Pulse only advises and never changes it.`,
  };
}

export async function jobsData() {
  const [heartbeats, queues, failed, drills, integrity, rhythm] = await Promise.all([listHeartbeats(), queueStats(), failedJobs(), drillList(), latestIntegrity(), backupRhythm()]);
  return { heartbeats, queues, failed, drills, integrity: integrity.latest, integrityHistory: integrity.history, backupRhythm: { ...rhythm, recommendation: backupAdvice(rhythm) } };
}

/** Runs a failed job again, only for queues on the allow-list (running them twice does no harm). */
export async function retryJob(caller: Caller, id: string): Promise<void> {
  const [j] = (await hasPgBoss()) ? await rows<{ name: string; state: string; data: object | null }>(sql`SELECT name, state, data FROM pgboss.job WHERE id = ${id}::uuid`) : [];
  if (!j || j.state !== "failed") throw notFound("Failed job");
  if (!SAFE_RETRY_QUEUES.has(j.name)) throw new ApiError("This job isn't marked safe to retry (it may send something twice). Fix the cause first.", 409, "NOT_SAFE_TO_RETRY");
  // Send the same work again as a new job. pg-boss's own retry call isn't in the version the lockfile pins, and this works on every version.
  await jobDispatcher.client.send(j.name, j.data ?? {});
  await auditPulse(dbClient.db, caller, "job.retried", { type: "job", id }, { queue: j.name });
}

/** "Run now" for a late scheduled job: sends one run of an allow-listed queue. Check-in jobs run elsewhere. */
export async function runHeartbeat(caller: Caller, key: string): Promise<HeartbeatDto> {
  const [h] = await dbClient.db.select().from(PulseHeartbeats).where(eq(PulseHeartbeats.key, key));
  if (!h) throw notFound("Job");
  if (h.source !== "pgboss" || !h.queue) throw new ApiError("Pulse can't start this one. It runs on its own server and checks in when it finishes.", 409, "RUNS_ELSEWHERE");
  if (!SAFE_RETRY_QUEUES.has(h.queue)) throw new ApiError("This job isn't marked safe to run by hand (it may send something twice).", 409, "NOT_SAFE_TO_RETRY");
  await jobDispatcher.client.send(h.queue, {});
  await auditPulse(dbClient.db, caller, "job.run_now", { type: "heartbeat", id: h.id }, { queue: h.queue });
  return (await listHeartbeats()).find((x) => x.key === key)!;
}

export async function recordDrill(caller: Caller, input: z.infer<typeof DrillInput>) {
  await dbClient.db.transaction(async (tx) => {
    const [d] = await tx.insert(PulseRestoreDrills).values({ by: caller.constituentId ?? null, minutes: input.minutes, ok: input.ok, note: input.note }).returning({ id: PulseRestoreDrills.id });
    await auditPulse(tx, caller, "restore_drill.recorded", { type: "restore_drill", id: d.id }, { ok: input.ok, minutes: input.minutes });
  });
  await syncDrillAlert();
}

/** Amber after 90 days without a passed restore test. */
export async function syncDrillAlert(): Promise<void> {
  const [last] = await dbClient.db.select().from(PulseRestoreDrills).where(eq(PulseRestoreDrills.ok, true)).orderBy(desc(PulseRestoreDrills.at)).limit(1);
  const days = last ? Math.floor((Date.now() - last.at.getTime()) / DAY) : null;
  if (days !== null && days <= 90) return resolveAlert("backup:drill", "A restore test passed");
  await raiseAlert({ kind: "backup", severity: "medium", title: days === null ? "No restore test has been recorded" : `The last restore test was ${days} days ago`, detail: "A backup that has never been restored isn't trusted. Restore the latest backup to a spare server and record it.", dedupeKey: "backup:drill", href: "/jobs" });
}
