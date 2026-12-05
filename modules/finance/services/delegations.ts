/**
 * Handing your Finance approvals to someone while you're away. The platform
 * core keeps the delegation (and lets the delegate act for you); Finance adds
 * its own rules first:
 *
 *  - only someone who approves something in Finance has anything to hand over
 *  - the Finance Director's approvals never go to someone who prepares or
 *    sends payments (accountant, treasurer): that would let one person both
 *    raise and approve
 */
import { and, eq, gt, isNull, like, lte, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { createDelegation, type Actor, type RequestContext } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { FinanceRoles } from "../policies";

const APPROVERS: string[] = [FinanceRoles.BUDGET_HOLDER, FinanceRoles.DIRECTOR, FinanceRoles.EXECUTIVE_APPROVER, FinanceRoles.BOARD_APPROVER];
const PREPARERS: string[] = [FinanceRoles.ACCOUNTANT, FinanceRoles.TREASURER];

async function financeRolesOf(constituentId: string): Promise<string[]> {
  const now = new Date();
  const rows = await dbClient.db
    .select({ role: RoleAssignments.role })
    .from(RoleAssignments)
    .where(
      and(
        eq(RoleAssignments.constituentId, constituentId),
        like(RoleAssignments.role, "finance.%"),
        isNull(RoleAssignments.revokedAt),
        lte(RoleAssignments.validFrom, now),
        or(isNull(RoleAssignments.validUntil), gt(RoleAssignments.validUntil, now)),
      ),
    );
  return rows.map((r) => r.role);
}

export async function delegateApprovals(
  input: { delegateId: string; validFrom?: Date; validUntil: Date; reason: string },
  actor: Actor,
  request?: RequestContext,
) {
  if (actor.type !== "USER") throw new ApiError("Delegations are created by people", 400);
  const [mine, theirs] = await Promise.all([financeRolesOf(actor.constituentId), financeRolesOf(input.delegateId)]);
  if (!mine.some((r) => APPROVERS.includes(r))) throw new ApiError("You don't approve anything, so there's nothing to hand over", 409);
  if (mine.includes(FinanceRoles.DIRECTOR) && theirs.some((r) => PREPARERS.includes(r))) {
    throw new ApiError("The Finance Director's approvals can't go to someone who prepares or sends payments", 409, "SOD_VIOLATION");
  }
  return createDelegation({ ...input, permission: null }, actor, request);
}
