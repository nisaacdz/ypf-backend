/**
 * Detection rules: the list with each rule's mode and thresholds, and the change workflow.
 *
 * A mode or threshold change takes one person to ask and another to approve when it switches a rule to AUTOMATIC
 * (always two people), when it comes from someone who may only draft, or when it retunes a rule that is already
 * automatic. The lead alone may turn a rule off, to watch-only or to alert-only. Every automatic request carries
 * the 7-day replay of what the rule would have matched, and every step is audited.
 */
import { and, count, eq, gte } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { Actor, RequestContext } from "@/modules/core/public";
import { PulseRuleChanges, PulseRuleHits, PulseRules } from "../../db/schema/security";
import { DAY, auditPulse, namesOf, userId } from "./common";
import { RULES, RULE_BY_KEY, defaultMode, type RuleMode } from "./ruleCatalogue";
import { simulateRule } from "./detection";

type RuleRow = typeof PulseRules.$inferSelect;
type ChangeRow = typeof PulseRuleChanges.$inferSelect;

let ensured = false;
/** Makes sure every rule in the catalogue has a row. Never touches a mode or thresholds that someone set. */
export async function ensureRules(): Promise<void> {
  if (ensured) return;
  for (const r of RULES) {
    await dbClient.db
      .insert(PulseRules)
      .values({ key: r.key, title: r.title, description: r.description, severity: r.severity, mode: defaultMode(r), params: r.defaults, autoActions: r.autoActions, available: !r.unavailable, unavailableReason: r.unavailable ?? null })
      .onConflictDoUpdate({ target: PulseRules.key, set: { title: r.title, description: r.description, severity: r.severity, autoActions: r.autoActions, available: !r.unavailable, unavailableReason: r.unavailable ?? null } });
  }
  ensured = true;
}

export interface RuleView {
  id: string;
  key: string;
  title: string;
  description: string;
  severity: RuleRow["severity"];
  mode: RuleMode;
  autoActions: string[];
  params: string;
  hits7d: number;
  pending: { mode: RuleMode; by: string; at: string; reason: string; params: Record<string, number> | null } | null;
  /** The tunable values and their allowed range; empty for rules with nothing to tune. */
  values: Record<string, number>;
  bounds: Record<string, [number, number]>;
  available: boolean;
  unavailableReason: string | null;
  updatedAt: string;
}

const labelFor = (key: string, params: Record<string, number>) => RULE_BY_KEY.get(key)!.label(params);

export async function listRules(): Promise<{ rules: RuleView[]; people: Record<string, string> }> {
  await ensureRules();
  const [rows, pending, hits] = await Promise.all([
    dbClient.db.select().from(PulseRules),
    dbClient.db.select().from(PulseRuleChanges).where(eq(PulseRuleChanges.status, "pending")),
    dbClient.db.select({ key: PulseRuleHits.ruleKey, n: count() }).from(PulseRuleHits).where(gte(PulseRuleHits.at, new Date(Date.now() - 7 * DAY))).groupBy(PulseRuleHits.ruleKey),
  ]);
  const order = new Map(RULES.map((r, i) => [r.key, i]));
  const rules = rows
    .sort((a, b) => (order.get(a.key) ?? 99) - (order.get(b.key) ?? 99))
    .map((r): RuleView => {
      const p = pending.find((x) => x.ruleKey === r.key);
      const def = RULE_BY_KEY.get(r.key);
      return {
        id: r.key,
        key: r.key,
        title: r.title,
        description: r.description,
        severity: r.severity as RuleView["severity"],
        mode: r.mode as RuleMode,
        autoActions: r.autoActions,
        params: def ? labelFor(r.key, r.params) : "",
        hits7d: hits.find((h) => h.key === r.key)?.n ?? 0,
        pending: p ? { mode: p.toMode as RuleMode, by: p.requestedBy ?? "system", at: p.requestedAt.toISOString(), reason: p.reason, params: p.params } : null,
        values: r.params,
        bounds: def?.bounds ?? {},
        available: r.available,
        unavailableReason: r.unavailableReason,
        updatedAt: r.updatedAt.toISOString(),
      };
    });
  return { rules, people: await namesOf(pending.map((p) => p.requestedBy)) };
}

function checkParams(key: string, params: Record<string, number>): Record<string, number> {
  const def = RULE_BY_KEY.get(key)!;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(params)) {
    const range = def.bounds[k];
    if (!range) throw new ApiError(`"${k}" is not something this rule can be tuned by.`, 422);
    if (!Number.isInteger(v) || v < range[0] || v > range[1]) throw new ApiError(`${k} must be a whole number from ${range[0]} to ${range[1]}.`, 422);
    out[k] = v;
  }
  return out;
}

export interface ChangeInput {
  mode?: RuleMode;
  params?: Record<string, number>;
  reason: string;
}

