/**
 * What the defence area adds to the shared inbox (notifications) and the "needs you" list (tasks). Everything is
 * worked out from the rows when asked, so nothing is queued that could be forgotten.
 */
import { and, desc, eq, gt, gte, inArray, ne } from "drizzle-orm";
import dbClient from "@/configs/db";
import { CoreRoles } from "@/modules/core/public";
import { PulseRoles } from "../../policies";
import { registerNoteSource, registerTaskSource, type PulseNote, type PulseTaskItem, type Viewer } from "../sources";
import { PulseActions, PulseAlerts, PulsePolicy } from "../../db/schema/security";
import { pendingChanges } from "./rules";
import { dueLeavers } from "./leavers";
import { overdueReviews } from "./accessReview";
import { listDevices } from "./devices";
import { latestDigest } from "./digest";

const SECURITY = [PulseRoles.LEAD, PulseRoles.ANALYST, PulseRoles.RESPONDER, CoreRoles.OVERSIGHT_ADMIN] as string[];
const TECH = [PulseRoles.LEAD, PulseRoles.ANALYST, PulseRoles.ENGINEER, PulseRoles.RESPONDER] as string[];
const has = (v: Viewer, list: string[]) => v.roles.some((r) => list.includes(r));
const tone = (sev: string): PulseNote["tone"] => (sev === "critical" || sev === "high" ? "bad" : sev === "medium" ? "warn" : "info");

async function notes(v: Viewer, since: Date): Promise<PulseNote[]> {
  if (!has(v, TECH)) return [];
  const sec = has(v, SECURITY);
  const out: PulseNote[] = [];
  const alerts = await dbClient.db
    .select()
    .from(PulseAlerts)
    .where(and(gte(PulseAlerts.lastAt, since), ne(PulseAlerts.status, "closed"), sec ? undefined : eq(PulseAlerts.kind, "health"), inArray(PulseAlerts.severity, ["critical", "high"])))
    .orderBy(desc(PulseAlerts.lastAt))
    .limit(30);
  for (const a of alerts) {
    const toMe = a.paged.includes(v.constituentId);
    out.push({ id: `pulse-alert-${a.id}-${a.escalationLevel}`, at: a.lastAt.toISOString(), title: toMe && a.escalationLevel > 0 ? `Escalated to you: ${a.title}` : a.title, body: a.summary || null, href: `/alerts/${a.id}`, tone: tone(a.severity) });
  }
  const digest = await latestDigest();
  if (digest && new Date(digest.generatedAt) >= since) out.push({ id: `pulse-digest-${digest.generatedAt.slice(0, 10)}`, at: digest.generatedAt, title: "Daily security digest", body: digest.text, href: "/alerts", tone: "info" });
  const acts = await dbClient.db.select().from(PulseActions).where(and(gte(PulseActions.createdAt, since), eq(PulseActions.mode, "auto"), eq(PulseActions.kind, "ip_block"))).limit(20);
  if (sec) for (const a of acts) out.push({ id: `pulse-block-${a.id}`, at: a.createdAt.toISOString(), title: `Blocked ${a.subject} automatically`, body: a.reason, href: "/blocks", tone: "info" });
  if (v.roles.includes(PulseRoles.LEAD) || v.roles.includes(PulseRoles.ANALYST)) {
    const lifted = await dbClient.db.select().from(PulseActions).where(and(gt(PulseActions.liftedAt, since), eq(PulseActions.kind, "ip_block"))).limit(20);
    for (const a of lifted) if (a.liftedBy !== v.constituentId) out.push({ id: `pulse-lift-${a.id}`, at: a.liftedAt!.toISOString(), title: `Block lifted: ${a.subject}`, body: a.liftNote, href: "/blocks", tone: "info" });
    const [p] = await dbClient.db.select().from(PulsePolicy).where(and(eq(PulsePolicy.id, 1), gt(PulsePolicy.changedAt, since)));
    if (p && p.version > 1 && p.changedBy !== v.constituentId) out.push({ id: `pulse-policy-${p.version}`, at: p.changedAt.toISOString(), title: p.killSwitch ? "Automatic blocking is OFF" : "Pulse policy changed", body: p.killReason, href: "/settings", tone: p.killSwitch ? "warn" : "info" });
  }
  return out;
}

async function tasks(v: Viewer): Promise<PulseTaskItem[]> {
  if (!has(v, TECH)) return [];
  const sec = has(v, SECURITY);
  const out: PulseTaskItem[] = [];
  const open = await dbClient.db.select().from(PulseAlerts).where(and(eq(PulseAlerts.status, "new"), sec ? undefined : eq(PulseAlerts.kind, "health"))).orderBy(desc(PulseAlerts.lastAt)).limit(50);
  for (const a of open) out.push({ id: `alert-${a.id}`, kind: "ALERT", title: a.title, detail: a.kind === "health" ? "Health alert: acknowledge it" : "Security alert: triage it", href: `/alerts/${a.id}`, at: a.lastAt.toISOString() });
  if (v.roles.includes(PulseRoles.LEAD)) {
    for (const c of await pendingChanges()) if (c.requestedBy !== v.constituentId) out.push({ id: `rule-${c.ruleKey}`, kind: "RULE", title: `Rule ${c.ruleKey}: switch to ${c.toMode === "dry_run" ? "watch only" : c.toMode}?`, detail: c.reason, href: "/settings?tab=rules", at: c.requestedAt.toISOString() });
    for (const r of await overdueReviews()) out.push({ id: `review-${r.id}`, kind: "ACCESS", title: `Access review overdue: ${r.title}`, detail: `${r.undecided} roles still undecided`, href: "/access", at: r.dueAt });
  }
  if (v.roles.includes(PulseRoles.LEAD) || v.roles.includes(PulseRoles.ANALYST)) {
    for (const l of await dueLeavers()) out.push({ id: `leaver-${l.id}`, kind: "LEAVER", title: `Leaver: ${l.person}`, detail: `${l.open} access items to close`, href: "/access", at: l.lastDay });
    const { compliance } = await listDevices();
    if (compliance.failing + compliance.expired > 0) out.push({ id: "devices-attention", kind: "DEVICE", title: `${compliance.failing + compliance.expired} devices need a check`, detail: "Failing or expired self-checks", href: "/devices", at: new Date().toISOString() });
  }
  return out;
}

/** Registers both sources once (the registry is keyed, so a second call replaces rather than doubles). */
export function registerDefenceSources(): void {
  registerNoteSource("pulse.defence", notes);
  registerTaskSource("pulse.defence", tasks);
}
