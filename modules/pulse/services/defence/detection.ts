/**
 * The detection runner. Every minute (and at once for the tripwire) it asks each rule that is not off what it
 * matches, records every match as a rule hit, and then does what the rule's mode says:
 *   dry_run  watch only: record the hit and what it WOULD have done (a "would have blocked" row), tell nobody
 *   alert    raise an alert
 *   auto     raise an alert and, for the clear cases only, block the address or slow the account, inside the guards
 * Also: the 7-day "what would this rule have matched" simulation that rule changes are judged on.
 */
import { and, eq, gte, min, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { PulseActions, PulseAlertNotes, PulseRuleHits, PulseRules, PulseDefenceState, PulseSignals } from "../../db/schema/security";
import { raiseAlertRecord } from "./alerts";
import { blockAddress, pauseSignIn } from "./blocks";
import { DAY, MIN, SYSTEM } from "./common";
import { DETECTORS, type Match } from "./detectors";
import { isPrivateAddress } from "./cidr";
import { isAllowlisted } from "./enforcement";
import { RULE_BY_KEY, type RuleDef } from "./ruleCatalogue";
import { ensureRules } from "./rules";
import { registerTripwireHandler } from "./edge";

type RuleRow = typeof PulseRules.$inferSelect;

const blockHours = (rule: string) => (rule === "R15" ? 24 : 1);
const alertKind = (m: Match) => (m.subjectKind === "ip" || m.subjectKind === "path" ? ("attack" as const) : ("account" as const));

const describeAuto = (rule: RuleRow, m: Match): string | null => {
  if (!rule.autoActions.length) return null;
  if (rule.autoActions.includes("ip_block") && m.ip) return `block ${m.ip} for ${blockHours(rule.key)} h`;
  if (rule.autoActions.includes("signin_throttle") && m.email) return `slow sign-in for ${m.email} for 15 min`;
  return null;
};

async function handleMatch(rule: RuleRow, m: Match, cooldownMin: number): Promise<boolean> {
  const since = new Date(Date.now() - cooldownMin * MIN);
  const [recent] = await dbClient.db.select({ id: PulseRuleHits.id }).from(PulseRuleHits).where(and(eq(PulseRuleHits.ruleKey, rule.key), eq(PulseRuleHits.subject, m.subject), gte(PulseRuleHits.at, since))).limit(1);
  if (recent) return false;
  const would = describeAuto(rule, m);
  const [hit] = await dbClient.db.insert(PulseRuleHits).values({ ruleKey: rule.key, subject: m.subject, subjectKind: m.subjectKind, summary: m.summary, modeAtHit: rule.mode, wouldAct: would, data: m.data }).returning({ id: PulseRuleHits.id });

  const doIp = rule.autoActions.includes("ip_block") && !!m.ip;
  const doThrottle = rule.autoActions.includes("signin_throttle") && !!m.email;
  if (rule.mode === "dry_run") {
    if (doIp) await blockAddress({ subject: m.ip!, hours: blockHours(rule.key), reason: `${rule.key}: ${m.title} (would have blocked)`, mode: "dry_run", actor: SYSTEM, ruleKey: rule.key }).catch(() => undefined);
    if (doThrottle) await pauseSignIn({ email: m.email!, reason: `${rule.key}: ${m.title} (would have slowed)`, mode: "dry_run", kind: "signin_throttle", actor: SYSTEM, ruleKey: rule.key }).catch(() => undefined);
    return true;
  }

  let actionId: string | null = null;
  let skipped: string | null = null;
  if (rule.mode === "auto") {
    const result = doIp
      ? await blockAddress({ subject: m.ip!, hours: blockHours(rule.key), reason: `${rule.key}: ${m.title}`, mode: "auto", actor: SYSTEM, ruleKey: rule.key })
      : doThrottle
        ? await pauseSignIn({ email: m.email!, reason: `${rule.key}: ${m.title}`, mode: "auto", kind: "signin_throttle", actor: SYSTEM, ruleKey: rule.key })
        : null;
    if (result && "skipped" in result) skipped = result.skipped;
    else if (result) actionId = result.id;
  }
  const { alert } = await raiseAlertRecord({ kind: alertKind(m), severity: rule.severity as "high", title: actionId ? `${m.title} (${doIp ? "blocked" : "slowed"})` : m.title, detail: m.summary, subject: { type: m.subjectKind, id: m.subject }, dedupeKey: `rule:${rule.key}:${m.subject}`, ruleKey: rule.key });
  if (skipped) await dbClient.db.insert(PulseAlertNotes).values({ alertId: alert.id, by: null, text: `Not acted on automatically: ${skipped}` });
  await dbClient.db.update(PulseRuleHits).set({ alertId: alert.id, actionId }).where(eq(PulseRuleHits.id, hit.id));
  if (actionId) await dbClient.db.update(PulseActions).set({ alertId: alert.id }).where(eq(PulseActions.id, actionId));
  return true;
}

async function cursor(key: string, now: Date): Promise<Date> {
  const [s] = await dbClient.db.select().from(PulseDefenceState).where(eq(PulseDefenceState.key, `cursor.${key}`));
  const at = s ? new Date((s.value as { at: string }).at) : new Date(now.getTime() - 10 * MIN);
  await dbClient.db.insert(PulseDefenceState).values({ key: `cursor.${key}`, value: { at: now.toISOString() } }).onConflictDoUpdate({ target: PulseDefenceState.key, set: { value: { at: now.toISOString() }, updatedAt: new Date() } });
  return at;
}

/** One pass over every rule that is on. Returns how many new matches it handled. */
export async function runDetection(now = new Date()): Promise<number> {
  await ensureRules();
  const rules = await dbClient.db.select().from(PulseRules);
  let handled = 0;
  for (const rule of rules) {
    const def = RULE_BY_KEY.get(rule.key);
    const detect = DETECTORS[rule.key];
    if (!def || !detect || rule.mode === "off" || !rule.available) continue;
    try {
      const params = { ...def.defaults, ...rule.params };
      const windowMin = params.windowMin ?? 10;
      const from = def.style === "events" ? await cursor(rule.key, now) : new Date(now.getTime() - windowMin * MIN);
      for (const m of await detect({ from, to: now, params })) if (await handleMatch(rule, m, def.style === "events" ? 10 : windowMin)) handled++;
    } catch (err) {
      logger.warn({ err, rule: rule.key }, "Pulse rule failed");
    }
  }
  return handled;
}

/** The tripwire acts at once: it doesn't wait for the next minute. */
export function registerTripwire(): void {
  registerTripwireHandler((ip, path) => {
    void (async () => {
      await ensureRules();
      const [rule] = await dbClient.db.select().from(PulseRules).where(eq(PulseRules.key, "R15"));
      if (!rule || rule.mode === "off") return;
      await handleMatch(rule, { subject: ip, subjectKind: "ip", ip, count: 1, at: new Date(), title: `Tripwire hit from ${ip}`, summary: `${ip} asked for ${path}, a page no YPF app or person ever uses. Only a scanner or an attacker does that.`, data: { path } }, 10);
    })().catch((err) => logger.warn({ err }, "Pulse tripwire handler failed"));
  });
}

export interface Simulation {
  ruleKey: string;
  days: number;
  from: string;
  to: string;
  /** The oldest data this rule can look at, so "no matches" isn't mistaken for "all clear" when there's little history. */
  dataSince: string | null;
  total: number;
  wouldAct: number;
  subjects: { subject: string; count: number; firstAt: string; actionable: boolean }[];
  perDay: { day: string; matches: number }[];
  note: string;
}

/** What this rule WOULD have matched over the last `days` days (optionally with other thresholds). Writes nothing. */
export async function simulateRule(key: string, opts: { params?: Record<string, number>; days?: number } = {}): Promise<Simulation> {
  await ensureRules();
  const def: RuleDef | undefined = RULE_BY_KEY.get(key);
  const detect = DETECTORS[key];
  if (!def) throw new Error("Rule not found");
  const [rule] = await dbClient.db.select().from(PulseRules).where(eq(PulseRules.key, key));
  const days = opts.days ?? 7;
  const to = new Date();
  const from = new Date(to.getTime() - days * DAY);
  const base: Simulation = { ruleKey: key, days, from: from.toISOString(), to: to.toISOString(), dataSince: null, total: 0, wouldAct: 0, subjects: [], perDay: [], note: "" };
  if (!detect || def.unavailable) return { ...base, note: def.unavailable ?? "This rule has no matcher yet." };
  const matches = await detect({ from, to, params: { ...def.defaults, ...(rule?.params ?? {}), ...(opts.params ?? {}) } });
  const [sig] = await dbClient.db.select({ at: min(PulseSignals.at) }).from(PulseSignals);
  const audit = def.style === "events" ? await dbClient.db.execute<{ at: string | null }>(sql`SELECT min(occurred_at) AS at FROM core.audit_events`) : null;
  const since = def.style === "events" && audit ? ([...audit][0]?.at ?? null) : (sig?.at?.toISOString() ?? null);
  const bySubject = new Map<string, { count: number; firstAt: Date; ip?: string }>();
  for (const m of matches) {
    const e = bySubject.get(m.subject);
    if (e) { e.count += 1; if (m.at < e.firstAt) e.firstAt = m.at; } else bySubject.set(m.subject, { count: 1, firstAt: m.at, ip: m.ip });
  }
  const actionable = (ip?: string) => !!ip && def.autoActions.includes("ip_block") && !isPrivateAddress(ip) && !isAllowlisted(ip);
  const perDay = new Map<string, number>();
  for (let i = days - 1; i >= 0; i--) perDay.set(new Date(to.getTime() - i * DAY).toISOString().slice(0, 10), 0);
  for (const m of matches) perDay.set(m.at.toISOString().slice(0, 10), (perDay.get(m.at.toISOString().slice(0, 10)) ?? 0) + 1);
  const subjects = [...bySubject.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 15).map(([subject, v]) => ({ subject, count: v.count, firstAt: v.firstAt.toISOString(), actionable: actionable(v.ip) || (def.autoActions.includes("signin_throttle") && !subject.includes("→")) }));
  const history = since ? Math.max(0, (to.getTime() - new Date(since).getTime()) / DAY) : 0;
  return {
    ...base,
    dataSince: since ? new Date(since).toISOString() : null,
    total: matches.length,
    wouldAct: subjects.filter((s) => s.actionable).length,
    subjects,
    perDay: [...perDay.entries()].map(([day, matches]) => ({ day, matches })),
    note: history < days ? `Only ${history < 1 ? "less than a day" : `${Math.floor(history)} day${Math.floor(history) === 1 ? "" : "s"}`} of data exists so far, so this replay is not the whole ${days} days.` : "",
  };
}
