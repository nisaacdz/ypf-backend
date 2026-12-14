/** What the run area gives the other Pulse areas through their hubs: the rota, runbooks, the status page and service facts. */
import { eq, ilike, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { PulseStatusPostUpdates, PulseStatusPosts, PulseServices } from "../../db/schema";
import { registerOnCallLookup, registerRunbookLookup } from "../alertHub";
import { registerPostureSource, type PostureFact } from "../postureHub";
import { registerStatusSink } from "../statusHub";
import { registerSearchSource } from "../searchHub";
import { PulsePermissions } from "../../policies";
import { DAY, num, rows } from "./common";
import { listHeartbeats } from "./heartbeats";
import { listExpiries } from "./expiry";
import { drillList } from "./jobs";
import { onCallFor, getRunbook } from "./oncall";
import { timeline } from "./releases";
import { serviceDtos } from "./board";

export function registerRunHubs(): void {
  registerOnCallLookup(async (at) => { const w = await onCallFor(at); return w.primary || w.backup ? { primaryId: w.primary, backupId: w.backup } : null; });
  registerRunbookLookup(async (slug) => { try { const r = await getRunbook(slug); return { slug: r.slug, title: r.title, services: r.services, steps: r.steps, updatedBy: r.updatedBy || null, updatedAt: r.updatedAt }; } catch { return null; } });
  registerStatusSink(async (input) => {
    const names = input.services.map((s) => s.toLowerCase());
    const svcs = (await dbClient.db.select({ id: PulseServices.id, key: PulseServices.key, name: PulseServices.name }).from(PulseServices)).filter((s) => names.includes(s.key.toLowerCase()) || names.includes(s.name.toLowerCase()));
    const [existing] = await dbClient.db.select({ id: PulseStatusPosts.id }).from(PulseStatusPosts).where(eq(PulseStatusPosts.incidentId, input.incidentId));
    if (existing) {
      await dbClient.db.insert(PulseStatusPostUpdates).values({ postId: existing.id, state: input.state, body: input.body, by: input.by });
      await dbClient.db.update(PulseStatusPosts).set({ state: input.state, updatedAt: new Date() }).where(eq(PulseStatusPosts.id, existing.id));
      return { id: existing.id, href: "/status" };
    }
    const [p] = await dbClient.db.insert(PulseStatusPosts).values({ title: input.title, state: input.state, serviceIds: svcs.map((s) => s.id), body: input.body, incidentId: input.incidentId, postedBy: input.by }).returning({ id: PulseStatusPosts.id });
    return { id: p.id, href: "/status" };
  });
  registerSearchSource("services", {
    kind: "service", permission: PulsePermissions.HEALTH_READ,
    find: async (q) => {
      const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const found = await dbClient.db.select({ id: PulseServices.id, name: PulseServices.name, app: PulseServices.app }).from(PulseServices).where(or(ilike(PulseServices.name, like), ilike(PulseServices.key, like))).limit(8);
      return found.map((r) => ({ id: r.id, kind: "service", title: r.name, ref: r.app, href: `/services/${r.id}` }));
    },
  });
  registerPostureSource("run", {
    area: "run", label: "Service checks, backups and renewals",
    facts: async (): Promise<PostureFact[]> => {
      const [svcs, beats, exp, drills, tl] = await Promise.all([serviceDtos(), listHeartbeats(), listExpiries(), drillList(), timeline(30)]);
      const web = svcs.filter((s) => s.enabled && s.uptime.d30 !== null && ["web", "api", "status"].includes(s.kind));
      const avg = web.length ? Math.round((web.reduce((n, s) => n + (s.uptime.d30 ?? 0), 0) / web.length) * 100) / 100 : null;
      const target = web.length ? Math.round((web.reduce((n, s) => n + s.uptimeTarget, 0) / web.length) * 100) / 100 : null;
      const bk = beats.find((b) => b.kind === "backup");
      const backupAgeH = bk?.lastAt ? Math.round((Date.now() - Date.parse(bk.lastAt)) / 3_600_000) : null;
      const lastDrill = drills.find((d) => d.ok);
      const certs = exp.filter((x) => Date.parse(x.expiresAt) - Date.now() <= 30 * DAY).length;
      const [bad] = await rows<{ n: string }>(sql`SELECT count(*) AS n FROM pulse.integrity_runs r WHERE r.at > now() - interval '2 days' AND NOT r.ok`);
      return [
        { key: "uptime_30d", label: "Uptime, last 30 days", value: avg, unit: "%", status: avg === null ? "unknown" : target !== null && avg >= target ? "good" : "warn", href: "/services" },
        { key: "uptime_target", label: "Uptime target", value: target, unit: "%", status: "unknown" },
        { key: "outages_30d", label: "Outages, last 30 days", value: tl.filter((t) => t.kind === "outage").length, status: tl.some((t) => t.kind === "outage") ? "warn" : "good", href: "/releases" },
        { key: "backup_age_h", label: "Hours since the last database backup", value: backupAgeH, unit: "h", status: backupAgeH === null ? "bad" : backupAgeH > 26 ? "bad" : "good", href: "/jobs" },
        { key: "restore_drill_days", label: "Days since a passed restore test", value: lastDrill ? Math.floor((Date.now() - Date.parse(lastDrill.at)) / DAY) : null, unit: "days", status: !lastDrill ? "bad" : Date.now() - Date.parse(lastDrill.at) > 90 * DAY ? "warn" : "good", href: "/jobs" },
        { key: "certs_expiring", label: "Certificates, keys and renewals due in 30 days", value: certs, status: certs ? "warn" : "good", href: "/credits#expiries" },
        { key: "integrity_failures", label: "Integrity checks failed in the last 2 days", value: num(bad?.n), status: num(bad?.n) ? "bad" : "good", href: "/jobs" },
      ];
    },
  });
}
