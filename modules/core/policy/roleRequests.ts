/**
 * Role-change requests: the two-person rule for app roles.
 *
 * An app's lead (or its access admin) holds `<module>.roles.request` and asks
 * to grant or remove one of that app's roles. Someone with
 * `core.roles.approve` (the UMS super admin) approves or declines. Approval
 * carries out the change in the same transaction, through the same code path
 * as a direct grant, so scope, SoD and audit rules are identical.
 *
 * Rules:
 *  - Only app roles can be requested; `core.*` roles are granted directly by
 *    a security admin.
 *  - Nobody requests a change for themself, and nobody decides a request they
 *    made or that changes their own access (also a DB CHECK).
 *  - Declining needs a comment. A request is decided once.
 */
import { and, desc, eq, inArray, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { RoleAssignments, RoleRequests } from "../db/schema";
import type { Actor, RequestContext } from "../actor";
import { recordAuditEvent } from "../audit/auditLog";
import { publishEvent } from "../events/eventBus";
import { evaluate, isActive, type Scope, type Subject } from "./engine";
import { getRole, getPermission, conflictsWith } from "./registry";
import { CorePermissions } from "./corePolicies";
import { grantRoleInTx, loadSubject, revokeRoleInTx, subjectForActor, validateGrant } from "./assignments";
import type { SessionAuthState } from "../identity/assurance";

export type RoleRequestRow = typeof RoleRequests.$inferSelect;
export type RoleRequestStatus = "PENDING" | "APPROVED" | "DECLINED" | "CANCELLED";

/** The permission that lets someone ask for changes to a module's roles. */
export const requestPermissionFor = (module: string) => `${module}.roles.request`;

/** Modules whose roles this subject may ask for. */
export function requestableModules(subject: Subject, modules: string[]): string[] {
  return modules.filter((m) => {
    const key = requestPermissionFor(m);
    return !!getPermission(key) && evaluate(subject, key).allowed;
  });
}

const moduleOf = (role: string) => role.split(".")[0];

export type CreateRoleRequestInput =
  | {
      action: "GRANT";
      constituentId: string;
      role: string;
      scope?: Scope;
      attributes?: Record<string, unknown>;
      validUntil?: Date | null;
      reason: string;
    }
  | {
      action: "REVOKE";
      assignmentId: string;
      reason: string;
    };

function assertCanRequest(subject: Subject, role: string, auth?: SessionAuthState) {
  const module = moduleOf(role);
  if (module === "core") {
    throw new ApiError("Platform roles are granted directly by a security admin, not requested", 400);
  }
  const key = requestPermissionFor(module);
  if (!getPermission(key)) throw new ApiError(`You can't ask for changes to ${module} roles`, 403);
  const decision = evaluate(subject, key, { auth });
  // Same statuses and codes as requirePermission, so clients handle them the same way.
  if (decision.reason === "MFA_REQUIRED") {
    throw new ApiError("This needs two-step sign-in. Verify with your authenticator app to continue.", 403, "MFA_REQUIRED");
  }
  if (decision.reason === "STEP_UP_REQUIRED") {
    throw new ApiError("For your security, confirm it's you with your authenticator app to continue.", 403, "STEP_UP_REQUIRED");
  }
  if (!decision.allowed) throw new ApiError(`You can't ask for changes to ${module} roles`, 403);
}

export async function createRoleRequest(
  input: CreateRoleRequestInput,
  actor: Actor,
  request?: RequestContext,
  /** The caller's session assurance; the request permission needs two-step sign-in. */
  auth?: SessionAuthState,
): Promise<RoleRequestRow> {
  if (actor.type !== "USER") throw new ApiError("Role changes must be asked for by a person", 400);
  const reason = input.reason.trim();
  if (reason.length < 3) throw new ApiError("Say why this change is needed", 400);

  return dbClient.db.transaction(async (tx) => {
    const requester = await subjectForActor(actor, tx);

    let values: typeof RoleRequests.$inferInsert;
    if (input.action === "GRANT") {
      // Same checks as a real grant, so a request that could never be carried out is refused now.
      const { role, scope } = validateGrant({ ...input, reason }, actor);
      assertCanRequest(requester, role.key, auth);
      values = {
        action: "GRANT",
        constituentId: input.constituentId,
        role: role.key,
        module: moduleOf(role.key),
        scopeType: scope.type,
        scopeId: scope.id ?? null,
        attributes: input.attributes ?? {},
        validUntil: input.validUntil ?? null,
        reason,
        requestedBy: actor.constituentId,
      };
    } else {
      const [assignment] = await tx
        .select()
        .from(RoleAssignments)
        .where(eq(RoleAssignments.id, input.assignmentId))
        .limit(1);
      if (!assignment || assignment.revokedAt) throw new ApiError("Active role assignment not found", 404);
      if (assignment.constituentId === actor.constituentId) {
        throw new ApiError("You can't ask to change your own access", 403);
      }
      if (!getRole(assignment.role)) throw new ApiError(`Unknown role "${assignment.role}"`, 400);
      assertCanRequest(requester, assignment.role, auth);
      values = {
        action: "REVOKE",
        constituentId: assignment.constituentId,
        role: assignment.role,
        module: moduleOf(assignment.role),
        scopeType: assignment.scopeType,
        scopeId: assignment.scopeId,
        assignmentId: assignment.id,
        reason,
        requestedBy: actor.constituentId,
      };
    }

    const [row] = await tx.insert(RoleRequests).values(values).onConflictDoNothing().returning();
    if (!row) throw new ApiError("A change like this for this person is already waiting for approval", 409);

    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "role_request.created",
      resource: { type: "role_request", id: row.id },
      after: row,
      reason,
      request,
    });
    await publishEvent(tx, {
      type: "core.role_request.created",
      aggregate: { type: "constituent", id: row.constituentId },
      payload: { requestId: row.id, action: row.action, role: row.role, module: row.module },
      actor,
    });
    return row;
  });
}

