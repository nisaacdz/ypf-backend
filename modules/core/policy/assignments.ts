/**
 * Role assignment persistence: loading subjects, granting and revoking roles.
 * Every grant and revoke is audited and emits an event in the same transaction.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Committees } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import { RoleAssignments } from "../db/schema";
import type { DbOrTx, Tx } from "../db/types";
import type { Actor, RequestContext } from "../actor";
import { recordAuditEvent } from "../audit/auditLog";
import { publishEvent } from "../events/eventBus";
import { evaluate, isActive, type Grant, type Scope, type Subject } from "./engine";
import { conflictsWith, getRole, type RoleDef } from "./registry";
import { COMMITTEE_ROLE_BRIDGE, CorePermissions, LEGACY_ROLE_BRIDGE } from "./corePolicies";

export type AssignmentRow = typeof RoleAssignments.$inferSelect;

function toGrant(row: AssignmentRow): Grant {
  return {
    assignmentId: row.id,
    role: row.role,
    scope: { type: row.scopeType as Scope["type"], id: row.scopeId },
    attributes: row.attributes ?? {},
    validFrom: row.validFrom,
    validUntil: row.validUntil,
  };
}

function legacyGrants(legacyRoles: string[] | undefined): Grant[] {
  const out: Grant[] = [];
  for (const legacy of legacyRoles ?? []) {
    for (const role of LEGACY_ROLE_BRIDGE[legacy] ?? []) {
      out.push({
        role,
        scope: { type: "global" },
        attributes: { implicitFrom: legacy },
        validFrom: new Date(0),
        validUntil: null,
      });
    }
  }
  return out;
}

const COMMITTEE_TITLE = /^MEMBER\.(?:committeechair|committeemember)\.([0-9a-f-]{36})$/i;

/** Committee ids taken from UMS title roles (`MEMBER.committeechair.<id>`, `MEMBER.committeemember.<id>`). */
export function committeeIdsFrom(legacyRoles: string[] | undefined): string[] {
  const ids = new Set<string>();
  for (const r of legacyRoles ?? []) {
    const m = COMMITTEE_TITLE.exec(r);
    if (m) ids.add(m[1].toLowerCase());
  }
  return [...ids];
}

/**
 * Implicit grants from UMS committee seats (e.g. the management board gets
 * core.board_member). Archived committees grant nothing. One indexed query,
 * and only when the person sits on a committee at all.
 */
async function committeeGrants(legacyRoles: string[] | undefined, db: DbOrTx): Promise<Grant[]> {
  const ids = committeeIdsFrom(legacyRoles);
  const aliases = Object.keys(COMMITTEE_ROLE_BRIDGE);
  if (ids.length === 0 || aliases.length === 0) return [];
  const rows = await db
    .select({ alias: Committees.alias })
    .from(Committees)
    .where(and(inArray(Committees.id, ids), inArray(Committees.alias, aliases), isNull(Committees.archivedAt)));
  const out: Grant[] = [];
  for (const { alias } of rows) {
    for (const role of COMMITTEE_ROLE_BRIDGE[alias] ?? []) {
      out.push({
        role,
        scope: { type: "global" },
        attributes: { implicitFrom: `committee:${alias}` },
        validFrom: new Date(0),
        validUntil: null,
      });
    }
  }
  return out;
}

/** Loads the active (non-revoked) grants for a constituent, plus legacy and committee bridges. */
export async function loadSubject(
  constituentId: string,
  legacyRoles?: string[],
  db: DbOrTx = dbClient.db,
): Promise<Subject> {
  // Sequential on purpose: `db` may be a transaction, which runs one query at a time.
  const rows = await db
    .select()
    .from(RoleAssignments)
    .where(and(eq(RoleAssignments.constituentId, constituentId), isNull(RoleAssignments.revokedAt)));
  const fromCommittees = await committeeGrants(legacyRoles, db);
  return {
    constituentId,
    grants: [...rows.map(toGrant), ...legacyGrants(legacyRoles), ...fromCommittees],
  };
}

export async function subjectForActor(actor: Actor, db: DbOrTx = dbClient.db): Promise<Subject> {
  if (actor.type !== "USER") {
    throw new ApiError("System actors have no policy subject", 500);
  }
  return loadSubject(actor.constituentId, actor.legacyRoles, db);
}

export interface AssignRoleInput {
  constituentId: string;
  role: string;
  scope?: Scope;
  attributes?: Record<string, unknown>;
  validUntil?: Date | null;
  reason?: string;
  /** Required to grant a role that conflicts with one the person holds. Needs core.sod.override. */
  sodOverrideReason?: string;
}

/**
 * Checks that don't need the database: the role exists, can be granted at the
 * scope, isn't for the actor themself, and has what a sensitive role needs.
 * Shared by direct grants and by role-change requests (so a request that can
 * never be approved is refused up front).
 */
