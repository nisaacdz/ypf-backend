/** The run half of the Overview page, plus what Pulse adds to the shared notification and task lists. */
import { serviceDtos } from "./board";
import { DAY } from "./common";
import { listProviders } from "./credits";
import { listDeploys } from "./releases";
import { listExpiries } from "./expiry";
import { listHeartbeats } from "./heartbeats";
import { onCallFor } from "./oncall";
import { listPosts } from "./status";
import { registerNoteSource, registerTaskSource } from "../sources";

export async function overviewData() {
  const [services, providers, heartbeats, expiries, oncall, deploys, posts] = await Promise.all([serviceDtos(), listProviders(), listHeartbeats(), listExpiries(), onCallFor(), listDeploys(4, false), listPosts({ sinceDays: 7 })]);
  return {
    services: services.filter((s) => s.enabled),
    providers,
    lateJobs: heartbeats.filter((h) => h.state === "late"),
    expiringSoon: expiries.filter((x) => Date.parse(x.expiresAt) - Date.now() <= 7 * DAY),
    oncall: { weekStart: oncall.weekStart, primary: oncall.primary ?? "", backup: oncall.backup ?? "" },
    deploys: deploys.filter((d) => d.env === "production"),
    statusPost: posts.find((p) => p.state !== "resolved") ?? null,
  };
}

const TECHNICAL = ["pulse.lead", "pulse.analyst", "pulse.engineer", "pulse.responder"];
/** Tells the on-call person and their backup, and puts credit, job and expiry problems on the technical team's task list. */
export function registerRunSources(): void {
  registerNoteSource("run", async (v) => {
    if (!v.roles.some((r) => TECHNICAL.includes(r))) return [];
    const w = await onCallFor();
    const out = [];
    if (w.primary === v.constituentId || w.backup === v.constituentId) out.push({ id: `run:oncall:${w.weekStart}`, at: `${w.weekStart}T00:00:00.000Z`, title: w.primary === v.constituentId ? "You're on call this week" : "You're the backup on call this week", body: `Week of ${w.weekStart}. Critical alerts reach the primary first; the backup after 15 minutes.`, href: "/oncall", tone: "info" as const });
    return out;
  });
  registerTaskSource("run", async (v) => {
    if (!v.roles.some((r) => TECHNICAL.includes(r))) return [];
    const [providers, heartbeats, expiries] = await Promise.all([listProviders({ maxAgeMs: 30 * 60_000 }), listHeartbeats(), listExpiries()]);
    const now = new Date().toISOString();
    return [
      ...providers.filter((p) => p.f.level === "warn" || p.f.level === "critical").map((p) => ({ id: `run:credit:${p.key}`, kind: "CREDIT", title: `${p.name} is ${p.f.level === "critical" ? "almost out" : "getting low"}`, detail: p.f.daysLeft !== null ? `About ${Math.floor(p.f.daysLeft)} days left` : p.f.used !== null ? `${Math.round(p.f.used * 100)}% used` : "Check the Credits page", href: "/credits", at: p.readAt })),
      ...heartbeats.filter((h) => h.state === "late").map((h) => ({ id: `run:job:${h.key}`, kind: "JOB", title: `${h.name} is late`, detail: h.lastAt ? `Last ran ${h.lastAt}` : "It has never run", href: "/jobs", at: h.lastAt ?? now })),
      ...expiries.filter((x) => Date.parse(x.expiresAt) - Date.now() <= 7 * DAY).map((x) => ({ id: `run:expiry:${x.id}`, kind: "CREDIT", title: `${x.name} expires soon`, detail: new Date(x.expiresAt).toDateString(), href: "/credits#expiries", at: now })),
    ];
  });
}