/** Does this change need a second person? The route uses it to decide which permission to demand. */
export async function needsSecondPerson(key: string, input: ChangeInput, canManage: boolean): Promise<boolean> {
  await ensureRules();
  const [rule] = await dbClient.db.select().from(PulseRules).where(eq(PulseRules.key, key));
  if (!rule) throw new ApiError("Rule not found", 404);
  return !canManage || input.mode === "auto" || (rule.mode === "auto" && !!input.params);
}

/** Changes a rule now ("changed") or files a request for someone else to approve ("requested"). */
export async function changeRule(actor: Actor, key: string, input: ChangeInput, canManage: boolean, request?: RequestContext): Promise<"changed" | "requested"> {
  await ensureRules();
  const [rule] = await dbClient.db.select().from(PulseRules).where(eq(PulseRules.key, key));
  if (!rule) throw new ApiError("Rule not found", 404);
  const to = input.mode ?? (rule.mode as RuleMode);
  const params = input.params ? checkParams(key, input.params) : null;
  if (!input.mode && !params) throw new ApiError("Nothing to change.", 422);
  if (to === rule.mode && !params) throw new ApiError("The rule is already in that mode.", 422);
  if (!rule.available && to !== "off") throw new ApiError(rule.unavailableReason ?? "This rule can't be switched on yet.", 409);
  if (to === "auto" && rule.autoActions.length === 0) throw new ApiError("This rule has no automatic action; it can only alert.", 422);
  if (await needsSecondPerson(key, input, canManage)) {
    if (input.reason.trim().length < 5) throw new ApiError("Say why the rule should change.", 422);
    const simulation = to === "auto" ? await simulateRule(key, { params: params ?? undefined, days: 7 }) : null;
    try {
      await dbClient.db.insert(PulseRuleChanges).values({ ruleKey: key, fromMode: rule.mode, toMode: to, params, reason: input.reason.trim(), requestedBy: userId(actor), simulation });
    } catch (e) {
      if (String((e as { cause?: { message?: string } }).cause?.message ?? e).includes("uq_pulse_rule_changes_pending")) throw new ApiError("A change to this rule is already waiting for approval.", 409);
      throw e;
    }
    await auditPulse(dbClient.db, actor, "rule.change_requested", { type: "rule", id: key }, { before: { mode: rule.mode, params: rule.params }, after: { mode: to, params }, reason: input.reason.trim(), request });
    return "requested";
  }
  await dbClient.db.transaction(async (tx) => {
    await tx.update(PulseRules).set({ mode: to, ...(params ? { params: { ...rule.params, ...params } } : {}), updatedBy: userId(actor), updatedAt: new Date() }).where(eq(PulseRules.key, key));
    await auditPulse(tx, actor, "rule.mode_changed", { type: "rule", id: key }, { before: { mode: rule.mode, params: rule.params }, after: { mode: to, params }, reason: input.reason.trim() || undefined, request });
  });
  return "changed";
}

/** The lead approves or declines somebody else's request. Never your own. */
export async function decideRuleChange(actor: Actor, key: string, approve: boolean, note: string, request?: RequestContext): Promise<ChangeRow> {
  const [change] = await dbClient.db.select().from(PulseRuleChanges).where(and(eq(PulseRuleChanges.ruleKey, key), eq(PulseRuleChanges.status, "pending")));
  if (!change) throw new ApiError("Nothing is waiting on this rule.", 409);
  if (change.requestedBy && change.requestedBy === userId(actor)) throw new ApiError("You asked for this. Someone else must approve it.", 403, "SOD_SELF_APPROVAL");
  if (!approve && note.trim().length < 5) throw new ApiError("Say why you're declining.", 422);
  const [rule] = await dbClient.db.select().from(PulseRules).where(eq(PulseRules.key, key));
  const [row] = await dbClient.db.transaction(async (tx) => {
    const updated = await tx.update(PulseRuleChanges).set({ status: approve ? "applied" : "declined", decidedBy: userId(actor), decidedAt: new Date(), decisionNote: note.trim() || null }).where(eq(PulseRuleChanges.id, change.id)).returning();
    if (approve) await tx.update(PulseRules).set({ mode: change.toMode, ...(change.params ? { params: { ...rule.params, ...change.params } } : {}), updatedBy: userId(actor), updatedAt: new Date() }).where(eq(PulseRules.key, key));
    await auditPulse(tx, actor, approve ? "rule.change_approved" : "rule.change_declined", { type: "rule", id: key }, { before: { mode: rule.mode }, after: { mode: change.toMode, params: change.params }, metadata: { requestedBy: change.requestedBy }, reason: note.trim() || undefined, request });
    return updated;
  });
  return row;
}

/** Number of rule changes waiting for a decision (for the "needs you" list). */
export async function pendingChanges(): Promise<(ChangeRow & { title: string })[]> {
  const rows = await dbClient.db.select({ c: PulseRuleChanges, title: PulseRules.title }).from(PulseRuleChanges).innerJoin(PulseRules, eq(PulseRules.key, PulseRuleChanges.ruleKey)).where(eq(PulseRuleChanges.status, "pending"));
  return rows.map((r) => ({ ...r.c, title: r.title }));
}