export function validateGrant(input: AssignRoleInput, actor: Actor): { role: RoleDef; scope: Scope } {
  if (actor.type !== "USER") throw new ApiError("Roles must be granted by a person", 400);

  const role = getRole(input.role);
  if (!role) throw new ApiError(`Unknown role "${input.role}"`, 400);

  const scope: Scope = input.scope ?? { type: "global" };
  if (!role.scopeTypes.includes(scope.type)) {
    throw new ApiError(`Role "${role.key}" can't be granted at scope "${scope.type}"`, 400);
  }
  if (scope.type !== "global" && !scope.id) {
    throw new ApiError(`Scope "${scope.type}" needs an id`, 400);
  }
  if (input.constituentId === actor.constituentId) {
    throw new ApiError("You can't grant roles to yourself", 403);
  }
  if (role.sensitive && !input.reason?.trim()) {
    throw new ApiError(`Granting "${role.key}" requires a reason`, 400);
  }
  if (input.validUntil && input.validUntil.getTime() <= Date.now()) {
    throw new ApiError("validUntil must be in the future", 400);
  }
  return { role, scope };
}

export interface GrantProvenance {
  /** Set when the grant carries out an approved role-change request. */
  viaRequestId?: string;
  requestedBy?: string;
}

/**
 * Grants a role inside a transaction. The caller has already decided the
 * actor may do this (core.roles.assign, or an approved request); the SoD
 * check and its override permission are enforced here for every path.
 */
export async function grantRoleInTx(
  tx: Tx,
  input: AssignRoleInput,
  actor: Actor,
  request?: RequestContext,
  provenance: GrantProvenance = {},
): Promise<AssignmentRow> {
  const { role, scope } = validateGrant(input, actor);
  if (actor.type !== "USER") throw new ApiError("Roles must be granted by a person", 400);
  const granter = await subjectForActor(actor, tx);

  // Serialise grants per person so two concurrent grants can't both slip past the SoD check.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('core.role_assignments'), hashtext(${input.constituentId}))`);

  const target = await loadSubject(input.constituentId, undefined, tx);
  const now = new Date();
  const held = target.grants.filter((g) => isActive(g, now)).map((g) => g.role);
  const conflicts = conflictsWith(role.key, held);

  if (conflicts.length > 0) {
    if (!input.sodOverrideReason?.trim()) {
      throw new ApiError(
        `SOD_CONFLICT: ${conflicts.map((c) => `${c.roles.join(" ↔ ")} (${c.reason})`).join("; ")}`,
        409,
      );
    }
    if (!evaluate(granter, CorePermissions.SOD_OVERRIDE).allowed) {
      throw new ApiError("Overriding a separation-of-duties conflict needs core.sod.override", 403);
    }
  }

  // An expired-but-not-revoked grant of the same role/scope blocks the unique index; retire it.
  await revokeMatching(tx, input.constituentId, role.key, scope, actor, "superseded by new grant", true);

  const [row] = await tx
    .insert(RoleAssignments)
    .values({
      constituentId: input.constituentId,
      role: role.key,
      scopeType: scope.type,
      scopeId: scope.id ?? null,
      attributes: input.attributes ?? {},
      validUntil: input.validUntil ?? null,
      grantedBy: actor.constituentId,
      reason: input.reason ?? null,
      sodOverrideReason: conflicts.length > 0 ? input.sodOverrideReason! : null,
    })
    .onConflictDoNothing()
    .returning();

  if (!row) throw new ApiError("This person already holds that role at that scope", 409);

  const metadata = {
    ...(conflicts.length > 0 ? { conflicts, sodOverrideReason: input.sodOverrideReason } : {}),
    ...(provenance.viaRequestId ? { viaRequestId: provenance.viaRequestId, requestedBy: provenance.requestedBy } : {}),
  };
  await recordAuditEvent(tx, {
    actor,
    module: "core",
    action: conflicts.length > 0 ? "role.assigned_with_sod_override" : "role.assigned",
    resource: { type: "role_assignment", id: row.id },
    after: row,
    reason: input.reason,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    request,
  });
  await publishEvent(tx, {
    type: "core.role.assigned",
    aggregate: { type: "constituent", id: input.constituentId },
    payload: { assignmentId: row.id, role: row.role, scopeType: row.scopeType, scopeId: row.scopeId },
    actor,
  });
  return row;
}

export async function assignRole(
  input: AssignRoleInput,
  actor: Actor,
  request?: RequestContext,
): Promise<AssignmentRow> {
  validateGrant(input, actor);
  return dbClient.db.transaction(async (tx) => {
    const granter = await subjectForActor(actor, tx);
    if (!evaluate(granter, CorePermissions.ROLES_ASSIGN).allowed) {
      throw new ApiError("You don't have permission to grant roles", 403);
    }
    return grantRoleInTx(tx, input, actor, request);
  });
}

