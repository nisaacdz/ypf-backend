import dbClient from "@/configs/db";
import redisClient from "@/configs/redis";
import variables from "@/configs/env";
import logger from "@/configs/logger";

/**
 * Deep-readiness checks exposed at GET /healthz.
 *
 * Each check is wrapped in `withTimeout` so a slow vendor can't make the
 * whole probe hang past a reasonable threshold (uptime monitors get
 * impatient). Failures are caught + reported as `ok: false` rather than
 * thrown — every dep contributes its own row, the consumer aggregates.
 *
 * Auth is intentionally none: the response carries no secret data and a
 * 503 here is what tells your monitor to page someone.
 */

type CheckResult = {
  name: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
};

const HEALTHZ_DEP_TIMEOUT_MS = 4000;

async function withTimeout<T>(p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(
        () => reject(new Error(`Timed out after ${HEALTHZ_DEP_TIMEOUT_MS}ms`)),
        HEALTHZ_DEP_TIMEOUT_MS,
      ),
    ),
  ]);
}

async function timed(
  name: string,
  fn: () => Promise<unknown>,
): Promise<CheckResult> {
  const start = Date.now();
  try {
    await withTimeout(fn());
    return { name, ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return {
      name,
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function pingDb() {
  // SELECT 1 against the live pool — confirms the connection is alive and
  // the credentials are still valid.
  await dbClient.db.execute("select 1 as ok");
}

async function pingRedis() {
  const r = (redisClient as unknown as { _redis?: { ping: () => Promise<string> } })
    ._redis;
  if (!r) {
    // Redis is optional; treat absent client as "not configured" rather
    // than a failure. Returning here keeps the overall probe green.
    return;
  }
  await r.ping();
}

async function pingPaystack() {
  // /transaction/totals is a cheap auth-required endpoint; we don't need
  // its response, just a 200 status. If the key is wrong/expired we'll
  // see 401 here before customers see it on checkout.
  const res = await fetch("https://api.paystack.co/transaction/totals", {
    headers: {
      Authorization: `Bearer ${variables.services.paystack.secretKey}`,
    },
  });
  if (!res.ok) {
    throw new Error(`Paystack returned ${res.status}`);
  }
}

async function pingArkesel() {
  const apiKey = variables.services.arkesel.apiKey;
  if (!apiKey) {
    // Not configured — skip (matches Redis behaviour).
    return;
  }
  const url = `${variables.services.arkesel.baseUrl.replace(/\/+$/, "")}/clients/balance-details`;
  const res = await fetch(url, {
    headers: { "api-key": apiKey },
  });
  if (!res.ok) {
    throw new Error(`Arkesel returned ${res.status}`);
  }
}

export async function runReadinessChecks(): Promise<{
  ok: boolean;
  timestamp: string;
  checks: CheckResult[];
}> {
  const checks = await Promise.all([
    timed("db", pingDb),
    timed("redis", pingRedis),
    timed("paystack", pingPaystack),
    timed("arkesel", pingArkesel),
  ]);

  const ok = checks.every((c) => c.ok);
  if (!ok) {
    logger.warn({ checks }, "/healthz reports degraded dependencies");
  }

  return {
    ok,
    timestamp: new Date().toISOString(),
    checks,
  };
}

// ─── Background-job heartbeats ─────────────────────────────────────────────

export type JobHeartbeat = {
  queue: string;
  cron: string;
  lastSucceededAt: string | null;
  lastFailedAt: string | null;
  /** Longest gap allowed between successes before the job counts as overdue. */
  expectedEveryMinutes: number;
  overdue: boolean;
};

/**
 * How often a cron should succeed, roughly: "every n minutes" crons, hourly,
 * monthly (a fixed day of the month) and everything else daily. Twice that
 * gap (plus a little) is allowed before a job is called overdue.
 */
export function expectedEveryMinutes(cron: string): number {
  const [minute = "*", hour = "*", dayOfMonth = "*"] = cron.trim().split(/\s+/);
  const step = /^\*\/(\d+)$/.exec(minute);
  if (step) return Number(step[1]);
  if (minute === "*") return 1;
  if (hour === "*") return 60;
  if (dayOfMonth !== "*") return 31 * 24 * 60;
  return 24 * 60;
}

export function isOverdue(lastSucceededAt: Date | null, scheduledSince: Date, everyMinutes: number, now = new Date()): boolean {
  const allowanceMs = (everyMinutes * 2 + 10) * 60_000;
  const since = lastSucceededAt ?? scheduledSince;
  // Raw SQL can hand back timestamps as text, so read them as dates here.
  return now.getTime() - new Date(since).getTime() > allowanceMs;
}

/**
 * Last success and failure of every scheduled job, from pg-boss's own tables
 * (finished jobs move from pgboss.job to pgboss.archive, so both are read).
 */
export async function jobHeartbeats(now = new Date()): Promise<JobHeartbeat[]> {
  const rows = (await dbClient.pool`
    SELECT s.name, s.cron, s.created_on AS "scheduledSince",
      (SELECT max(j.completed_on) FROM (
         SELECT completed_on FROM pgboss.job WHERE name = s.name AND state = 'completed'
         UNION ALL
         SELECT completed_on FROM pgboss.archive WHERE name = s.name AND state = 'completed'
       ) j) AS "lastSucceededAt",
      (SELECT max(j.completed_on) FROM (
         SELECT completed_on FROM pgboss.job WHERE name = s.name AND state = 'failed'
         UNION ALL
         SELECT completed_on FROM pgboss.archive WHERE name = s.name AND state = 'failed'
       ) j) AS "lastFailedAt"
    FROM pgboss.schedule s
    ORDER BY s.name
  `) as Array<{ name: string; cron: string; scheduledSince: Date; lastSucceededAt: Date | null; lastFailedAt: Date | null }>;

  return rows.map((r) => {
    const every = expectedEveryMinutes(r.cron);
    return {
      queue: r.name,
      cron: r.cron,
      lastSucceededAt: r.lastSucceededAt ? new Date(r.lastSucceededAt).toISOString() : null,
      lastFailedAt: r.lastFailedAt ? new Date(r.lastFailedAt).toISOString() : null,
      expectedEveryMinutes: every,
      overdue: isOverdue(r.lastSucceededAt, r.scheduledSince, every, now),
    };
  });
}
