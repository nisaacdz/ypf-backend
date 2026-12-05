/**
 * Changes to the monthly dues amount (the dues policy) go to the UMS super
 * admin for approval. Only the policy: recording payments, reminders and the
 * debtors list stay with Finance as they are.
 *
 *  - Finance asks for a new amount with a reason (one request waits at a time).
 *  - The super admin approves (the new policy starts at once) or declines,
 *    with a comment. Nobody decides their own request.
 *  - The person who asked can cancel while it's waiting.
 *  - A super admin can still set the amount directly.
 *
 * Every step is in the platform audit trail.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor } from "@/modules/core/public";
import type { RequestContext } from "@/modules/core/actor";
import { getActiveDuesPolicy, setDuesPolicy } from "./duesService";

export type DuesPolicyRequestStatus = "PENDING" | "APPROVED" | "DECLINED" | "CANCELLED";
type Row = typeof schema.DuesPolicyRequests.$inferSelect;

const userOf = (actor: Actor) => {
  if (actor.type !== "USER") throw new ApiError("Only people can do this", 400);
  return actor.constituentId;
};

async function withNames(rows: Row[]) {
  const ids = [...new Set(rows.flatMap((r) => [r.requestedBy, r.decidedBy]).filter((x): x is string => !!x))];
  const people = ids.length
    ? await dbClient.db
        .select({ id: schema.Constituents.id, firstName: schema.Constituents.firstName, lastName: schema.Constituents.lastName, preferredName: schema.Constituents.preferredName })
        .from(schema.Constituents)
        .where(inArray(schema.Constituents.id, ids))
    : [];
  const name = new Map(people.map((p) => [p.id, `${p.preferredName || p.firstName} ${p.lastName}`.trim()]));
  return rows.map((r) => ({ ...r, requestedByName: name.get(r.requestedBy) ?? null, decidedByName: r.decidedBy ? (name.get(r.decidedBy) ?? null) : null }));
}

export async function listDuesPolicyRequests(filter: { status?: DuesPolicyRequestStatus } = {}) {
  const rows = await dbClient.db
    .select()
    .from(schema.DuesPolicyRequests)
    .where(filter.status ? eq(schema.DuesPolicyRequests.status, filter.status) : undefined)
    .orderBy(desc(schema.DuesPolicyRequests.requestedAt))
    .limit(50);
  return withNames(rows);
}

function normalise(input: { amount: number; currency: string }) {
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new ApiError("The amount must be more than zero", 400);
  const currency = input.currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new ApiError("Currency must be a 3-letter code", 400);
  return { amount: input.amount.toFixed(2), currency };
}

/** Finance asks for a new monthly amount. */
export async function requestDuesPolicyChange(input: { amount: number; currency: string; reason: string }, actor: Actor, request?: RequestContext) {
  const me = userOf(actor);
  const { amount, currency } = normalise(input);
  const current = await getActiveDuesPolicy();
  if (current && current.amount === amount && current.currency === currency) {
    throw new ApiError(`Dues are already ${currency} ${amount} a month`, 400);
  }
  try {
    return await dbClient.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(schema.DuesPolicyRequests)
        .values({ amount, currency, previousAmount: current?.amount ?? null, previousCurrency: current?.currency ?? null, reason: input.reason.trim(), requestedBy: me })
        .returning();
      await recordAuditEvent(tx, {
        actor,
        module: "ums",
        action: "dues_policy.change_requested",
        resource: { type: "dues_policy_request", id: row.id },
        before: current ? { amount: current.amount, currency: current.currency } : null,
        after: { amount, currency },
        reason: row.reason,
        request,
      });
      return row;
    });
  } catch (err) {
    if ((err as { cause?: { code?: string }; code?: string }).cause?.code === "23505" || (err as { code?: string }).code === "23505") {
      throw new ApiError("A change to the dues amount is already waiting for approval. Cancel it first, or wait for the decision.", 409, "ALREADY_PENDING");
    }
    throw err;
  }
}

