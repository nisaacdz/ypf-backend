/**
 * Attack timeline: everything Pulse knows about one address or one account, oldest first, so an analyst can read
 * what happened in order: failed sign-ins, tripwire and scanner bursts, rule matches, alerts, and what was done about it.
 */
import { desc, eq, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { PulseActions, PulseAlerts, PulseRuleHits, PulseSignals } from "../../db/schema/security";
import { normaliseIp, parseNet } from "./cidr";
import { namesOf } from "./common";

export interface TimelineEvent {
  at: string;
  kind: "signal" | "rule" | "alert" | "action";
  title: string;
  detail: string;
  tone: "info" | "warn" | "bad" | "good";
}

const SIGNAL_TEXT: Record<string, [string, TimelineEvent["tone"]]> = {
  "auth.login_failed": ["Failed sign-in", "warn"],
  "auth.login_ok": ["Signed in", "info"],
  "auth.password_reset_requested": ["Password reset requested", "info"],
  "webhook.signature_failed": ["Webhook with a bad signature", "warn"],
  "edge.not_found": ["Burst of missing pages", "warn"],
  "edge.rate_limited": ["Hit the rate limit", "warn"],
  "edge.denied": ["Burst of refused requests", "warn"],
  "edge.volume": ["Very high request volume", "warn"],
  "edge.download": ["Downloaded files", "info"],
  "edge.honey": ["Asked for a hidden page (tripwire)", "bad"],
};

export async function timelineFor(kind: "ip" | "account", subject: string, days = 7): Promise<{ subject: string; events: TimelineEvent[]; people: Record<string, string> }> {
  const since = new Date(Date.now() - days * 86_400_000);
  const ev: TimelineEvent[] = [];
  let accountId: string | null = null;
  let ip: string | null = null;
  if (kind === "ip") {
    if (!parseNet(subject)) throw new ApiError("That is not an IP address.", 422);
    ip = normaliseIp(subject);
  } else {
    const [u] = await dbClient.db.execute<{ id: string }>(sql`SELECT constituent_id::text AS id FROM app.users WHERE lower(email) = lower(${subject}) OR id::text = ${subject} OR constituent_id::text = ${subject} LIMIT 1`);
    if (!u) throw new ApiError("No one signs in with that name.", 404);
    accountId = u.id;
  }
  const signals = await dbClient.db.select().from(PulseSignals).where(sql`${PulseSignals.at} >= ${since.toISOString()} AND ${ip ? sql`${PulseSignals.ip} = ${ip}` : sql`${PulseSignals.accountId} = ${accountId}`}`).orderBy(desc(PulseSignals.at)).limit(300);
  for (const s of signals) {
    const [title, tone] = SIGNAL_TEXT[s.kind] ?? [s.kind, "info" as const];
    const d = s.data as { count?: number; distinct?: number };
    ev.push({ at: s.at.toISOString(), kind: "signal", title, tone, detail: [ip ? (s.identifier ?? "") : (s.ip ?? ""), d.count ? `${d.count} requests` : "", d.distinct ? `${d.distinct} different pages` : ""].filter(Boolean).join(" · ") });
  }
  const subjects = ip ? [ip] : [subject.toLowerCase(), accountId!];
  const hits = await dbClient.db.select().from(PulseRuleHits).where(sql`${PulseRuleHits.at} >= ${since.toISOString()} AND lower(${PulseRuleHits.subject}) IN (${sql.join(subjects.map((s) => sql`${s.toLowerCase()}`), sql`, `)})`);
  for (const h of hits) ev.push({ at: h.at.toISOString(), kind: "rule", title: `Rule ${h.ruleKey} matched (${h.modeAtHit === "dry_run" ? "watch only" : h.modeAtHit})`, tone: "warn", detail: h.summary });
  const alerts = await dbClient.db.select().from(PulseAlerts).where(or(...subjects.map((s) => eq(PulseAlerts.subject, s))));
  for (const a of alerts.filter((x) => x.firstAt >= since)) ev.push({ at: a.firstAt.toISOString(), kind: "alert", title: `Alert: ${a.title}`, tone: a.severity === "critical" || a.severity === "high" ? "bad" : "warn", detail: `${a.status}${a.verdict ? ` · ${a.verdict.replace("_", " ")}` : ""}` });
  const actions = await dbClient.db.select().from(PulseActions).where(or(...subjects.map((s) => eq(PulseActions.subject, s))));
  for (const a of actions.filter((x) => x.startsAt >= since)) {
    ev.push({ at: a.startsAt.toISOString(), kind: "action", title: `${a.mode === "dry_run" ? "Would have: " : ""}${a.kind.replace("_", " ")} (${a.mode})`, tone: a.mode === "dry_run" ? "info" : "good", detail: a.reason });
    if (a.liftedAt) ev.push({ at: a.liftedAt.toISOString(), kind: "action", title: "Lifted", tone: "info", detail: a.liftNote ?? "" });
  }
  ev.sort((x, y) => x.at.localeCompare(y.at));
  return { subject, events: ev, people: await namesOf([]) };
}
