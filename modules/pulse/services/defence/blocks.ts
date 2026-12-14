/**
 * Blocks and actions. An active `ip_block` action is the deny-list; a `signin_throttle` or `disable_account`
 * action pauses sign-in for one account. Automatic actions go through the guards (kill switch, hourly cap, per-rule
 * account cap, allow-list, never private ranges, small ranges only) and always expire; everything is audited.
 */
import { and, count, desc, eq, gt, gte, isNull, or, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { ApiError } from "@/shared/types";
import { revokeAllSessions, type Actor, type RequestContext } from "@/modules/core/public";
import { PulseActions } from "../../db/schema/security";
import { HOUR, MIN, auditPulse, iso, namesOf, userId } from "./common";
import { MAX_RANGE, canonical, isPrivateAddress, netsOverlap, parseNet } from "./cidr";
import { refreshEnforcement } from "./enforcement";
import { getPolicy } from "./policy";

export type ActionRow = typeof PulseActions.$inferSelect;
export type ActionKind = "ip_block" | "signin_throttle" | "session_stepup" | "revoke_sessions" | "revoke_device" | "disable_account" | "payouts_freeze" | "maintenance";

export interface ActionView {
  id: string;
  kind: ActionKind;
  mode: "auto" | "human" | "dry_run";
  subject: string;
  reason: string;
  rule: string | null;
  alertId: string | null;
  by: string;
  startsAt: string;
  expiresAt: string | null;
  liftedBy: string | null;
  liftedAt: string | null;
  liftNote: string | null;
}

const toView = (a: ActionRow): ActionView => ({
  id: a.id,
  kind: a.kind as ActionKind,
  mode: a.mode as ActionView["mode"],
  subject: a.subject,
  reason: a.reason,
  rule: a.ruleKey,
  alertId: a.alertId,
  by: a.actorId ?? "system",
  startsAt: a.startsAt.toISOString(),
  expiresAt: iso(a.expiresAt),
  liftedBy: a.liftedBy,
  liftedAt: iso(a.liftedAt),
  liftNote: a.liftNote,
});

export const listActionRows = (where?: SQL) => dbClient.db.select().from(PulseActions).where(where).orderBy(desc(PulseActions.startsAt)).limit(500).then((rows) => rows.map(toView));

export async function listActions(): Promise<{ actions: ActionView[]; people: Record<string, string> }> {
  const since = new Date(Date.now() - 30 * 24 * HOUR);
  const actions = await listActionRows(or(gte(PulseActions.startsAt, since), isNull(PulseActions.expiresAt), gt(PulseActions.expiresAt, new Date())));
  return { actions, people: await namesOf(actions.flatMap((a) => [a.by === "system" ? null : a.by, a.liftedBy])) };
}

export type Skipped = { skipped: string };

interface BlockInput {
  subject: string;
  hours: number;
  reason: string;
  mode: "auto" | "human" | "dry_run";
  actor: Actor;
  ruleKey?: string;
  alertId?: string | null;
  request?: RequestContext;
}

/** Validates an address or range for blocking. Throws a plain-language 4xx. */
export function checkBlockable(subject: string, allowlist: { cidr: string; label: string }[]): string {
  const net = parseNet(subject);
  if (!net) throw new ApiError("Enter an IPv4 or IPv6 address, or a range no wider than /24 (IPv4) or /48 (IPv6).", 422);
  if (net.bits < MAX_RANGE[net.family]) throw new ApiError(`That range is too wide. The widest block is /${MAX_RANGE[net.family]}.`, 422);
  const text = canonical(net);
  if (isPrivateAddress(text)) throw new ApiError("That is a private or internal address; blocking it would cut off YPF's own network.", 409);
  const covered = allowlist.find((a) => netsOverlap(parseNet(a.cidr)!, net));
  if (covered) throw new ApiError(`That address is on the allowlist (${covered.label}). Remove it from the allowlist first.`, 409);
  return text;
}

/**
 * Blocks an address. Human blocks throw when something is wrong; automatic ones return `{ skipped }` (the alert still
 * stands) when a guard says no, and dry-run ones only record what would have happened.
 */
export async function blockAddress(input: BlockInput): Promise<ActionRow | Skipped> {
  const policy = await getPolicy();
  if (input.hours < 1 || input.hours > policy.maxBlockHours) throw new ApiError(`Blocks last 1 to ${policy.maxBlockHours} hours.`, 422);
  let subject: string;
  try {
    subject = checkBlockable(input.subject, policy.allowlist);
  } catch (e) {
    if (input.mode === "human") throw e;
    return { skipped: (e as Error).message };
  }
  if (input.mode === "auto") {
    if (policy.killSwitch) return { skipped: "Automatic blocking is switched off (kill switch)." };
    const [{ n }] = await dbClient.db.select({ n: count() }).from(PulseActions).where(and(eq(PulseActions.kind, "ip_block"), eq(PulseActions.mode, "auto"), gte(PulseActions.createdAt, new Date(Date.now() - HOUR))));
    if (n >= policy.maxAutoBlocksPerHour) return { skipped: `Already ${n} automatic blocks this hour (limit ${policy.maxAutoBlocksPerHour}); alert only.` };
  }
  if (input.mode !== "dry_run") {
    const [dup] = await dbClient.db
      .select()
      .from(PulseActions)
      .where(and(eq(PulseActions.kind, "ip_block"), eq(PulseActions.subject, subject), isNull(PulseActions.liftedAt), inActive(), sql`${PulseActions.mode} <> 'dry_run'`));
    if (dup) {
      if (input.mode === "human") throw new ApiError(`${subject} is already blocked.`, 409);
      return dup;
    }
  }
  const startsAt = new Date();
  const [row] = await dbClient.db.transaction(async (tx) => {
    const created = await tx
      .insert(PulseActions)
      .values({ kind: "ip_block", mode: input.mode, subject, reason: input.reason.trim(), ruleKey: input.ruleKey ?? null, alertId: input.alertId ?? null, actorId: userId(input.actor), startsAt, expiresAt: new Date(startsAt.getTime() + input.hours * HOUR) })
      .returning();
    await auditPulse(tx, input.actor, input.mode === "dry_run" ? "block.would_have" : "block.created", { type: "action", id: created[0].id }, { metadata: { subject, hours: input.hours, mode: input.mode, rule: input.ruleKey }, reason: input.reason.trim(), request: input.request });
    return created;
  });
  await refreshEnforcement();
  return row;
}

const inActive = () => or(isNull(PulseActions.expiresAt), gt(PulseActions.expiresAt, new Date()))!;

/** Pauses sign-in for one account for 15 minutes (automatic rules) or until lifted (disable_account). */
export async function pauseSignIn(input: { email: string; minutes?: number; reason: string; mode: "auto" | "human" | "dry_run"; kind: "signin_throttle" | "disable_account"; actor: Actor; ruleKey?: string; alertId?: string | null; request?: RequestContext }): Promise<ActionRow | Skipped> {
  const policy = await getPolicy();
  const email = input.email.trim().toLowerCase();
  if (input.mode === "auto") {
    if (policy.killSwitch) return { skipped: "Automatic action is switched off (kill switch)." };
    const [{ n }] = await dbClient.db.select({ n: count() }).from(PulseActions).where(and(eq(PulseActions.kind, "signin_throttle"), eq(PulseActions.mode, "auto"), eq(PulseActions.ruleKey, input.ruleKey ?? ""), gte(PulseActions.createdAt, new Date(Date.now() - 10 * MIN))));
    if (n >= policy.maxAccountLocks) return { skipped: `Already ${n} accounts slowed by this rule in 10 minutes (limit ${policy.maxAccountLocks}); alert only.` };
  }
  if (input.mode !== "dry_run") {
    const [dup] = await dbClient.db.select().from(PulseActions).where(and(eq(PulseActions.kind, input.kind), eq(PulseActions.subject, email), isNull(PulseActions.liftedAt), inActive(), sql`${PulseActions.mode} <> 'dry_run'`));
    if (dup) return dup;
  }
  const [row] = await dbClient.db.transaction(async (tx) => {
    const created = await tx
      .insert(PulseActions)
      .values({ kind: input.kind, mode: input.mode, subject: email, reason: input.reason.trim(), ruleKey: input.ruleKey ?? null, alertId: input.alertId ?? null, actorId: userId(input.actor), expiresAt: input.kind === "disable_account" ? null : new Date(Date.now() + (input.minutes ?? 15) * MIN) })
      .returning();
    await auditPulse(tx, input.actor, `action.${input.kind}`, { type: "action", id: created[0].id }, { metadata: { subject: email, mode: input.mode, rule: input.ruleKey }, reason: input.reason.trim(), request: input.request });
    return created;
  });
  await refreshEnforcement();
  return row;
}

async function load(id: string): Promise<ActionRow> {
  const [a] = await dbClient.db.select().from(PulseActions).where(eq(PulseActions.id, id));
  if (!a) throw new ApiError("Action not found", 404);
  return a;
}

/** Lifts a block or pause early. The lead is told through the notification source. */
export async function liftAction(id: string, actor: Actor, note: string, request?: RequestContext): Promise<void> {
  const a = await load(id);
  if (a.liftedAt) return;
  if (a.mode === "dry_run") throw new ApiError("That was a watch-only record; nothing was blocked.", 409);
  await dbClient.db.transaction(async (tx) => {
    await tx.update(PulseActions).set({ liftedAt: new Date(), liftedBy: userId(actor), liftNote: note.trim() || null }).where(eq(PulseActions.id, id));
    await auditPulse(tx, actor, "block.lifted", { type: "action", id }, { metadata: { subject: a.subject, kind: a.kind, rule: a.ruleKey }, reason: note.trim() || undefined, request });
  });
  await refreshEnforcement();
}

/** Extends an address block: from now, for `hours`, never beyond the policy limit. */
export async function extendBlock(id: string, hours: number, actor: Actor, request?: RequestContext): Promise<ActionView> {
  const a = await load(id);
  if (a.kind !== "ip_block") throw new ApiError("Only address blocks can be extended.", 409);
  if (a.liftedAt || a.mode === "dry_run") throw new ApiError("That block is not active.", 409);
  const policy = await getPolicy();
  if (hours < 1 || hours > policy.maxBlockHours) throw new ApiError(`Blocks last 1 to ${policy.maxBlockHours} hours.`, 422);
  const until = new Date(Math.max(Date.now(), a.expiresAt?.getTime() ?? 0) + 0);
  const next = new Date(Math.max(until.getTime(), Date.now() + hours * HOUR));
  const [row] = await dbClient.db.transaction(async (tx) => {
    const updated = await tx.update(PulseActions).set({ expiresAt: next, reason: `${a.reason} · extended ${hours} h` }).where(eq(PulseActions.id, id)).returning();
    await auditPulse(tx, actor, "block.extended", { type: "action", id }, { before: { expiresAt: iso(a.expiresAt) }, after: { expiresAt: next.toISOString() }, request });
    return updated;
  });
  await refreshEnforcement();
  return toView(row);
}

/** Records an action taken in another system (sessions revoked, payouts frozen) so the Blocks page shows it. */
export async function recordHumanAction(input: { kind: ActionKind; subject: string; reason: string; actor: Actor; alertId?: string | null }): Promise<ActionRow> {
  const [row] = await dbClient.db.insert(PulseActions).values({ kind: input.kind, mode: "human", subject: input.subject, reason: input.reason.trim(), actorId: userId(input.actor), alertId: input.alertId ?? null }).returning();
  return row;
}

/** People the action dialogs offer, the apps, addresses seen in recent attacks, and the allowlist. */
export async function pickers() {
  const people = await dbClient.db
    .select({ id: schema.Constituents.id, first: schema.Constituents.firstName, last: schema.Constituents.lastName, email: schema.Constituents.email })
    .from(schema.Constituents)
    .where(sql`${schema.Constituents.email} IS NOT NULL AND exists (select 1 from core.auth_sessions s where s.constituent_id = ${schema.Constituents.id})`)
    .orderBy(schema.Constituents.firstName)
    .limit(500);
  const seen = await dbClient.db.execute<{ ip: string; why: string }>(sql`
    SELECT DISTINCT ON (subject) subject AS ip, reason AS why FROM pulse.actions WHERE kind = 'ip_block' ORDER BY subject, starts_at DESC LIMIT 20`);
  return {
    people: people.map((p) => ({ id: p.id, name: `${p.first ?? ""} ${p.last ?? ""}`.trim() || p.email!, email: p.email!, title: "", apps: [] as string[] })),
    apps: ["UMS", "Website", "Finance", "People", "Studio", "Pulse"],
    addresses: [...seen].map((r) => ({ ip: r.ip, why: r.why })),
    allowlist: (await getPolicy()).allowlist,
  };
}

/** Full human actions on people: revoke every session, through core. */
export async function revokeEverySession(constituentId: string, actor: Actor, reason: string, request?: RequestContext): Promise<number> {
  return dbClient.db.transaction((tx) => revokeAllSessions(tx, constituentId, `Pulse: ${reason}`, actor, { request }));
}
