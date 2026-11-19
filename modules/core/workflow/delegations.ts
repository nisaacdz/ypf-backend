/**
 * Out-of-office delegation: someone who is away lets a colleague act on
 * their approval steps for a bounded period. The delegate acts *with the
 * delegator's authority* (scope and limits), and segregation of duties
 * applies to both people.
 */
import { and, eq, gt, isNull, lte } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { ApprovalDelegations } from "../db/schema";
import type { DbOrTx } from "../db/types";
import type { Actor, RequestContext } from "../actor";
import { recordAuditEvent } from "../audit/auditLog";
import { getPermission } from "../policy/registry";

export type DelegationRow = typeof ApprovalDelegations.$inferSelect;

const MAX_DELEGATION_DAYS = 60;

export async function createDelegation(
  input: { delegateId: string; permission?: string | null; validFrom?: Date; validUntil: Date; reason: string },
  actor: Actor,
  request?: RequestContext,
): Promise<DelegationRow> {
  if (actor.type !== "USER") throw new ApiError("Delegations are created by people", 400);
  if (input.delegateId === actor.constituentId) throw new ApiError("You can't delegate to yourself", 400);
  if (input.permission && !getPermission(input.permission)) {
    throw new ApiError(`Unknown permission "${input.permission}"`, 400);
  }
  const from = input.validFrom ?? new Date();
  if (input.validUntil.getTime() <= from.getTime()) throw new ApiError("validUntil must be after validFrom", 400);
  if (input.validUntil.getTime() - from.getTime() > MAX_DELEGATION_DAYS * 86_400_000) {
    throw new ApiError(`Delegations can last at most ${MAX_DELEGATION_DAYS} days`, 400);
  }
  if (!input.reason.trim()) throw new ApiError("A reason is required", 400);

  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(ApprovalDelegations)
      .values({
        delegatorId: actor.constituentId,
        delegateId: input.delegateId,
        permission: input.permission ?? null,
        validFrom: from,
        validUntil: input.validUntil,
        reason: input.reason,
      })
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "delegation.created",
      resource: { type: "approval_delegation", id: row.id },
      after: row,
      request,
    });
    return row;
  });
}

export async function revokeDelegation(id: string, actor: Actor, request?: RequestContext): Promise<void> {
  if (actor.type !== "USER") throw new ApiError("Delegations are revoked by people", 400);
  await dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .update(ApprovalDelegations)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(ApprovalDelegations.id, id),
          eq(ApprovalDelegations.delegatorId, actor.constituentId),
          isNull(ApprovalDelegations.revokedAt),
        ),
      )
      .returning();
    if (!row) throw new ApiError("Delegation not found", 404);
    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "delegation.revoked",
      resource: { type: "approval_delegation", id },
      request,
    });
  });
}

/** Delegations currently in force where `delegateId` may act for someone else. */
export async function activeDelegationsFor(delegateId: string, db: DbOrTx = dbClient.db): Promise<DelegationRow[]> {
  const now = new Date();
  return db
    .select()
    .from(ApprovalDelegations)
    .where(
      and(
        eq(ApprovalDelegations.delegateId, delegateId),
        isNull(ApprovalDelegations.revokedAt),
        lte(ApprovalDelegations.validFrom, now),
        gt(ApprovalDelegations.validUntil, now),
      ),
    );
}

export async function listMyDelegations(constituentId: string): Promise<{ given: DelegationRow[]; received: DelegationRow[] }> {
  const db = dbClient.db;
  const now = new Date();
  const [given, received] = await Promise.all([
    db
      .select()
      .from(ApprovalDelegations)
      .where(and(eq(ApprovalDelegations.delegatorId, constituentId), isNull(ApprovalDelegations.revokedAt), gt(ApprovalDelegations.validUntil, now))),
    activeDelegationsFor(constituentId),
  ]);
  return { given, received };
}