async function revokeMatching(
  tx: Tx,
  constituentId: string,
  role: string,
  scope: Scope,
  actor: Actor,
  reason: string,
  onlyExpired: boolean,
) {
  const rows = await tx
    .update(RoleAssignments)
    .set({
      revokedAt: new Date(),
      revokedBy: actor.type === "USER" ? actor.constituentId : null,
      revokeReason: reason,
    })
    .where(
      and(
        eq(RoleAssignments.constituentId, constituentId),
        eq(RoleAssignments.role, role),
        eq(RoleAssignments.scopeType, scope.type),
        scope.id ? eq(RoleAssignments.scopeId, scope.id) : isNull(RoleAssignments.scopeId),
        isNull(RoleAssignments.revokedAt),
        onlyExpired ? sql`${RoleAssignments.validUntil} <= now()` : sql`true`,
      ),
    )
    .returning();
  for (const r of rows) {
    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "role.revoked",
      resource: { type: "role_assignment", id: r.id },
      after: r,
      reason,
    });
  }
  return rows;
}

/** Revokes one active assignment inside a transaction. The caller has checked the actor may. */
export async function revokeRoleInTx(
  tx: Tx,
  assignmentId: string,
  reason: string,
  actor: Actor,
  request?: RequestContext,
  provenance: GrantProvenance = {},
): Promise<AssignmentRow> {
  if (!reason.trim()) throw new ApiError("A reason is required to revoke a role", 400);
  const [row] = await tx
    .update(RoleAssignments)
    .set({
      revokedAt: new Date(),
      revokedBy: actor.type === "USER" ? actor.constituentId : null,
      revokeReason: reason,
    })
    .where(and(eq(RoleAssignments.id, assignmentId), isNull(RoleAssignments.revokedAt)))
    .returning();
  if (!row) throw new ApiError("Active role assignment not found", 404);

  await recordAuditEvent(tx, {
    actor,
    module: "core",
    action: "role.revoked",
    resource: { type: "role_assignment", id: row.id },
    after: row,
    reason,
    metadata: provenance.viaRequestId ? { viaRequestId: provenance.viaRequestId, requestedBy: provenance.requestedBy } : undefined,
    request,
  });
  await publishEvent(tx, {
    type: "core.role.revoked",
    aggregate: { type: "constituent", id: row.constituentId },
    payload: { assignmentId: row.id, role: row.role },
    actor,
  });
  return row;
}

export async function revokeRole(
  assignmentId: string,
  reason: string,
  actor: Actor,
  request?: RequestContext,
): Promise<AssignmentRow> {
  if (!reason.trim()) throw new ApiError("A reason is required to revoke a role", 400);

  return dbClient.db.transaction(async (tx) => {
    if (actor.type === "USER") {
      const revoker = await subjectForActor(actor, tx);
      if (!evaluate(revoker, CorePermissions.ROLES_ASSIGN).allowed) {
        throw new ApiError("You don't have permission to revoke roles", 403);
      }
    }
    return revokeRoleInTx(tx, assignmentId, reason, actor, request);
  });
}

/**
 * Revokes every active grant a person holds, optionally limited to some
 * modules. HR's termination handler calls this with a SYSTEM actor.
 */
export async function revokeAllRoles(
  tx: Tx,
  constituentId: string,
  reason: string,
  actor: Actor,
  modules?: string[],
): Promise<number> {
  const conditions = [eq(RoleAssignments.constituentId, constituentId), isNull(RoleAssignments.revokedAt)];
  if (modules && modules.length > 0) {
    conditions.push(
      sql`split_part(${RoleAssignments.role}, '.', 1) IN (${sql.join(modules.map((m) => sql`${m}`), sql`, `)})`,
    );
  }
  const rows = await tx
    .update(RoleAssignments)
    .set({
      revokedAt: new Date(),
      revokedBy: actor.type === "USER" ? actor.constituentId : null,
      revokeReason: reason,
    })
    .where(and(...conditions))
    .returning();

  if (rows.length > 0) {
    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "role.revoked_all",
      resource: { type: "constituent", id: constituentId },
      after: rows.map((r) => ({ id: r.id, role: r.role, scopeType: r.scopeType, scopeId: r.scopeId })),
      reason,
    });
    await publishEvent(tx, {
      type: "core.roles.revoked_all",
      aggregate: { type: "constituent", id: constituentId },
      payload: { count: rows.length, modules: modules ?? null },
      actor,
    });
  }
  return rows.length;
}

/** Who holds a role right now (constituent ids), e.g. to route work to the HR Manager. */
export async function activeRoleHolders(role: string, db: DbOrTx = dbClient.db): Promise<string[]> {
  const now = new Date().toISOString();
  const rows = await db
    .select({ id: RoleAssignments.constituentId })
    .from(RoleAssignments)
    .where(and(eq(RoleAssignments.role, role), isNull(RoleAssignments.revokedAt), sql`${RoleAssignments.validFrom} <= ${now}`, sql`(${RoleAssignments.validUntil} IS NULL OR ${RoleAssignments.validUntil} > ${now})`));
  return [...new Set(rows.map((r) => r.id))];
}
