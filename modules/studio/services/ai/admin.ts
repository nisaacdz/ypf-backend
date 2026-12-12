/**
 * The AI budget screen: what has been spent, who spent it, and the comms lead's
 * changes to limits, personal limits and prices. Every change is audited, with
 * the reason, in the same transaction as the change.
 */
import { and, desc, eq, gt, inArray, isNull, like, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { Constituents } from "@/db/schema/core";
import { RoleAssignments, recordAuditEvent, type Actor, type DbOrTx, type RequestContext } from "@/modules/core/public";
import { StudioAiBudgets, StudioAiPersonLimits, StudioAiPrices, StudioAiUsage } from "../../db/schema";
import { budgetFor, limitFor, monthOf, personLimits, priceList } from "./budget";
import { AI_CATALOG, MONEY, PRICE_FORMAT, defaultPrices, fromCents, toCents } from "./catalog";

export interface UsageRow {
  id: string;
  userId: string;
  feature: string;
  cost: string;
  at: string;
  subject: string;
}

export interface AiUsageView {
  budget: { month: string; cap: string; perUser: string; people?: Record<string, string>; prices?: Record<string, string> };
  spent: string;
  mine: string;
  myLimit: string;
  defaults: Record<string, string>;
  uses: number;
  people: { id: string; name: string; spent: number; limit: string; custom: boolean }[];
  byFeature: { feature: string; cost: number }[];
  byUser: { user: string; cost: number }[];
  recent: UsageRow[];
  prices: Record<string, string>;
}

const nameOf = (c: { firstName: string; lastName: string }) => `${c.firstName} ${c.lastName}`.trim();

async function namesOf(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await dbClient.db.select({ id: Constituents.id, firstName: Constituents.firstName, lastName: Constituents.lastName }).from(Constituents).where(inArray(Constituents.id, ids));
  return new Map(rows.map((r) => [r.id, nameOf(r)]));
}

/** People holding any Studio role right now. */
export async function studioPeople(): Promise<string[]> {
  const now = new Date();
  const rows = await dbClient.db
    .selectDistinct({ id: RoleAssignments.constituentId })
    .from(RoleAssignments)
    .where(and(like(RoleAssignments.role, "studio.%"), isNull(RoleAssignments.revokedAt), or(isNull(RoleAssignments.validUntil), gt(RoleAssignments.validUntil, now))));
  return rows.map((r) => r.id);
}

/** `org` = the caller may see everyone's spend (comms lead, board oversight); otherwise only their own. */
export async function aiUsage(userId: string, org: boolean): Promise<AiUsageView> {
  const month = monthOf();
  const [budget, limits, prices] = await Promise.all([budgetFor(month), personLimits(), priceList()]);
  const usage = await dbClient.db.select().from(StudioAiUsage).where(eq(StudioAiUsage.month, month)).orderBy(desc(StudioAiUsage.at));
  const sum = (rows: { costGhs: string }[]) => rows.reduce((n, r) => n + toCents(r.costGhs), 0);
  const mineRows = usage.filter((u) => u.userId === userId);
  const mineLimit = await limitFor(userId, budget.perUser);
  const defaults = defaultPrices();
  const changedPrices = Object.fromEntries(Object.entries(prices).filter(([k, v]) => toCents(v) !== toCents(defaults[k] ?? "-1")));

  let people: AiUsageView["people"] = [];
  let byUser: AiUsageView["byUser"] = [];
  const visible = org ? usage : mineRows;
  const names = await namesOf(org ? [...new Set([...(await studioPeople()), ...usage.map((u) => u.userId), ...limits.keys()])] : []);
  if (org) {
    people = [...names.entries()]
      .map(([id, name]) => ({ id, name, spent: sum(usage.filter((u) => u.userId === id)) / 100, limit: limits.get(id) ?? budget.perUser, custom: limits.has(id) }))
      .sort((a, b) => b.spent - a.spent || a.name.localeCompare(b.name));
    byUser = [...new Set(usage.map((u) => u.userId))]
      .map((id) => ({ user: names.get(id) ?? "Someone", cost: sum(usage.filter((u) => u.userId === id)) / 100 }))
      .sort((a, b) => b.cost - a.cost);
  }
  return {
    budget: { month, cap: budget.cap, perUser: budget.perUser, people: Object.fromEntries(limits), prices: changedPrices },
    spent: fromCents(sum(usage)),
    mine: fromCents(sum(mineRows)),
    myLimit: mineLimit.limit,
    defaults,
    uses: usage.length,
    people,
    byFeature: [...new Set(usage.map((u) => u.featureKey))]
      .map((f) => ({ feature: f, cost: sum(usage.filter((u) => u.featureKey === f)) / 100 }))
      .sort((a, b) => b.cost - a.cost),
    byUser,
    recent: visible.slice(0, 25).map((u) => ({ id: u.id, userId: u.userId, feature: u.featureKey, cost: u.costGhs, at: u.at.toISOString(), subject: u.subject })),
    prices,
  };
}

function checkReason(reason: string): string {
  const r = reason.trim();
  if (r.length < 5) throw new ApiError("Say why", 422);
  return r;
}

function checkPrices(prices: Record<string, string>): void {
  for (const [k, v] of Object.entries(prices)) {
    if (!(k in AI_CATALOG) || !PRICE_FORMAT.test(v)) throw new ApiError(`Check the price for ${k.replace("studio.", "")}`, 422);
  }
}

/** Writes new price rows for every feature whose price differs from the one in force. Features left out go back to the default. */
async function applyPrices(tx: DbOrTx, prices: Record<string, string>, by: string, reason: string): Promise<string[]> {
  const now = new Date();
  const current = await priceList(now, tx);
  const wanted = { ...defaultPrices(), ...prices };
  const changes: string[] = [];
  for (const [k, def] of Object.entries(AI_CATALOG)) {
    const next = Number(wanted[k]).toFixed(2);
    if (toCents(next) === toCents(current[k])) continue;
    await tx.insert(StudioAiPrices).values({ featureKey: k, unit: def.unit, priceGhs: next, validFrom: now, setBy: by, reason });
    changes.push(`${k.replace("studio.", "")} ${current[k]} → ${next}`);
  }
  return changes;
}

interface Ctx {
  actor: Actor & { type: "USER" };
  request?: RequestContext;
}

/** Limits, and optionally prices, saved together. Applies to this month and every month after, until changed. */
export async function setBudget(ctx: Ctx, input: { cap: string; perUser: string; reason: string; prices?: Record<string, string> }) {
  const { cap, perUser } = input;
  if (!MONEY.test(cap) || !MONEY.test(perUser)) throw new ApiError("Enter amounts like 1500.00", 422);
  if (toCents(perUser) > toCents(cap)) throw new ApiError("The per-person limit can't be more than YPF's limit", 422);
  if (input.prices) checkPrices(input.prices);
  const reason = checkReason(input.reason);
  const month = monthOf();
  await dbClient.db.transaction(async (tx) => {
    const before = await budgetFor(month, tx);
    const capN = fromCents(toCents(cap));
    const perN = fromCents(toCents(perUser));
    await tx
      .insert(StudioAiBudgets)
      .values({ month, capGhs: capN, perUserCapGhs: perN, raisedBy: ctx.actor.constituentId, reason })
      .onConflictDoUpdate({ target: StudioAiBudgets.month, set: { capGhs: capN, perUserCapGhs: perN, raisedBy: ctx.actor.constituentId, reason, updatedAt: new Date() } });
    const priceChanges = input.prices ? await applyPrices(tx, input.prices, ctx.actor.constituentId, reason) : [];
    await recordAuditEvent(tx, {
      actor: ctx.actor,
      module: "studio",
      action: "ai_budget.changed",
      resource: { type: "ai_budget", id: month },
      before: { cap: before.cap, perUser: before.perUser },
      after: { cap: capN, perUser: perN },
      metadata: priceChanges.length ? { prices: priceChanges } : undefined,
      reason,
      request: ctx.request,
    });
  });
}

/** A personal limit for one person (`null` goes back to the standard per-person limit). */
export async function setPersonLimit(ctx: Ctx, userId: string, limit: string | null, rawReason: string) {
  if (limit !== null && !MONEY.test(limit)) throw new ApiError("Enter an amount like 250.00", 422);
  const reason = checkReason(rawReason);
  const [person] = await dbClient.db.select({ id: Constituents.id }).from(Constituents).where(eq(Constituents.id, userId));
  if (!person) throw new ApiError("Person not found", 404);
  await dbClient.db.transaction(async (tx) => {
    const [before] = await tx.select().from(StudioAiPersonLimits).where(eq(StudioAiPersonLimits.userId, userId));
    if (limit === null) await tx.delete(StudioAiPersonLimits).where(eq(StudioAiPersonLimits.userId, userId));
    else {
      const n = fromCents(toCents(limit));
      await tx
        .insert(StudioAiPersonLimits)
        .values({ userId, limitGhs: n, setBy: ctx.actor.constituentId, reason })
        .onConflictDoUpdate({ target: StudioAiPersonLimits.userId, set: { limitGhs: n, setBy: ctx.actor.constituentId, reason, updatedAt: new Date() } });
    }
    await recordAuditEvent(tx, {
      actor: ctx.actor,
      module: "studio",
      action: "ai_person_limit.changed",
      resource: { type: "constituent", id: userId },
      before: { limit: before?.limitGhs ?? null },
      after: { limit: limit === null ? null : fromCents(toCents(limit)) },
      reason,
      request: ctx.request,
    });
  });
}

/** What each AI action costs YPF. Prices left out go back to the defaults. */
export async function setPrices(ctx: Ctx, prices: Record<string, string>, rawReason: string) {
  checkPrices(prices);
  const reason = checkReason(rawReason);
  await dbClient.db.transaction(async (tx) => {
    const changes = await applyPrices(tx, prices, ctx.actor.constituentId, reason);
    await recordAuditEvent(tx, {
      actor: ctx.actor,
      module: "studio",
      action: "ai_prices.changed",
      resource: { type: "ai_budget", id: monthOf() },
      metadata: { changes },
      reason,
      request: ctx.request,
    });
  });
}

