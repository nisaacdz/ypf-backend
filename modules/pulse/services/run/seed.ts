/**
 * What Pulse starts with: YPF's own services (addresses from the environment, never secrets), the credits it
 * watches and a few plain-language starter runbooks. Runs once at start-up and only fills what is missing,
 * so an engineer's changes are never overwritten.
 */
import { count, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import variables from "@/configs/env";
import { PulseChecks, PulseProviders, PulseRunbooks, PulseServiceState, PulseServices } from "../../db/schema";

type Check = { kind: "http" | "deep" | "tls" | "db" | "redis" | "queue"; target?: string; primary?: boolean; token?: boolean };
interface Def { key: string; name: string; app: string; kind: string; url: string | null; internal: boolean; criticality: "crown" | "high" | "medium"; p95: number; uptime: number; runbook: string | null; checks: Check[]; position: number; showPublic?: boolean }

const strip = (u: string) => u.replace(/\/+$/, "");
/** In production the real addresses; elsewhere the local ports (they show as down until you start them: honest). */
export function defaultServices(env: NodeJS.ProcessEnv = process.env): Def[] {
  const prod = variables.app.isProduction;
  const local = (port: number) => `http://127.0.0.1:${port}`;
  const pick = (v: string | undefined, fallback: string, devPort: number) => (prod ? strip(v || fallback) : local(devPort));
  const web = (key: string, name: string, app: string, url: string, position: number, extra: Partial<Def> = {}): Def => ({ key, name, app, kind: "web", url, internal: !prod, criticality: "high", p95: 1500, uptime: 99.5, runbook: "web-app-down", position, checks: [{ kind: "http", target: "/", primary: true }, ...(url.startsWith("https") ? [{ kind: "tls" as const }] : [])], ...extra });
  const api = prod ? strip(env.API_PUBLIC_URL || "https://api.ypfafrica.org") : local(variables.app.port);
  return [
    { key: "api", name: "YPF API", app: "Platform", kind: "api", url: api, internal: !prod, criticality: "crown", p95: 400, uptime: 99.9, runbook: "api-down", position: 10, checks: [{ kind: "http", target: "/health", primary: true }, { kind: "deep", target: "/healthz", token: true }, ...(api.startsWith("https") ? [{ kind: "tls" as const }] : [])] },
    web("ums", "UMS", "UMS", pick(variables.app.dashboardUrl, "https://ums.ypfafrica.org", 3011), 20),
    web("finance", "Finance", "Finance", pick(env.FINANCE_URL, "https://finance.ypfafrica.org", 3100), 30, { criticality: "crown", uptime: 99.9 }),
    web("people", "People", "People", pick(variables.app.peopleUrl, "https://people.ypfafrica.org", 3200), 40, { criticality: "crown", uptime: 99.9 }),
    web("studio", "Studio", "Studio", pick(variables.app.studioUrl, "https://studio.ypfafrica.org", 3300), 50, { runbook: "slow-after-release" }),
    web("pulse", "Pulse", "Pulse", pick(env.PULSE_URL, "https://pulse.ypfafrica.org", 3400), 60, { criticality: "medium", showPublic: false }),
    web("website", "Public website", "Website", pick(variables.app.websiteUrl, "https://ypfafrica.org", 3000), 70),
    // Only once there is a status page to watch: set STATUS_URL when it is live. A page that does not exist yet would show as down for ever.
    ...(env.STATUS_URL ? [web("status", "Status page", "Pulse", pick(env.STATUS_URL, env.STATUS_URL, 3500), 80, { kind: "status", criticality: "medium", runbook: null, uptime: 99.9, p95: 800 })] : []),
    { key: "postgres", name: "Database (Postgres)", app: "Platform", kind: "database", url: null, internal: true, criticality: "crown", p95: 50, uptime: 99.95, runbook: "database", position: 90, showPublic: false, checks: [{ kind: "db", primary: true }] },
    ...(variables.services.redis.url ? [{ key: "redis", name: "Cache (Redis)", app: "Platform", kind: "cache", url: null, internal: true, criticality: "high" as const, p95: 100, uptime: 99.9, runbook: null, position: 91, showPublic: false, checks: [{ kind: "redis" as const, primary: true }] }] : []),
    { key: "workers", name: "Background workers", app: "Platform", kind: "worker", url: null, internal: true, criticality: "high", p95: 600_000, uptime: 99.5, runbook: "queue-backlog", position: 92, showPublic: false, checks: [{ kind: "queue", primary: true }] },
  ];
}

const PROVIDERS = [
  { key: "sms", kind: "sms", name: "SMS gateway", unit: "messages", mode: "balance", warnDays: 7, criticalDays: 2 },
  { key: "email", kind: "email", name: "Email (SMTP relay)", unit: "emails a day", mode: "quota", warnDays: 0, criticalDays: 0 },
  { key: "paystack", kind: "paystack", name: "Paystack transfer balance", unit: "GHS", mode: "balance", warnDays: 3, criticalDays: 1 },
  { key: "ai_studio", kind: "ai", name: "AI spend · Studio", unit: "GHS", mode: "spend", warnDays: 0, criticalDays: 0 },
  { key: "ai_core", kind: "ai", name: "AI use · Finance and People", unit: "tokens", mode: "spend", warnDays: 0, criticalDays: 0 },
  { key: "storage", kind: "storage", name: "Storage (database)", unit: "GB", mode: "spend", warnDays: 30, criticalDays: 7 },
] as const;

export const STARTER_RUNBOOKS = [
  { slug: "api-down", title: "The YPF API is down", serviceKeys: ["api"], steps: ["Open the API's /health address in a browser. If it answers, the problem may be one dependency: open /healthz and read which check is failing.", "Check the hosting dashboard: is the app running, out of memory or restarting? Restart it once.", "Check the database service next: if it is down, follow the Database runbook first.", "If a release went out in the last hour, roll it back (Releases shows the last deploy).", "Post a status update so staff know. Then write down what you found."] },
  { slug: "web-app-down", title: "A YPF app won't open", serviceKeys: ["ums", "finance", "people", "studio", "pulse", "website"], steps: ["Open the app's address yourself. If it opens, the problem may be one region or one network.", "Check the hosting dashboard for the app: restart it once if it has stopped.", "Check that the API is up (Status board). Most apps cannot work without it.", "If a release went out in the last hour, roll it back.", "Post a status update so staff know what is affected."] },
  { slug: "slow-after-release", title: "An app got slow after a release", serviceKeys: [], steps: ["Open Releases and compare the speed before and after the latest release.", "Ask the release's author what changed. Roll back if it started right after the release.", "Check the database for slow queries and for the connection count.", "Post a status update if staff are affected."] },
  { slug: "database", title: "The database is not answering", serviceKeys: ["postgres"], steps: ["Check the database host: is it running, out of disk or out of connections?", "Restart the API once the database is back, so it opens fresh connections.", "Check the most recent backup (Jobs & backups) before doing anything risky.", "Post a status update."] },
  { slug: "queue-backlog", title: "Background jobs are piling up", serviceKeys: ["workers"], steps: ["Open Jobs & backups and find the queue with the oldest waiting job.", "Check the failed-jobs list for the same queue and read the error.", "Restart the worker process once. Retry only jobs marked safe.", "If emails or SMS are stuck, tell the team that sends them."] },
];

export async function seedRunDefaults(): Promise<void> {
  const [{ n }] = await dbClient.db.select({ n: count() }).from(PulseServices);
  if (n === 0) {
    for (const d of defaultServices()) {
      const [s] = await dbClient.db.insert(PulseServices).values({ key: d.key, name: d.name, app: d.app, kind: d.kind, url: d.url, internal: d.internal, criticality: d.criticality, p95TargetMs: d.p95, uptimeTarget: String(d.uptime), runbookSlug: d.runbook, position: d.position, showPublic: d.showPublic ?? true }).returning({ id: PulseServices.id });
      await dbClient.db.insert(PulseServiceState).values({ serviceId: s.id });
      await dbClient.db.insert(PulseChecks).values(d.checks.map((c) => ({ serviceId: s.id, kind: c.kind, target: c.target ?? "", primaryCheck: !!c.primary, useHealthToken: !!c.token, timeoutMs: 8000 })));
    }
  }
  await dbClient.db.insert(PulseProviders).values(PROVIDERS.map((p) => ({ ...p }))).onConflictDoNothing({ target: PulseProviders.key });
  const [{ r }] = await dbClient.db.select({ r: count() }).from(PulseRunbooks);
  if (r === 0) await dbClient.db.insert(PulseRunbooks).values(STARTER_RUNBOOKS.map((b) => ({ ...b, steps: b.steps })));
  await dbClient.db.execute(sql`SELECT 1`);
}
