/** Queue health read from pg-boss's own tables: waiting, running and failed jobs per queue, and the failed-job list. */
import { sql } from "drizzle-orm";
import { rows } from "./common";

export interface QueueStat { name: string; module: string; waiting: number; active: number; failed: number; oldestSec: number }

/** Queues whose failed jobs can be run again without doing anything twice. Everything else says "fix first". */
export const SAFE_RETRY_QUEUES = new Set([
  "cleanup-expired-announcements", "audit-log-retention", "generate-monthly-report", "database-backup",
  "hr.clock-photo-purge", "hr.leavers-access",
  "pulse.health-sweep", "pulse.daily-checks", "pulse.hourly-readings", "pulse.heartbeat-sweep",
]);

export function moduleOf(queue: string): string {
  if (queue.startsWith("hr.")) return "People";
  if (queue.startsWith("studio")) return "Studio";
  if (queue.startsWith("finance")) return "Finance";
  if (queue.startsWith("pulse.")) return "Pulse";
  if (queue.startsWith("core.") || queue.startsWith("__pgboss")) return "Platform";
  return "UMS";
}

export async function hasPgBoss(): Promise<boolean> {
  const [r] = await rows<{ ok: boolean }>(sql`SELECT to_regclass('pgboss.job') IS NOT NULL AS ok`);
  return !!r?.ok;
}

export async function queueStats(): Promise<QueueStat[]> {
  if (!(await hasPgBoss())) return [];
  const out = await rows<{ name: string; waiting: string; active: string; failed: string; oldest: string }>(sql`
    SELECT q.name,
      count(j.id) FILTER (WHERE j.state IN ('created','retry') AND j.start_after <= now()) AS waiting,
      count(j.id) FILTER (WHERE j.state = 'active') AS active,
      count(j.id) FILTER (WHERE j.state = 'failed') AS failed,
      coalesce(extract(epoch FROM now() - min(j.created_on) FILTER (WHERE j.state IN ('created','retry') AND j.start_after <= now())), 0)::int AS oldest
    FROM pgboss.queue q LEFT JOIN pgboss.job j ON j.name = q.name
    WHERE q.name NOT LIKE '\_\_pgboss\_\_%'
    GROUP BY q.name ORDER BY q.name`);
  return out.map((r) => ({ name: r.name, module: moduleOf(r.name), waiting: Number(r.waiting), active: Number(r.active), failed: Number(r.failed), oldestSec: Number(r.oldest) }));
}

export interface FailedJob { id: string; queue: string; name: string; error: string; at: string; attempts: number; safeRetry: boolean }

const oneLine = (v: unknown): string => {
  const raw = typeof v === "string" ? v : v && typeof v === "object" ? String((v as { message?: unknown }).message ?? JSON.stringify(v)) : "";
  return raw.split("\n")[0].replace(/\s+/g, " ").slice(0, 200) || "No error was recorded";
};

export async function failedJobs(limit = 50): Promise<FailedJob[]> {
  if (!(await hasPgBoss())) return [];
  const out = await rows<{ id: string; name: string; output: unknown; retry_count: number; completed_on: Date | null; created_on: Date }>(sql`
    SELECT id, name, output, retry_count, completed_on, created_on FROM pgboss.job
    WHERE state = 'failed' AND coalesce(completed_on, created_on) > now() - interval '7 days'
    ORDER BY coalesce(completed_on, created_on) DESC LIMIT ${limit}`);
  return out.map((r) => ({ id: r.id, queue: r.name, name: r.name, error: oneLine(r.output), at: new Date(r.completed_on ?? r.created_on).toISOString(), attempts: r.retry_count + 1, safeRetry: SAFE_RETRY_QUEUES.has(r.name) }));
}