export interface DecideRoleRequestInput {
  decision: "APPROVE" | "DECLINE";
  comment?: string;
  /** Needed (with core.sod.override) when approving a grant that breaks an SoD rule. */
  sodOverrideReason?: string;
}

export async function decideRoleRequest(
  id: string,
  input: DecideRoleRequestInput,
  actor: Actor,
  request?: RequestContext,
): Promise<RoleRequestRow> {
  if (actor.type !== "USER") throw new ApiError("Role changes must be decided by a person", 400);
  const comment = input.comment?.trim() || null;
  if (input.decision === "DECLINE" && (!comment || comment.length < 3)) {
    throw new ApiError("Say why you're declining", 400);
  }

  return dbClient.db.transaction(async (tx) => {
    const approver = await subjectForActor(actor, tx);
    if (!evaluate(approver, CorePermissions.ROLES_APPROVE).allowed) {
      throw new ApiError("You don't have permission to decide role changes", 403);
    }

    const [rq] = await tx.select().from(RoleRequests).where(eq(RoleRequests.id, id)).for("update").limit(1);
    if (!rq) throw new ApiError("Role change request not found", 404);
    if (rq.status !== "PENDING") throw new ApiError(`This request is already ${rq.status.toLowerCase()}`, 409);
    if (rq.requestedBy === actor.constituentId) throw new ApiError("You can't decide a change you asked for", 403);
    if (rq.constituentId === actor.constituentId) throw new ApiError("You can't decide a change to your own access", 403);

    let resultAssignmentId: string | null = null;
    if (input.decision === "APPROVE") {
      const provenance = { viaRequestId: rq.id, requestedBy: rq.requestedBy };
      if (rq.action === "GRANT") {
        // Never turn a time-limited grant into a permanent one.
        if (rq.validUntil && rq.validUntil.getTime() <= Date.now()) {
          throw new ApiError("The end date on this request has passed. Decline it and ask again with a new date", 409);
        }
        const granted = await grantRoleInTx(
          tx,
          {
            constituentId: rq.constituentId,
            role: rq.role,
            scope: { type: rq.scopeType as Scope["type"], id: rq.scopeId },
            attributes: rq.attributes,
            validUntil: rq.validUntil,
            reason: rq.reason,
            sodOverrideReason: input.sodOverrideReason,
          },
          actor,
          request,
          provenance,
        );
        resultAssignmentId = granted.id;
      } else {
        if (!rq.assignmentId) throw new ApiError("The role this request removes no longer exists", 409);
        await revokeRoleInTx(tx, rq.assignmentId, rq.reason, actor, request, provenance);
      }
    }

    const [row] = await tx
      .update(RoleRequests)
      .set({
        status: input.decision === "APPROVE" ? "APPROVED" : "DECLINED",
        decidedBy: actor.constituentId,
        decidedAt: new Date(),
        decisionComment: comment,
        resultAssignmentId,
      })
      .where(and(eq(RoleRequests.id, id), eq(RoleRequests.status, "PENDING")))
      .returning();

    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: input.decision === "APPROVE" ? "role_request.approved" : "role_request.declined",
      resource: { type: "role_request", id: row.id },
      before: rq,
      after: row,
      reason: comment ?? undefined,
      request,
    });
    await publishEvent(tx, {
      type: input.decision === "APPROVE" ? "core.role_request.approved" : "core.role_request.declined",
      aggregate: { type: "constituent", id: row.constituentId },
      payload: { requestId: row.id, action: row.action, role: row.role, requestedBy: row.requestedBy },
      actor,
    });
    return row;
  });
}

