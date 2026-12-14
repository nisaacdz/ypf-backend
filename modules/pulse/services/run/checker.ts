/**
 * The health checker. Every minute (pg-boss) it runs each enabled service's checks, stores the results, works out
 * up / slow / down and raises or resolves the alert through the alert hub.
 *
 *   down      two checks in a row failed (a single blip changes nothing)
 *   degraded  the service answers but at least 4 of its last 5 checks were slower than its response-time target
 *   up        everything answers within target
 *   maintenance  a planned window is open: results are kept, alerts stay quiet
 */
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { PulseChecks, PulseCheckResults, PulseMaintenance, PulseServiceState, PulseServices } from "../../db/schema";
import { raiseAlert, resolveAlert } from "../alertHub";
import { runProbe, type ProbeResult } from "./probes";
import { recordCertificate } from "./expiry";
import { MIN, rows, type Caller } from "./common";

export type State = "unknown" | "up" | "degraded" | "down" | "maintenance";
export interface StateInput { ok: boolean; /** A secondary check (deep health) is failing while the main one answers. */ secondaryFailed?: boolean; latencies: (number | null)[]; p95TargetMs: number; inMaintenance: boolean }
export interface Prev { state: State; failures: number; since: Date }

/** Pure: where a service stands after one more round of checks. */
export function nextState(prev: Prev, input: StateInput, now = new Date()): Prev {
  const failures = input.ok ? 0 : prev.failures + 1;
  let state: State;
  if (input.inMaintenance) state = "maintenance";
  else if (!input.ok) state = failures >= 2 ? "down" : prev.state === "maintenance" ? "unknown" : prev.state;
  else {
    const last5 = input.latencies.slice(-5);
    const slow = last5.length >= 5 && last5.filter((l) => l !== null && l > input.p95TargetMs).length >= 4;
    state = slow || input.secondaryFailed ? "degraded" : "up";
  }
  return { state, failures, since: state === prev.state ? prev.since : now };
}

type Service = typeof PulseServices.$inferSelect;
type Check = typeof PulseChecks.$inferSelect;
const TLS_EVERY_MS = 6 * 60 * MIN;

async function inMaintenance(serviceId: string, now: Date): Promise<boolean> {
  const [m] = await dbClient.db.select({ id: PulseMaintenance.id }).from(PulseMaintenance).where(and(eq(PulseMaintenance.serviceId, serviceId), isNull(PulseMaintenance.cancelledAt), lte(PulseMaintenance.startsAt, now), gt(PulseMaintenance.endsAt, now))).limit(1);
  return !!m;
}

async function tlsDue(check: Check, force: boolean): Promise<boolean> {
  if (force) return true;
  const [r] = await rows<{ at: Date }>(sql`SELECT max(at) AS at FROM pulse.check_results WHERE check_id = ${check.id}`);
  return !r?.at || Date.now() - new Date(r.at).getTime() > TLS_EVERY_MS;
}

export interface Outcome { state: State; changed: boolean; results: { checkId: string; kind: string; target: string; ok: boolean; detail: string }[] }