/** The super admin approves (the new amount starts now) or declines. */
export async function decideDuesPolicyRequest(id: string, input: { decision: "APPROVE" | "DECLINE"; comment?: string }, actor: Actor, request?: RequestContext) {
  const me = userOf(actor);
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx.select().from(schema.DuesPolicyRequests).where(eq(schema.DuesPolicyRequests.id, id)).for("update");
    if (!row) throw new ApiError("Request not found", 404);
    if (row.status !== "PENDING") throw new ApiError(`This request is already ${row.status.toLowerCase()}`, 409);
    if (row.requestedBy === me) throw new ApiError("You can't decide your own request", 403, "SELF_DECISION");
    const comment = input.comment?.trim() || null;
    if (input.decision === "DECLINE" && !comment) throw new ApiError("Say why you're declining, so Finance knows what to change", 400);

    let resultPolicyId: string | null = null;
    if (input.decision === "APPROVE") {
      const policy = await setDuesPolicy({ amount: Number(row.amount), currency: row.currency, createdBy: row.requestedBy }, tx);
      resultPolicyId = policy.id;
    }
    const [updated] = await tx
      .update(schema.DuesPolicyRequests)
      .set({ status: input.decision === "APPROVE" ? "APPROVED" : "DECLINED", decidedBy: me, decidedAt: new Date(), decisionComment: comment, resultPolicyId })
      .where(and(eq(schema.DuesPolicyRequests.id, id), eq(schema.DuesPolicyRequests.status, "PENDING")))
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "ums",
      action: input.decision === "APPROVE" ? "dues_policy.change_approved" : "dues_policy.change_declined",
      resource: { type: "dues_policy_request", id },
      before: row.previousAmount ? { amount: row.previousAmount, currency: row.previousCurrency } : null,
      after: { amount: row.amount, currency: row.currency },
      metadata: { resultPolicyId, requestedBy: row.requestedBy },
      reason: comment ?? undefined,
      request,
    });
    return updated;
  });
}

/** The person who asked withdraws it while it's waiting. */
export async function cancelDuesPolicyRequest(id: string, actor: Actor, request?: RequestContext) {
  const me = userOf(actor);
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx.select().from(schema.DuesPolicyRequests).where(eq(schema.DuesPolicyRequests.id, id)).for("update");
    if (!row) throw new ApiError("Request not found", 404);
    if (row.requestedBy !== me) throw new ApiError("Only the person who asked can cancel this", 403);
    if (row.status !== "PENDING") throw new ApiError(`This request is already ${row.status.toLowerCase()}`, 409);
    const [updated] = await tx.update(schema.DuesPolicyRequests).set({ status: "CANCELLED" }).where(eq(schema.DuesPolicyRequests.id, id)).returning();
    await recordAuditEvent(tx, { actor, module: "ums", action: "dues_policy.change_cancelled", resource: { type: "dues_policy_request", id }, request });
    return updated;
  });
}

/** A super admin sets the amount directly (they're the approver). Audited. */
export async function setDuesPolicyDirectly(input: { amount: number; currency: string; reason?: string }, actor: Actor, request?: RequestContext) {
  const me = userOf(actor);
  const { amount, currency } = normalise(input);
  return dbClient.db.transaction(async (tx) => {
    const current = await getActiveDuesPolicy(tx);
    const policy = await setDuesPolicy({ amount: Number(amount), currency, createdBy: me }, tx);
    // A waiting request is overtaken by the new amount.
    const overtaken = await tx
      .update(schema.DuesPolicyRequests)
      .set({ status: "CANCELLED", decisionComment: "Overtaken: the super admin set the amount directly" })
      .where(eq(schema.DuesPolicyRequests.status, "PENDING"))
      .returning({ id: schema.DuesPolicyRequests.id });
    await recordAuditEvent(tx, {
      actor,
      module: "ums",
      action: "dues_policy.set",
      resource: { type: "dues_policy", id: policy.id },
      before: current ? { amount: current.amount, currency: current.currency } : null,
      after: { amount: policy.amount, currency: policy.currency },
      metadata: overtaken.length ? { cancelledRequests: overtaken.map((o) => o.id) } : undefined,
      reason: input.reason?.trim() || undefined,
      request,
    });
    return policy;
  });
}

