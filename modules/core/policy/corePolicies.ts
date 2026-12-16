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
  MFA_RESET: "core.mfa.reset",
  SESSIONS_REVOKE: "core.sessions.revoke",
  APPROVAL_POLICY_READ: "core.approval_policy.read",
  APPROVAL_POLICY_MANAGE: "core.approval_policy.manage",
  WORKFLOW_READ_ALL: "core.workflow.read_all",
  AI_MANAGE: "core.ai.manage",
  OVERSIGHT_REVIEW: "core.oversight.review",
  ROLES_APPROVE: "core.roles.approve",
} as const;

export const CoreRoles = {
  SECURITY_ADMIN: "core.security_admin",
  GOVERNANCE_APPROVER: "core.governance_approver",
  AUDIT_VIEWER: "core.audit_viewer",
  WORKFLOW_ADMIN: "core.workflow_admin",
  AI_ADMIN: "core.ai_admin",
  OVERSIGHT_ADMIN: "core.oversight_admin",
  BOARD_MEMBER: "core.board_member",
} as const;

/**
 * Legacy JWT roles that implicitly hold core roles, so existing super admins
 * can bootstrap the new system. Implicit grants are global and can't be revoked
 * through the role API. Remove a person's legacy role to remove them.
 */
export const LEGACY_ROLE_BRIDGE: Record<string, string[]> = {
  // "pulse.lead": the UMS super admin is also the head of Pulse (the technical team), so can do everything there.
  // (Pulse's own two-person rules still apply: a change someone drafts or accepts is approved by someone else.)
  "ADMIN.SUPER_ADMIN": [CoreRoles.SECURITY_ADMIN, CoreRoles.AUDIT_VIEWER, CoreRoles.OVERSIGHT_ADMIN, "pulse.lead"],
};

/**
 * UMS committees whose chair and members implicitly hold a core role. Members
 * of the management board get read-only oversight in every app.
 */
export const COMMITTEE_ROLE_BRIDGE: Record<string, string[]> = {
  management_board: [CoreRoles.BOARD_MEMBER],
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

  definePermission({
    key: CorePermissions.MFA_RESET,
    module: "core",
    description: "Reset another person's two-step sign-in (lost device)",
    stepUp: true,
  });
  definePermission({
    key: CorePermissions.SESSIONS_REVOKE,
    module: "core",
    description: "Sign another person out of every session",
    stepUp: true,
  });

  definePermission({
    key: CorePermissions.APPROVAL_POLICY_READ,
    module: "core",
    description: "View approval policies (Delegation of Authority)",
  });
  definePermission({
    key: CorePermissions.APPROVAL_POLICY_MANAGE,
    module: "core",
    description: "Draft and activate approval policies (activation needs a second person)",
    stepUp: true,
  });
  definePermission({
    key: CorePermissions.WORKFLOW_READ_ALL,
    module: "core",
    description: "View any approval request and its history",
  });

  definePermission({
    key: CorePermissions.AI_MANAGE,
    module: "core",
    description: "Switch AI features on/off and view AI usage and quality reports",
  });

  definePermission({
    key: CorePermissions.OVERSIGHT_REVIEW,
    module: "core",
    description: "Review decisions in any YPF app: read them, mark them reviewed and ask questions. Never acts on money, people or systems",
  });
  definePermission({
    key: CorePermissions.ROLES_APPROVE,
    module: "core",
    description: "Approve or decline role changes that an app's lead asked for (not your own requests)",
    stepUp: true,
  });

  defineRole({
    key: CoreRoles.SECURITY_ADMIN,
    module: "core",
    label: "Security administrator",
    permissions: [
      CorePermissions.ROLES_READ,
      CorePermissions.ROLES_ASSIGN,
      CorePermissions.MFA_RESET,
      CorePermissions.SESSIONS_REVOKE,
    ],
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
  defineRole({
    key: CoreRoles.WORKFLOW_ADMIN,
    module: "core",
    label: "Approval policy administrator",
    permissions: [
      CorePermissions.APPROVAL_POLICY_READ,
      CorePermissions.APPROVAL_POLICY_MANAGE,
      CorePermissions.WORKFLOW_READ_ALL,
    ],
    scopeTypes: ["global"],
    sensitive: true,
  });
  defineRole({
    key: CoreRoles.AI_ADMIN,
    module: "core",
    label: "AI administrator",
    permissions: [CorePermissions.AI_MANAGE],
    scopeTypes: ["global"],
  });
  // Oversight roles. Each app adds its own read-only permissions with
  // extendRole(), so these never need app roles alongside them.
  defineRole({
    key: CoreRoles.OVERSIGHT_ADMIN,
    module: "core",
    label: "UMS super admin (oversight)",
    permissions: [
      CorePermissions.OVERSIGHT_REVIEW,
      CorePermissions.ROLES_READ,
      CorePermissions.ROLES_APPROVE,
      CorePermissions.AUDIT_READ,
    ],
    scopeTypes: ["global"],
    sensitive: true,
    extensible: true,
  });
  defineRole({
    key: CoreRoles.BOARD_MEMBER,
    module: "core",
    label: "Management board",
    permissions: [CorePermissions.OVERSIGHT_REVIEW],
    scopeTypes: ["global"],
    sensitive: true,
    extensible: true,
  });
}
