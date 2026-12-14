/** The status board: every service with its state, response times, uptime, checks and error budget. */
import { eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { PulseRunbooks, PulseServiceState, PulseServices } from "../../db/schema";
import { checkService } from "./checker";
import { iso, notFound, num, rows, uuidList } from "./common";
import { listMaintenance, listPosts, type MaintenanceDto, type PostDto } from "./status";
import { dailyUptime, latencySeries, sloOf, uptimeWindows, type Slo, type UptimeWindows } from "./uptime";

export interface ServiceDto {
  id: string; key: string; name: string; app: string; kind: string; url: string; internal: boolean; owner: string;
  criticality: string; p95TargetMs: number; uptimeTarget: number; runbook: string | null; enabled: boolean; showPublic: boolean;
  state: "unknown" | "up" | "degraded" | "down" | "maintenance"; since: string; latencyMs: number; lastError: string | null;
  latency: (number | null)[]; days: (number | null)[]; uptime: UptimeWindows; slo: Slo;
  checks: { id: string; kind: "http" | "deep" | "tls" | "tcp" | "dns"; target: string; ok: boolean | null; detail: string; primary: boolean; expectStatus: number | null; expectText: string | null; useHealthToken: boolean }[];
}

const UI_KIND = { http: "http", deep: "deep", tls: "tls", db: "deep", redis: "deep", queue: "deep" } as const;
const TARGET = { db: "Database", redis: "PING", queue: "pg-boss" } as const;

export async function serviceDtos(opts: { id?: string } = {}): Promise<ServiceDto[]> {
  const base = await dbClient.db.select({ s: PulseServices, st: PulseServiceState }).from(PulseServices).leftJoin(PulseServiceState, eq(PulseServiceState.serviceId, PulseServices.id)).where(opts.id ? eq(PulseServices.id, opts.id) : undefined).orderBy(PulseServices.position, PulseServices.name);
  if (!base.length) return [];
  const ids = base.map((b) => b.s.id);
  const [series, windows, daily, checks, last] = await Promise.all([
    latencySeries(ids, 60), uptimeWindows(ids), dailyUptime(ids, 30),
    rows<{ id: string; service_id: string; kind: keyof typeof UI_KIND; target: string; primary_check: boolean; expect_status: number | null; expect_text: string | null; use_health_token: boolean }>(sql`SELECT id, service_id, kind, target, primary_check, expect_status, expect_text, use_health_token FROM pulse.checks WHERE enabled AND service_id IN (${uuidList(ids)}) ORDER BY primary_check DESC, kind, target`),
    rows<{ check_id: string; ok: boolean; detail: string | null }>(sql`SELECT DISTINCT ON (check_id) check_id, ok, detail FROM pulse.check_results WHERE at > now() - interval '3 days' AND service_id IN (${uuidList(ids)}) ORDER BY check_id, at DESC`),
  ]);
  const lastBy = new Map(last.map((l) => [l.check_id, l]));
  return base.map(({ s, st }) => {
    const w = windows.get(s.id)!;
    return {
      id: s.id, key: s.key, name: s.name, app: s.app, kind: s.kind, url: s.url ?? "internal", internal: s.internal, owner: s.ownerId ?? "",
      criticality: s.criticality, p95TargetMs: s.p95TargetMs, uptimeTarget: num(s.uptimeTarget), runbook: s.runbookSlug, enabled: s.enabled, showPublic: s.showPublic,
      state: (st?.state ?? "unknown") as ServiceDto["state"], since: iso(st?.since) ?? iso(s.createdAt)!, latencyMs: st?.lastLatencyMs ?? 0, lastError: st?.lastError ?? null,
      latency: series.get(s.id)!, days: daily.get(s.id)!, uptime: w, slo: sloOf(num(s.uptimeTarget), w),
      checks: checks.filter((c) => c.service_id === s.id).map((c) => ({ id: c.id, kind: UI_KIND[c.kind], target: c.target || TARGET[c.kind as keyof typeof TARGET] || "/", ok: lastBy.get(c.id)?.ok ?? null, detail: lastBy.get(c.id)?.detail ?? "Not checked yet", primary: c.primary_check, expectStatus: c.expect_status, expectText: c.expect_text, useHealthToken: c.use_health_token })),
    };
  });
}

export async function boardData(): Promise<{ services: ServiceDto[]; maintenance: MaintenanceDto[]; posts: PostDto[] }> {
  const [services, maintenance, posts] = await Promise.all([serviceDtos(), listMaintenance(), listPosts({ sinceDays: 30 })]);
  return { services: services.filter((s) => s.enabled), maintenance, posts };
}

export async function serviceDetail(id: string) {
  const [svc] = await serviceDtos({ id });
  if (!svc) throw notFound("Service");
  const [runbook] = svc.runbook ? await dbClient.db.select().from(PulseRunbooks).where(eq(PulseRunbooks.slug, svc.runbook)) : [];
  const deploys = await rows<{ id: string; app: string; version: string; commit_sha: string; actor: string; note: string; at: Date }>(sql`SELECT id, app, version, commit_sha, actor, note, at FROM pulse.deploys WHERE app = ${svc.app} AND env = 'production' ORDER BY at DESC LIMIT 5`);
  return {
    service: svc,
    runbook: runbook ? { slug: runbook.slug, title: runbook.title, services: runbook.serviceKeys, steps: runbook.steps, updatedBy: runbook.updatedBy ?? "", updatedAt: runbook.updatedAt.toISOString() } : null,
    alerts: [] as unknown[],
    deploys: deploys.map((d) => ({ id: d.id, app: d.app, version: d.version, commit: d.commit_sha.slice(0, 7), actor: d.actor, at: new Date(d.at).toISOString(), note: d.note })),
    maintenance: await listMaintenance(id),
  };
}

/** Runs the service's checks now. Repeated clicks inside 10 seconds return what was just found. */
export async function checkNow(id: string): Promise<ServiceDto> {
  const [last] = await rows<{ at: Date | null }>(sql`SELECT max(at) AS at FROM pulse.check_results WHERE service_id = ${id}::uuid`);
  if (!last?.at || Date.now() - new Date(last.at).getTime() > 10_000) await checkService(id, { force: true });
  const [svc] = await serviceDtos({ id });
  if (!svc) throw notFound("Service");
  return svc;
}
