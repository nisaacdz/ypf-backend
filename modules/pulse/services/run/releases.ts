/** Releases page: the deploy log with before/after health, failed checks per hour per app, response time this week against last, and a "what changed" timeline. */
import { desc, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { PulseDeploys, PulseServices } from "../../db/schema";
import { DAY, HOUR, MIN, rows } from "./common";
import { failuresPerHour, p95Between } from "./uptime";

interface Health { before: { p95: number | null; failed: number; checks: number }; after: { p95: number | null; failed: number; checks: number }; verdict: "better" | "worse" | "same" | "too_soon" }
export interface ReleaseDto { id: string; app: string; env: string; version: string; commit: string; actor: string; at: string; note: string; status: string; health: Health | null }

/** Pure: did the hour after a release look worse than the hour before? Needs at least 10 checks after it. */
export function verdictOf(before: Health["before"], after: Health["after"]): Health["verdict"] {
  if (after.checks < 10) return "too_soon";
  if (after.failed > before.failed + 2 || (after.p95 !== null && before.p95 !== null && after.p95 > before.p95 * 1.5 && after.p95 - before.p95 > 100)) return "worse";
  if (before.p95 !== null && after.p95 !== null && after.p95 < before.p95 * 0.8 && before.p95 - after.p95 > 100 && after.failed <= before.failed) return "better";
  return "same";
}

async function healthAround(appServiceIds: string[], at: Date): Promise<Health> {
  const hour = HOUR;
  const [b, a] = await Promise.all([p95Between(appServiceIds, new Date(at.getTime() - hour), at), p95Between(appServiceIds, at, new Date(Math.min(Date.now(), at.getTime() + hour)))]);
  const fold = (m: Map<string, { p95: number | null; n: number; failed: number }>) => { const v = [...m.values()]; const p = v.map((x) => x.p95).filter((x): x is number => x !== null); return { p95: p.length ? Math.max(...p) : null, failed: v.reduce((n, x) => n + x.failed, 0), checks: v.reduce((n, x) => n + x.n, 0) }; };
  const before = fold(b), after = fold(a);
  return { before, after, verdict: verdictOf(before, after) };
}

async function idsByApp(): Promise<Map<string, string[]>> {
  const svcs = await dbClient.db.select({ id: PulseServices.id, app: PulseServices.app }).from(PulseServices).where(sql`${PulseServices.enabled} AND ${PulseServices.kind} IN ('web','api','status')`);
  const m = new Map<string, string[]>();
  for (const s of svcs) m.set(s.app, [...(m.get(s.app) ?? []), s.id]);
  return m;
}

export async function listDeploys(limit = 40, withHealth = true): Promise<ReleaseDto[]> {
  const list = await dbClient.db.select().from(PulseDeploys).orderBy(desc(PulseDeploys.at)).limit(limit);
  const apps = withHealth ? await idsByApp() : new Map<string, string[]>();
  return Promise.all(list.map(async (d) => ({ id: d.id, app: d.app, env: d.env, version: d.version, commit: d.commitSha.slice(0, 7), actor: d.actor, at: d.at.toISOString(), note: d.note || `${d.app} ${d.version}`, status: d.status, health: withHealth && d.env === "production" && apps.get(d.app)?.length ? await healthAround(apps.get(d.app)!, d.at) : null })));
}

/** Failed checks per hour for each app over 48 hours (what Pulse itself saw, not an error tracker). */
async function errorSeries() {
  const apps = await idsByApp();
  const per = await failuresPerHour([...apps.values()].flat(), 48);
  return [...apps.entries()].map(([app, ids]) => ({ app, hourly: Array.from({ length: 48 }, (_, i) => ids.reduce((n, id) => n + (per.get(id)?.[i] ?? 0), 0)) }));
}

/** Response time this week against last week, per service (95th percentile of Pulse's own checks). */
async function slowest() {
  const svcs = await dbClient.db.select({ id: PulseServices.id, app: PulseServices.app, name: PulseServices.name, url: PulseServices.url }).from(PulseServices).where(sql`${PulseServices.enabled} AND ${PulseServices.kind} IN ('web','api','status')`);
  const ids = svcs.map((s) => s.id);
  const now = new Date();
  const [cur, prev] = await Promise.all([p95Between(ids, new Date(now.getTime() - 7 * DAY), now), p95Between(ids, new Date(now.getTime() - 14 * DAY), new Date(now.getTime() - 7 * DAY))]);
  return svcs.map((s) => ({ app: s.app, route: s.name, p95: cur.get(s.id)?.p95 ?? 0, prev: prev.get(s.id)?.p95 ?? cur.get(s.id)?.p95 ?? 0 })).filter((x) => x.p95 > 0).sort((a, b) => b.p95 - a.p95);
}

export interface TimelineItem { at: string; kind: "deploy" | "outage" | "maintenance"; app: string; title: string; detail: string; suspect: boolean }
/** Deploys, outages (two or more failed checks in a row) and maintenance in one list, newest first. An outage that starts within an hour after a release of the same app is marked suspect. */
export async function timeline(days = 14): Promise<TimelineItem[]> {
  const out = await rows<{ app: string; name: string; start: Date; finish: Date; n: string }>(sql`
    WITH r AS (
      SELECT r.service_id, r.at, r.ok, row_number() OVER (PARTITION BY r.service_id ORDER BY r.at) - row_number() OVER (PARTITION BY r.service_id, r.ok ORDER BY r.at) AS grp
      FROM pulse.check_results r JOIN pulse.checks c ON c.id = r.check_id WHERE c.primary_check AND r.at > now() - make_interval(days => ${days}))
    SELECT s.app, s.name, min(r.at) AS start, max(r.at) AS finish, count(*) AS n FROM r JOIN pulse.services s ON s.id = r.service_id
    WHERE NOT r.ok GROUP BY s.app, s.name, r.service_id, r.grp HAVING count(*) >= 2`);
  const deploys = (await listDeploys(80, false)).filter((d) => Date.now() - Date.parse(d.at) < days * DAY && d.env === "production");
  const maint = await rows<{ app: string; name: string; starts_at: Date; message: string }>(sql`SELECT s.app, s.name, m.starts_at, m.message FROM pulse.maintenance m JOIN pulse.services s ON s.id = m.service_id WHERE m.cancelled_at IS NULL AND m.starts_at > now() - make_interval(days => ${days})`);
  const items: TimelineItem[] = [
    ...deploys.map((d) => ({ at: d.at, kind: "deploy" as const, app: d.app, title: `${d.app} ${d.version} released`, detail: `${d.actor} · ${d.commit}${d.note && d.note !== `${d.app} ${d.version}` ? ` · ${d.note}` : ""}`, suspect: false })),
    ...out.map((o) => { const at = new Date(o.start).toISOString(); const mins = Math.max(1, Math.round((new Date(o.finish).getTime() - new Date(o.start).getTime()) / MIN) + 1); return { at, kind: "outage" as const, app: o.app, title: `${o.name} stopped answering`, detail: `About ${mins} minute${mins === 1 ? "" : "s"} (${o.n} failed checks)`, suspect: deploys.some((d) => d.app === o.app && Date.parse(at) - Date.parse(d.at) >= 0 && Date.parse(at) - Date.parse(d.at) <= HOUR) }; }),
    ...maint.map((m) => ({ at: new Date(m.starts_at).toISOString(), kind: "maintenance" as const, app: m.app, title: `Planned maintenance on ${m.name}`, detail: m.message, suspect: false })),
  ];
  return items.sort((a, b) => b.at.localeCompare(a.at));
}

export async function releasesData() {
  const [deploys, errors, slow, tl] = await Promise.all([listDeploys(40), errorSeries(), slowest(), timeline()]);
  return { deploys, errors, slow, timeline: tl };
}