/** The requester withdraws a request that hasn't been decided. */
export async function cancelRoleRequest(id: string, actor: Actor, request?: RequestContext): Promise<RoleRequestRow> {
  if (actor.type !== "USER") throw new ApiError("Requests are cancelled by a person", 400);
  return dbClient.db.transaction(async (tx) => {
    const [rq] = await tx.select().from(RoleRequests).where(eq(RoleRequests.id, id)).for("update").limit(1);
    if (!rq) throw new ApiError("Role change request not found", 404);
    if (rq.requestedBy !== actor.constituentId) throw new ApiError("Only the person who asked can cancel this", 403);
    if (rq.status !== "PENDING") throw new ApiError(`This request is already ${rq.status.toLowerCase()}`, 409);
    const [row] = await tx
      .update(RoleRequests)
      .set({ status: "CANCELLED" })
      .where(eq(RoleRequests.id, id))
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "role_request.cancelled",
      resource: { type: "role_request", id: row.id },
      before: rq,
      after: row,
      request,
    });
    return row;
  });
}

/**
 * Requests in the given modules, or all of them when `modules` is null (the
 * caller holds core.roles.read). The route decides visibility.
 */
export async function listRoleRequests(
  filter: { status?: RoleRequestStatus; module?: string; constituentId?: string },
  modules: string[] | null,
): Promise<RoleRequestRow[]> {
  const conditions: SQL[] = [];
  if (modules) conditions.push(inArray(RoleRequests.module, modules));
  if (filter.status) conditions.push(eq(RoleRequests.status, filter.status));
  if (filter.module) conditions.push(eq(RoleRequests.module, filter.module));
  if (filter.constituentId) conditions.push(eq(RoleRequests.constituentId, filter.constituentId));
  return dbClient.db
    .select()
    .from(RoleRequests)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(RoleRequests.requestedAt))
    .limit(200);
}

export interface RoleRequestDetails {
  request: RoleRequestRow;
  role: { key: string; label: string; module: string; sensitive: boolean; permissions: { key: string; description: string }[] } | null;
  /** The roles the person holds right now, in every app. */
  currentRoles: { role: string; label: string; module: string; scopeType: string; scopeId: string | null; attributes: Record<string, unknown>; validUntil: Date | null }[];
  /** Separation-of-duties clashes approving this would create (grants only). */
  conflicts: { withRole: string; withLabel: string; reason: string }[];
  /** The person's other role requests, newest first. */
  history: RoleRequestRow[];
}

/**
 * Everything an approver should see before deciding a role request. `modules`
 * limits it to the apps the caller may see (null = all); a request outside
 * them is "not found".
 */
export async function roleRequestDetails(id: string, modules: string[] | null, now = new Date()): Promise<RoleRequestDetails> {
  const [request] = await dbClient.db.select().from(RoleRequests).where(eq(RoleRequests.id, id));
  if (!request || (modules && !modules.includes(request.module))) throw new ApiError("Role request not found", 404);

  const def = getRole(request.role);
  const role = def
    ? {
        key: def.key,
        label: def.label,
        module: def.module,
        sensitive: !!def.sensitive,
        permissions: def.permissions.map((k) => ({ key: k, description: getPermission(k)?.description ?? k })),
      }
    : null;

  const subject = await loadSubject(request.constituentId);
  const active = subject.grants.filter((g) => isActive(g, now));
  const currentRoles = active.map((g) => {
    const r = getRole(g.role);
    return { role: g.role, label: r?.label ?? g.role, module: r?.module ?? g.role.split(".")[0], scopeType: g.scope.type, scopeId: g.scope.id ?? null, attributes: g.attributes, validUntil: g.validUntil };
  });

  const conflicts =
    request.action === "GRANT"
      ? conflictsWith(request.role, active.map((g) => g.role)).map((c) => {
          const other = c.roles[0] === request.role ? c.roles[1] : c.roles[0];
          return { withRole: other, withLabel: getRole(other)?.label ?? other, reason: c.reason };
        })
      : [];

  const history = (await listRoleRequests({ constituentId: request.constituentId }, modules)).filter((r) => r.id !== request.id).slice(0, 10);
  return { request, role, currentRoles, conflicts, history };
}
