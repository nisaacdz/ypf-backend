/**
 * The detection rules' matchers. Each reads what YPF really recorded (Pulse signals, and core's audit log for
 * role grants, MFA and PIN lockouts) over [from, to) and returns one match per subject per time bucket. The same
 * function serves the live minute-by-minute run (one bucket) and the 7-day "what would it have matched" simulation
 * (many buckets), so the two can never disagree about what a rule means.
 */
import { sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { listRoles } from "@/modules/core/public";
import { SIGNAL_KINDS } from "./signals";
import { accraHour } from "./common";

export interface Match {
  subject: string;
  subjectKind: "ip" | "account" | "path" | "system";
  /** Plain-language one-liner for the alert. */
  summary: string;
  /** Short title for the alert. */
  title: string;
  /** The address to block, when the rule acts on an address. */
  ip?: string;
  /** The sign-in name to slow, when the rule acts on an account. */
  email?: string;
  count: number;
  at: Date;
  data: Record<string, unknown>;
}
export interface Window {
  from: Date;
  to: Date;
  params: Record<string, number>;
}
export type Detector = (w: Window) => Promise<Match[]>;

const rows = async <T>(q: ReturnType<typeof sql>): Promise<T[]> => [...(await dbClient.db.execute<Record<string, unknown>>(q))] as unknown as T[];
const bucket = (w: Window, minutes: number) => sql`date_bin(make_interval(mins => ${minutes}), at, ${w.from.toISOString()}::timestamptz)`;
/** The address the person signs in with (app.users), falling back to the directory email. */
const emailOf = (id: string) => sql`coalesce((SELECT email FROM app.users WHERE constituent_id = ${id}::uuid LIMIT 1), (SELECT email FROM core.constituents WHERE id = ${id}::uuid))`;
const when = (v: unknown) => new Date(v as string);

async function accountEmail(id: string): Promise<string | undefined> {
  const [r] = await rows<{ e: string | null }>(sql`SELECT ${emailOf(id)} AS e`);
  return r?.e?.toLowerCase();
}

/** R1: many failed sign-ins to one account. */
const bruteForce: Detector = async (w) => {
  const m = w.params.windowMin;
  const found = await rows<{ account_id: string; n: string; ips: string; b: string }>(sql`
    SELECT account_id, ${bucket(w, m)} AS b, count(*) AS n, count(DISTINCT ip) AS ips
    FROM pulse.signals WHERE kind = ${SIGNAL_KINDS.LOGIN_FAILED} AND account_id IS NOT NULL AND at >= ${w.from.toISOString()} AND at < ${w.to.toISOString()}
    GROUP BY account_id, b HAVING count(*) >= ${w.params.threshold}`);
  return Promise.all(found.map(async (r) => {
    const email = await accountEmail(r.account_id);
    return { subject: email ?? r.account_id, subjectKind: "account" as const, email, count: Number(r.n), at: when(r.b), title: `${r.n} failed sign-ins to ${email ?? "one account"}`, summary: `${r.n} failed sign-ins in ${m} minutes from ${r.ips} address${r.ips === "1" ? "" : "es"}. If the person forgot their password this is harmless; if not, someone is guessing.`, data: { failures: Number(r.n), addresses: Number(r.ips) } };
  }));
};

/** R2: one address trying many different accounts (password stuffing). */
const stuffing: Detector = async (w) => {
  const m = w.params.windowMin;
  const found = await rows<{ ip: string; n: string; tries: string; b: string }>(sql`
    SELECT ip, ${bucket(w, m)} AS b, count(DISTINCT coalesce(account_id::text, data->>'idHash')) AS n, count(*) AS tries
    FROM pulse.signals WHERE kind = ${SIGNAL_KINDS.LOGIN_FAILED} AND ip IS NOT NULL AND at >= ${w.from.toISOString()} AND at < ${w.to.toISOString()}
    GROUP BY ip, b HAVING count(DISTINCT coalesce(account_id::text, data->>'idHash')) >= ${w.params.threshold}`);
  return found.map((r) => ({ subject: r.ip, subjectKind: "ip" as const, ip: r.ip, count: Number(r.n), at: when(r.b), title: `Password stuffing from ${r.ip}`, summary: `${r.tries} failed sign-ins across ${r.n} different accounts from one address in ${m} minutes. That pattern is a list of stolen passwords being tried.`, data: { accounts: Number(r.n), attempts: Number(r.tries) } }));
};

/** R5: a role granted outside working hours, or with a separation-of-duties override. */
const offHoursRole: Detector = async (w) => {
  const found = await rows<{ id: string; at: string; action: string; actor: string | null; role: string; who: string | null }>(sql`
    SELECT id::text, occurred_at AS at, action, actor_label AS actor, after->>'role' AS role, (SELECT trim(coalesce(first_name,'') || ' ' || coalesce(last_name,'')) FROM core.constituents WHERE id = (after->>'constituentId')::uuid) AS who
    FROM core.audit_events WHERE module = 'core' AND action IN ('role.assigned','role.assigned_with_sod_override') AND occurred_at >= ${w.from.toISOString()} AND occurred_at < ${w.to.toISOString()}`);
  return found
    .filter((r) => r.action === "role.assigned_with_sod_override" || accraHour(when(r.at)) < w.params.startHour || accraHour(when(r.at)) >= w.params.endHour)
    .map((r) => ({ subject: `${r.role} → ${r.who ?? "someone"}`, subjectKind: "system" as const, count: 1, at: when(r.at), title: `${r.role} granted at ${when(r.at).toISOString().slice(11, 16)}`, summary: `${r.actor ?? "Someone"} gave ${r.who ?? "a person"} the ${r.role} role${r.action.includes("sod") ? " with a separation-of-duties override" : ""} outside ${w.params.startHour}:00–${w.params.endHour}:00. Check it was planned.`, data: { role: r.role, auditId: r.id } }));
};

/** R11: a sensitive role was granted, at any hour. */
const sensitiveRole: Detector = async (w) => {
  const sensitive = listRoles().filter((r) => r.sensitive).map((r) => r.key);
  if (!sensitive.length) return [];
  const list = sql.join(sensitive.map((k) => sql`${k}`), sql`, `);
  const found = await rows<{ id: string; at: string; actor: string | null; role: string; who: string | null }>(sql`
    SELECT id::text, occurred_at AS at, actor_label AS actor, after->>'role' AS role, (SELECT trim(coalesce(first_name,'') || ' ' || coalesce(last_name,'')) FROM core.constituents WHERE id = (after->>'constituentId')::uuid) AS who
    FROM core.audit_events WHERE module = 'core' AND action IN ('role.assigned','role.assigned_with_sod_override') AND after->>'role' IN (${list}) AND occurred_at >= ${w.from.toISOString()} AND occurred_at < ${w.to.toISOString()}`);
  return found.map((r) => ({ subject: `${r.role} → ${r.who ?? "someone"}`, subjectKind: "system" as const, count: 1, at: when(r.at), title: `Sensitive role granted: ${r.role}`, summary: `${r.actor ?? "Someone"} gave ${r.who ?? "a person"} the sensitive role ${r.role}. Sensitive roles are reviewed every quarter.`, data: { role: r.role, auditId: r.id } }));
};

/** R6: one account downloading many files (exports, reports) in an hour. */
const massDownload: Detector = async (w) => {
  const found = await rows<{ account_id: string; n: string; b: string }>(sql`
    SELECT account_id, ${bucket(w, w.params.windowMin)} AS b, sum((data->>'count')::int) AS n
    FROM pulse.signals WHERE kind = ${SIGNAL_KINDS.DOWNLOAD} AND account_id IS NOT NULL AND at >= ${w.from.toISOString()} AND at < ${w.to.toISOString()}
    GROUP BY account_id, b HAVING sum((data->>'count')::int) >= ${w.params.threshold}`);
  return Promise.all(found.map(async (r) => {
    const email = await accountEmail(r.account_id);
    return { subject: email ?? r.account_id, subjectKind: "account" as const, count: Number(r.n), at: when(r.b), title: `${r.n} file downloads by ${email ?? "one account"}`, summary: `${email ?? "An account"} downloaded ${r.n} exports or reports within ${w.params.windowMin} minutes. Exports hold personal data, so check it was for a reason.`, data: { downloads: Number(r.n) } };
  }));
};

/** R7: several bad webhook signatures. */
const webhookFailures: Detector = async (w) => {
  const found = await rows<{ identifier: string | null; n: string; ips: string; b: string }>(sql`
    SELECT identifier, ${bucket(w, w.params.windowMin)} AS b, count(*) AS n, count(DISTINCT ip) AS ips
    FROM pulse.signals WHERE kind = ${SIGNAL_KINDS.WEBHOOK_FAILED} AND at >= ${w.from.toISOString()} AND at < ${w.to.toISOString()}
    GROUP BY identifier, b HAVING count(*) >= ${w.params.threshold}`);
  return found.map((r) => ({ subject: `/webhooks/${r.identifier ?? "unknown"}`, subjectKind: "path" as const, count: Number(r.n), at: when(r.b), title: `${r.n} ${r.identifier ?? ""} webhook signature failures`.replace("  ", " "), summary: `${r.n} webhook calls with a bad signature in ${w.params.windowMin} minutes from ${r.ips} address${r.ips === "1" ? "" : "es"}. Signatures are checked before anything changes, so nothing was accepted. A change in our own signing key would look the same.`, data: { failures: Number(r.n) } }));
};

/** R8: one address asking for many pages that don't exist. */
const scanner: Detector = async (w) => {
  const found = await rows<{ ip: string; n: string; b: string; sample: string[] }>(sql`
    SELECT ip, ${bucket(w, w.params.windowMin)} AS b, sum((data->>'distinct')::int) AS n, (array_agg(data->'sample'->>0))[1:3] AS sample
    FROM pulse.signals WHERE kind = ${SIGNAL_KINDS.NOT_FOUND} AND ip IS NOT NULL AND at >= ${w.from.toISOString()} AND at < ${w.to.toISOString()}
    GROUP BY ip, b HAVING sum((data->>'distinct')::int) >= ${w.params.threshold}`);
  return found.map((r) => ({ subject: r.ip, subjectKind: "ip" as const, ip: r.ip, count: Number(r.n), at: when(r.b), title: `Scanner at ${r.ip}`, summary: `${r.n} different pages that don't exist were requested from one address in a minute. That is a scanner looking for weaknesses.`, data: { distinctPaths: Number(r.n), sample: r.sample } }));
};

/** R10: sign-in reset, then a money or people action by the same person within 24 hours. */
const resetThenAct: Detector = async (w) => {
  const found = await rows<{ target: string; at: string; acted: string; module: string; action: string }>(sql`
    SELECT r.resource_id AS target, a.occurred_at AS at, a.id::text AS acted, a.module, a.action
    FROM core.audit_events r JOIN core.audit_events a ON a.actor_id = r.resource_id::uuid AND a.occurred_at > r.occurred_at AND a.occurred_at <= r.occurred_at + make_interval(hours => ${w.params.hours})
    WHERE r.module = 'core' AND r.action = 'mfa.admin_reset' AND a.module IN ('finance','hr') AND a.occurred_at >= ${w.from.toISOString()} AND a.occurred_at < ${w.to.toISOString()}`);
  const seen = new Set<string>();
  return Promise.all(found.filter((r) => !seen.has(r.target) && !!seen.add(r.target)).map(async (r) => {
    const email = await accountEmail(r.target);
    return { subject: email ?? r.target, subjectKind: "account" as const, count: 1, at: when(r.at), title: `Sensitive action after an MFA reset: ${email ?? "one account"}`, summary: `${email ?? "An account"} had its two-step sign-in reset and then did something in ${r.module} (${r.action}) within ${w.params.hours} hours. An attacker who talks support into a reset does exactly this.`, data: { module: r.module, action: r.action } };
  }));
};

/** R12: a flood of password-reset requests. */
const resetFlood: Detector = async (w) => {
  const m = w.params.windowMin;
  const byAccount = await rows<{ k: string; n: string; b: string }>(sql`
    SELECT account_id::text AS k, ${bucket(w, m)} AS b, count(*) AS n FROM pulse.signals
    WHERE kind = ${SIGNAL_KINDS.RESET_REQUESTED} AND account_id IS NOT NULL AND at >= ${w.from.toISOString()} AND at < ${w.to.toISOString()} GROUP BY k, b HAVING count(*) >= ${w.params.threshold}`);
  const byIp = await rows<{ ip: string; n: string; b: string }>(sql`
    SELECT ip, ${bucket(w, m)} AS b, count(*) AS n FROM pulse.signals
    WHERE kind = ${SIGNAL_KINDS.RESET_REQUESTED} AND ip IS NOT NULL AND at >= ${w.from.toISOString()} AND at < ${w.to.toISOString()} GROUP BY ip, b HAVING count(*) >= ${w.params.threshold * 2}`);
  const accounts = await Promise.all(byAccount.map(async (r) => {
    const email = await accountEmail(r.k);
    return { subject: email ?? r.k, subjectKind: "account" as const, count: Number(r.n), at: when(r.b), title: `${r.n} password-reset requests for ${email ?? "one account"}`, summary: `${r.n} reset codes were requested for one account in ${m} minutes. It can be used to flood someone's inbox or to guess a code.`, data: { requests: Number(r.n) } };
  }));
  return [...accounts, ...byIp.map((r) => ({ subject: r.ip, subjectKind: "ip" as const, count: Number(r.n), at: when(r.b), title: `${r.n} password-reset requests from ${r.ip}`, summary: `One address asked for ${r.n} reset codes in ${m} minutes.`, data: { requests: Number(r.n) } }))];
};

/** R13: someone locked out of two-step sign-in or their approval PIN. */
const lockouts: Detector = async (w) => {
  const found = await rows<{ who: string; n: string; kinds: string[]; at: string }>(sql`
    SELECT resource_id AS who, count(*) AS n, array_agg(DISTINCT action) AS kinds, max(occurred_at) AS at FROM core.audit_events
    WHERE module = 'core' AND action IN ('mfa.locked','pin.locked') AND occurred_at >= ${w.from.toISOString()} AND occurred_at < ${w.to.toISOString()} GROUP BY resource_id`);
  return Promise.all(found.map(async (r) => {
    const email = await accountEmail(r.who);
    return { subject: email ?? r.who, subjectKind: "account" as const, count: Number(r.n), at: when(r.at), title: `${email ?? "An account"} locked out of ${r.kinds.includes("pin.locked") ? "its approval PIN" : "two-step sign-in"}`, summary: `Five wrong codes in a row locked ${email ?? "an account"} for 15 minutes. Often a person fumbling; sometimes someone with a stolen password trying to get past two-step sign-in.`, data: { locks: Number(r.n), kinds: r.kinds } };
  }));
};

/** R14: an account making a number of requests no person could. */
const impossibleVolume: Detector = async (w) => {
  const found = await rows<{ account_id: string; n: string; b: string }>(sql`
    SELECT account_id, ${bucket(w, w.params.windowMin)} AS b, sum((data->>'count')::int) AS n
    FROM pulse.signals WHERE kind = ${SIGNAL_KINDS.VOLUME} AND account_id IS NOT NULL AND at >= ${w.from.toISOString()} AND at < ${w.to.toISOString()}
    GROUP BY account_id, b HAVING sum((data->>'count')::int) >= ${w.params.threshold}`);
  return Promise.all(found.map(async (r) => {
    const email = await accountEmail(r.account_id);
    return { subject: email ?? r.account_id, subjectKind: "account" as const, count: Number(r.n), at: when(r.b), title: `${r.n} requests in a minute from ${email ?? "one account"}`, summary: `${email ?? "An account"} made ${r.n} requests in ${w.params.windowMin} minute${w.params.windowMin === 1 ? "" : "s"}. A person can't click that fast: it is a script, a runaway page or someone copying data out.`, data: { requests: Number(r.n) } };
  }));
};

/** R15: the tripwire. Nothing real calls these paths. */
const tripwire: Detector = async (w) => {
  const found = await rows<{ ip: string; n: string; at: string; sample: string }>(sql`
    SELECT ip, count(*) AS n, min(at) AS at, (array_agg(data->'sample'->>0))[1] AS sample FROM pulse.signals
    WHERE kind = ${SIGNAL_KINDS.HONEY} AND ip IS NOT NULL AND at >= ${w.from.toISOString()} AND at < ${w.to.toISOString()} GROUP BY ip`);
  return found.map((r) => ({ subject: r.ip, subjectKind: "ip" as const, ip: r.ip, count: Number(r.n), at: when(r.at), title: `Tripwire hit from ${r.ip}`, summary: `${r.ip} asked for ${r.sample ?? "a hidden path"}, a page no YPF app or person ever uses. Only a scanner or an attacker does that.`, data: { hits: Number(r.n), path: r.sample } }));
};

export const DETECTORS: Record<string, Detector> = { R1: bruteForce, R2: stuffing, R5: offHoursRole, R6: massDownload, R7: webhookFailures, R8: scanner, R10: resetThenAct, R11: sensitiveRole, R12: resetFlood, R13: lockouts, R14: impossibleVolume, R15: tripwire };