/** Runs one service's checks now and updates its state. `force` also reads the certificate. */
export async function checkService(serviceId: string, opts: { force?: boolean } = {}): Promise<Outcome> {
  const [svc] = await dbClient.db.select().from(PulseServices).where(eq(PulseServices.id, serviceId));
  if (!svc) throw new Error("Service not found");
  const checks = await dbClient.db.select().from(PulseChecks).where(and(eq(PulseChecks.serviceId, serviceId), eq(PulseChecks.enabled, true)));
  const now = new Date();
  const results: { check: Check; r: ProbeResult }[] = [];
  await Promise.all(checks.map(async (check) => {
    if (check.kind === "tls" && !(await tlsDue(check, !!opts.force))) return;
    const r = await runProbe({ url: svc.url, internal: svc.internal }, { kind: check.kind, target: check.target, expectStatus: check.expectStatus, expectText: check.expectText, timeoutMs: check.timeoutMs, useHealthToken: check.useHealthToken });
    results.push({ check, r });
  }));
  if (results.length) {
    await dbClient.db.insert(PulseCheckResults).values(results.map(({ check, r }) => ({ checkId: check.id, serviceId, at: now, ok: r.ok, latencyMs: r.latencyMs, statusCode: r.statusCode ?? null, error: r.error ?? null, detail: r.detail })));
  }
  for (const { check, r } of results) if (check.kind === "tls" && r.certExpiresAt) await recordCertificate(svc, check.target || new URL(svc.url!).hostname, r.certExpiresAt).catch((e) => logger.warn({ err: e }, "Could not record certificate expiry"));

  const stateResults = results.filter((x) => x.check.kind !== "tls");
  const [prevRow] = await dbClient.db.select().from(PulseServiceState).where(eq(PulseServiceState.serviceId, serviceId));
  const prev: Prev = prevRow ? { state: prevRow.state as State, failures: prevRow.failures, since: prevRow.since } : { state: "unknown", failures: 0, since: now };
  const primary = results.find((x) => x.check.primaryCheck) ?? stateResults[0];
  let next = prev;
  if (stateResults.length) {
    const lat = await rows<{ latency_ms: number | null; ok: boolean }>(sql`SELECT latency_ms, ok FROM pulse.check_results r JOIN pulse.checks c ON c.id = r.check_id WHERE r.service_id = ${serviceId} AND c.primary_check ORDER BY r.at DESC LIMIT 5`);
    const latencies = lat.reverse().map((x) => (x.ok ? x.latency_ms : null));
    const mainOk = (stateResults.find((x) => x.check.primaryCheck) ?? stateResults[0]).r.ok
    next = nextState(prev, { ok: mainOk, secondaryFailed: stateResults.some((x) => !x.r.ok) && mainOk, latencies: latencies.length ? latencies : [primary?.r.latencyMs ?? null], p95TargetMs: svc.p95TargetMs, inMaintenance: await inMaintenance(serviceId, now) }, now);
  } else if (await inMaintenance(serviceId, now)) next = { ...prev, state: "maintenance", since: prev.state === "maintenance" ? prev.since : now };
  const failure = stateResults.find((x) => !x.r.ok && x.check.primaryCheck) ?? stateResults.find((x) => !x.r.ok);
  await dbClient.db.insert(PulseServiceState).values({ serviceId, state: next.state, since: next.since, failures: next.failures, lastAt: stateResults.length ? now : prevRow?.lastAt ?? null, lastLatencyMs: primary?.r.latencyMs ?? prevRow?.lastLatencyMs ?? null, lastError: failure?.r.error ?? null, updatedAt: now })
    .onConflictDoUpdate({ target: PulseServiceState.serviceId, set: { state: next.state, since: next.since, failures: next.failures, lastAt: stateResults.length ? now : prevRow?.lastAt ?? null, lastLatencyMs: primary?.r.latencyMs ?? prevRow?.lastLatencyMs ?? null, lastError: failure?.r.error ?? null, updatedAt: now } });
  const changed = next.state !== prev.state;
  if (changed) await syncAlerts(svc, prev.state, next.state, failure?.r.error ?? failure?.r.detail);
  return { state: next.state, changed, results: results.map(({ check, r }) => ({ checkId: check.id, kind: check.kind, target: check.target, ok: r.ok, detail: r.detail })) };
}

async function syncAlerts(svc: Service, from: State, to: State, why?: string) {
  const down = `service:${svc.key}:down`;
  const slow = `service:${svc.key}:slow`;
  const base = { kind: "service" as const, subject: { type: "service", id: svc.key }, runbook: svc.runbookSlug ?? undefined, href: `/services/${svc.id}` };
  try {
    if (to === "down") {
      await resolveAlert(slow, "Now fully down");
      await raiseAlert({ ...base, severity: svc.criticality === "crown" ? "critical" : "high", title: `${svc.name} is down`, detail: why ? `Two checks in a row failed: ${why}` : "Two checks in a row failed", dedupeKey: down });
    } else if (to === "degraded") {
      await resolveAlert(down, "Answering again, but slowly");
      await raiseAlert({ ...base, severity: "medium", title: why ? `${svc.name} is working but a check is failing` : `${svc.name} is slow`, detail: why ? `A deeper check is failing: ${why}` : `At least 4 of the last 5 checks were slower than ${svc.p95TargetMs.toLocaleString()} ms`, dedupeKey: slow });
    } else if (to === "up" || to === "maintenance") {
      const note = to === "up" ? `${svc.name} recovered` : "Planned maintenance";
      if (from === "down" || from === "degraded") { await resolveAlert(down, note); await resolveAlert(slow, note); }
    }
  } catch (e) { logger.error({ err: e, service: svc.key }, "Could not update the alert for a service"); }
}

let sweeping = false;
/** One round over every enabled service (at most 6 at a time). Skipped if the last round is still running. */
export async function sweepAll(): Promise<{ checked: number }> {
  if (sweeping) return { checked: 0 };
  sweeping = true;
  try {
    const list = await dbClient.db.select({ id: PulseServices.id, key: PulseServices.key }).from(PulseServices).where(eq(PulseServices.enabled, true));
    let i = 0;
    const worker = async () => { while (i < list.length) { const s = list[i++]; try { await checkService(s.id); } catch (e) { logger.error({ err: e, service: s.key }, "Health check round failed"); } } };
    await Promise.all(Array.from({ length: Math.min(6, list.length) }, worker));
    return { checked: list.length };
  } finally { sweeping = false; }
}

/** Raw results are kept 40 days. */
export async function pruneResults(): Promise<number> {
  const r = await rows<{ n: string }>(sql`WITH d AS (DELETE FROM pulse.check_results WHERE at < now() - interval '40 days' RETURNING 1) SELECT count(*) AS n FROM d`);
  return Number(r[0]?.n ?? 0);
}
export type { Caller };
