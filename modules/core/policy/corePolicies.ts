/**
 * Platform-core permissions and roles. Finance/HR register theirs in their
 * own modules the same way.
 */
import { definePermission, defineRole } from "./registry";

let registered = false;

export const CorePermissions = {
  ROLES_READ: "core.roles.read",
  ROLES_ASSIGN: "core.roles.assign",
  SOD_OVERRIDE: "core.sod.override",
  AUDIT_READ: "core.audit.read",
  AUDIT_VERIFY: "core.audit.verify",
} as const;

export const CoreRoles = {
  SECURITY_ADMIN: "core.security_admin",
  GOVERNANCE_APPROVER: "core.governance_approver",
  AUDIT_VIEWER: "core.audit_viewer",
} as const;

/**
 * Legacy JWT roles that implicitly hold core roles, so existing super admins
 * can bootstrap the new system. Implicit grants are global and can't be revoked
 * through the role API. Remove a person's legacy role to remove them.
 */
export const LEGACY_ROLE_BRIDGE: Record<string, string[]> = {
  "ADMIN.SUPER_ADMIN": [CoreRoles.SECURITY_ADMIN, CoreRoles.AUDIT_VIEWER],
};

export function registerCorePolicies(): void {
  if (registered) return;
  registered = true;

  definePermission({
    key: CorePermissions.ROLES_READ,
    module: "core",
    description: "View role assignments",
  });
  definePermission({
    key: CorePermissions.ROLES_ASSIGN,
    module: "core",
    description: "Grant and revoke roles",
    stepUp: true,
  });
  definePermission({
    key: CorePermissions.SOD_OVERRIDE,
    module: "core",
    description: "Approve a role grant that breaks a separation-of-duties rule",
    stepUp: true,
  });
  definePermission({
    key: CorePermissions.AUDIT_READ,
    module: "core",
    description: "Read the platform audit log",
  });
  definePermission({
    key: CorePermissions.AUDIT_VERIFY,
    module: "core",
    description: "Run audit-chain verification",
  });

  defineRole({
    key: CoreRoles.SECURITY_ADMIN,
    module: "core",
    label: "Security administrator",
    permissions: [CorePermissions.ROLES_READ, CorePermissions.ROLES_ASSIGN],
    scopeTypes: ["global"],
    sensitive: true,
  });
  defineRole({
    key: CoreRoles.GOVERNANCE_APPROVER,
    module: "core",
    label: "Governance approver (Board / ED)",
    permissions: [CorePermissions.SOD_OVERRIDE, CorePermissions.ROLES_READ],
    scopeTypes: ["global"],
    sensitive: true,
  });
  defineRole({
    key: CoreRoles.AUDIT_VIEWER,
    module: "core",
    label: "Audit viewer",
    permissions: [CorePermissions.AUDIT_READ, CorePermissions.AUDIT_VERIFY],
    scopeTypes: ["global"],
  });
}
