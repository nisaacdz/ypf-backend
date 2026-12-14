/** Numbers worked out from the stored check results: response-time series, uptime windows, daily bars, p95 and the error budget. */
import { sql } from "drizzle-orm";
import { rows, uuidList, round1 } from "./common";

/** Results that count: the service's primary check, outside planned maintenance. */
const COUNTED = sql`c.primary_check AND NOT EXISTS (SELECT 1 FROM pulse.maintenance m WHERE m.service_id = r.service_id AND m.cancelled_at IS NULL AND r.at >= m.starts_at AND r.at < m.ends_at)`;

/** Response time each minute for the last `minutes`, oldest first (null = failed or no check). */
export async function latencySeries(serviceIds: string[], minutes = 60): Promise<Map<string, (number | null)[]>> {
  const out = new Map<string, (number | null)[]>(serviceIds.map((id) => [id, Array(minutes).fill(null)]));
  if (!serviceIds.length) return out;
  const found = await rows<{ service_id: string; ago: string; lat: string | null; ok: boolean }>(sql`
    SELECT r.service_id, floor(extract(epoch FROM now() - r.at) / 60)::int AS ago, round(avg(r.latency_ms) FILTER (WHERE r.ok)) AS lat, bool_and(r.ok) AS ok
    FROM pulse.check_results r JOIN pulse.checks c ON c.id = r.check_id
    WHERE c.primary_check AND r.service_id IN (${uuidList(serviceIds)}) AND r.at > now() - make_interval(mins => ${minutes})
    GROUP BY 1, 2`);
  for (const f of found) {
    const idx = minutes - 1 - Number(f.ago);
    if (idx >= 0 && idx < minutes && f.ok && f.lat !== null) out.get(f.service_id)![idx] = Number(f.lat);
  }
  return out;
}

export interface UptimeWindows { h24: number | null; d7: number | null; d30: number | null; failed24: number; failed30: number }
const pct = (ok: string | number | null, total: string | number | null): number | null => (Number(total) > 0 ? Math.round((Number(ok) / Number(total)) * 10000) / 100 : null);

export async function uptimeWindows(serviceIds: string[]): Promise<Map<string, UptimeWindows>> {
  const out = new Map<string, UptimeWindows>(serviceIds.map((id) => [id, { h24: null, d7: null, d30: null, failed24: 0, failed30: 0 }]));
  if (!serviceIds.length) return out;
  const found = await rows<Record<string, string>>(sql`
    SELECT r.service_id,
      count(*) FILTER (WHERE r.ok AND r.at > now() - interval '24 hours') AS ok24, count(*) FILTER (WHERE r.at > now() - interval '24 hours') AS n24,
      count(*) FILTER (WHERE r.ok AND r.at > now() - interval '7 days') AS ok7, count(*) FILTER (WHERE r.at > now() - interval '7 days') AS n7,
      count(*) FILTER (WHERE r.ok) AS ok30, count(*) AS n30
    FROM pulse.check_results r JOIN pulse.checks c ON c.id = r.check_id
    WHERE r.service_id IN (${uuidList(serviceIds)}) AND r.at > now() - interval '30 days' AND ${COUNTED}
    GROUP BY 1`);
  for (const f of found) out.set(f.service_id, { h24: pct(f.ok24, f.n24), d7: pct(f.ok7, f.n7), d30: pct(f.ok30, f.n30), failed24: Number(f.n24) - Number(f.ok24), failed30: Number(f.n30) - Number(f.ok30) });
  return out;
}

/** Uptime % for each of the last `days` days (UTC), oldest first; null where nothing was checked. */
export async function dailyUptime(serviceIds: string[], days = 30): Promise<Map<string, (number | null)[]>> {
  const out = new Map<string, (number | null)[]>(serviceIds.map((id) => [id, Array(days).fill(null)]));
  if (!serviceIds.length) return out;
  const found = await rows<{ service_id: string; ago: number; ok: string; n: string }>(sql`
    SELECT r.service_id, (current_date - (r.at AT TIME ZONE 'UTC')::date)::int AS ago, count(*) FILTER (WHERE r.ok) AS ok, count(*) AS n
    FROM pulse.check_results r JOIN pulse.checks c ON c.id = r.check_id
    WHERE r.service_id IN (${uuidList(serviceIds)}) AND r.at > now() - make_interval(days => ${days + 1}) AND ${COUNTED}
    GROUP BY 1, 2`);
  for (const f of found) { const idx = days - 1 - Number(f.ago); if (idx >= 0 && idx < days) out.get(f.service_id)![idx] = pct(f.ok, f.n); }
  return out;
}

/** 95th-percentile response time of successful primary checks between two instants. */
export async function p95Between(serviceIds: string[], from: Date, to: Date): Promise<Map<string, { p95: number | null; n: number; failed: number }>> {
  const out = new Map<string, { p95: number | null; n: number; failed: number }>();
  if (!serviceIds.length) return out;
  const found = await rows<{ service_id: string; p95: string | null; n: string; failed: string }>(sql`
    SELECT r.service_id, round(percentile_cont(0.95) WITHIN GROUP (ORDER BY r.latency_ms) FILTER (WHERE r.ok)) AS p95, count(*) AS n, count(*) FILTER (WHERE NOT r.ok) AS failed
    FROM pulse.check_results r JOIN pulse.checks c ON c.id = r.check_id
    WHERE r.service_id IN (${uuidList(serviceIds)}) AND c.primary_check AND r.at >= ${from.toISOString()}::timestamptz AND r.at < ${to.toISOString()}::timestamptz
    GROUP BY 1`);
  for (const f of found) out.set(f.service_id, { p95: f.p95 === null ? null : Number(f.p95), n: Number(f.n), failed: Number(f.failed) });
  return out;
}

/** Failed primary checks per hour for the last `hours`, per service (oldest first). */
export async function failuresPerHour(serviceIds: string[], hours = 48): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>(serviceIds.map((id) => [id, Array(hours).fill(0)]));
  if (!serviceIds.length) return out;
  const found = await rows<{ service_id: string; ago: number; failed: string }>(sql`
    SELECT r.service_id, floor(extract(epoch FROM now() - r.at) / 3600)::int AS ago, count(*) AS failed
    FROM pulse.check_results r JOIN pulse.checks c ON c.id = r.check_id
    WHERE c.primary_check AND NOT r.ok AND r.service_id IN (${uuidList(serviceIds)}) AND r.at > now() - make_interval(hours => ${hours})
    GROUP BY 1, 2`);
  for (const f of found) { const idx = hours - 1 - Number(f.ago); if (idx >= 0 && idx < hours) out.get(f.service_id)![idx] = Number(f.failed); }
  return out;
}

export interface Slo { target: number; uptime30: number | null; budgetMinutes: number; usedMinutes: number; remainingPct: number | null; burn24h: number | null; meeting: boolean | null }
/** Error budget over 30 days: what the target allows, what failed checks have used (a failed check = 1 minute), and how fast the last day burned it. */
export function sloOf(target: number, w: UptimeWindows): Slo {
  const budget = round1((1 - target / 100) * 30 * 24 * 60);
  const burn = budget > 0 ? round1((w.failed24 / budget) * 100) : null;
  return { target, uptime30: w.d30, budgetMinutes: budget, usedMinutes: w.failed30, remainingPct: budget > 0 ? Math.max(0, Math.round((1 - w.failed30 / budget) * 1000) / 10) : null, burn24h: burn, meeting: w.d30 === null ? null : w.d30 >= target };
}
