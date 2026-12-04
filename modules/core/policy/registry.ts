/**
 * Code-defined catalogue of permissions, roles and separation-of-duties (SoD)
 * conflicts. Each module registers its own at import time (see
 * `modules/core/policy/corePolicies.ts`; finance and HR will add
 * `modules/<m>/policies.ts`).
 *
 * Roles live in code, not the DB. That keeps permission changes reviewable in
 * PRs. Only *assignments* of roles to people are data.
 */
import type { PolicyRule } from "./rules";

export const SCOPE_TYPES = [
  "global",
  "entity",
  "chapter",
  "committee",
  "project",
  "department",
  "cost_centre",
  "fund",
  "grant",
] as const;
export type ScopeType = (typeof SCOPE_TYPES)[number];

export interface PermissionDef {
  key: string;
  module: string;
  description: string;
  /** Extra ABAC checks that must all pass, e.g. notCreator(), withinApprovalLimit(). */
  rules?: PolicyRule[];
  /**
   * Minimum authentication assurance. Defaults to 2 (MFA-verified session)
   * for permissions of the core, finance and hr modules, otherwise 1.
   */
  minAal?: 1 | 2;
  /**
   * Requires a fresh MFA re-check: `true` = within 5 minutes, or a number of
   * seconds. Implies AAL2.
   */
  stepUp?: boolean | number;
}

/** Modules whose permissions need an MFA-verified session by default. */
export const AAL2_MODULES = new Set(["core", "finance", "hr", "studio", "pulse"]);

export function requiredAal(def: PermissionDef): 1 | 2 {
  if (def.stepUp) return 2;
  return def.minAal ?? (AAL2_MODULES.has(def.module) ? 2 : 1);
}

export function stepUpSeconds(def: PermissionDef): number | null {
  if (!def.stepUp) return null;
  return def.stepUp === true ? 300 : def.stepUp;
}

export interface RoleDef {
  key: string;
  module: string;
  label: string;
  permissions: string[];
  /** Scope types this role may be granted at. */
  scopeTypes: ScopeType[];
  /** Granting needs a reason, and the grant is flagged for access review. */
  sensitive?: boolean;
  /**
   * Other modules may add their own permissions to this role with
   * `extendRole` (e.g. every app adds its read-only rights to the board role),
   * so one grant covers the whole suite.
   */
  extensible?: boolean;
}

export interface SodConflict {
  roles: [string, string];
  reason: string;
}

const PERMISSION_KEY = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){2,}$/;
const ROLE_KEY = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

const permissions = new Map<string, PermissionDef>();
const roles = new Map<string, RoleDef>();
const conflicts: SodConflict[] = [];

export function definePermission(def: PermissionDef): PermissionDef {
  if (!PERMISSION_KEY.test(def.key)) {
    throw new Error(`Permission "${def.key}" must look like "module.resource.action"`);
  }
  if (!def.key.startsWith(`${def.module}.`)) {
    throw new Error(`Permission "${def.key}" must be prefixed by its module "${def.module}"`);
  }
  if (permissions.has(def.key)) throw new Error(`Permission "${def.key}" already defined`);
  permissions.set(def.key, def);
  return def;
}

export function defineRole(def: RoleDef): RoleDef {
  if (!ROLE_KEY.test(def.key)) throw new Error(`Role "${def.key}" must look like "module.role"`);
  if (roles.has(def.key)) throw new Error(`Role "${def.key}" already defined`);
  for (const p of def.permissions) {
    if (!permissions.has(p)) throw new Error(`Role "${def.key}" references unknown permission "${p}"`);
  }
  if (def.scopeTypes.length === 0) throw new Error(`Role "${def.key}" needs at least one scope type`);
  roles.set(def.key, def);
  return def;
}

/**
 * Adds a module's permissions to an extensible role defined elsewhere. Only
 * the module's own permissions may be added, so a module can never widen a
 * role into another module's data.
 */
export function extendRole(roleKey: string, module: string, extra: string[]): RoleDef {
  const role = roles.get(roleKey);
  if (!role) throw new Error(`Can't extend unknown role "${roleKey}"`);
  if (!role.extensible) throw new Error(`Role "${roleKey}" is not extensible`);
  for (const p of extra) {
    const def = permissions.get(p);
    if (!def) throw new Error(`Role "${roleKey}" extension references unknown permission "${p}"`);
    if (def.module !== module) {
      throw new Error(`Module "${module}" can only add its own permissions to "${roleKey}", not "${p}"`);
    }
  }
  const next: RoleDef = { ...role, permissions: [...new Set([...role.permissions, ...extra])] };
  roles.set(roleKey, next);
  return next;
}

export function defineSodConflict(roleA: string, roleB: string, reason: string): void {
  for (const r of [roleA, roleB]) {
    if (!roles.has(r)) throw new Error(`SoD conflict references unknown role "${r}"`);
  }
  conflicts.push({ roles: [roleA, roleB], reason });
}

export function getPermission(key: string): PermissionDef | undefined {
  return permissions.get(key);
}
export function getRole(key: string): RoleDef | undefined {
  return roles.get(key);
}
export function listRoles(): RoleDef[] {
  return [...roles.values()];
}
export function listPermissions(): PermissionDef[] {
  return [...permissions.values()];
}

/** SoD conflicts between `role` and any role in `heldRoles`. */
export function conflictsWith(role: string, heldRoles: Iterable<string>): SodConflict[] {
  const held = new Set(heldRoles);
  return conflicts.filter(
    (c) =>
      (c.roles[0] === role && held.has(c.roles[1])) ||
      (c.roles[1] === role && held.has(c.roles[0])),
  );
}

/** Test helper. */
export function resetRegistry(): void {
  permissions.clear();
  roles.clear();
  conflicts.length = 0;
}
