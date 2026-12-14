/**
 * YPF Pulse (technical team) permissions and roles.
 *
 * The Pulse screens (ypf-pulse) already use these strings; registering them
 * here makes the roles grantable and checkable before the Pulse endpoints
 * exist. Design: ../../../pulse-management/03-SRS.md §1.
 *
 * Every Pulse permission needs an MFA-verified session (core rule for
 * "pulse"). Policy changes, high-impact actions and risk acceptance also need
 * a fresh approval PIN.
 *
 * "Own" limits for engineers (own repos, own services, own modules) are
 * attribute checks in the Pulse services, using the asset owner from the
 * asset register and CODEOWNERS.
 */
import { CoreRoles, defineRole, definePermission, extendRole, notCreator, requireApprovalPin } from "@/modules/core/public";

let registered = false;

export const PulsePermissions = {
  HEALTH_READ: "pulse.health.read",
  HEALTH_MANAGE: "pulse.health.manage",
  STATUS_POST: "pulse.status.post",
  JOBS_RETRY: "pulse.jobs.retry",
  FINDINGS_READ: "pulse.findings.read",
  FINDINGS_READ_ALL: "pulse.findings.read_all",
  FINDINGS_UPDATE: "pulse.findings.update",
  FINDINGS_FALSE_POSITIVE: "pulse.findings.false_positive",
  RISK_ACCEPT: "pulse.risk.accept",
  SCANS_RUN: "pulse.scans.run",
  ASSETS_MANAGE: "pulse.assets.manage",
  ALERTS_READ: "pulse.alerts.read",
  ALERTS_TRIAGE: "pulse.alerts.triage",
  BLOCKS_LIFT: "pulse.blocks.lift",
  ACTIONS_HIGH: "pulse.actions.high",
  RULES_DRAFT: "pulse.rules.draft",
  RULES_MANAGE: "pulse.rules.manage",
  POLICY_MANAGE: "pulse.policy.manage",
  INCIDENTS_MANAGE: "pulse.incidents.manage",
  ONCALL_MANAGE: "pulse.oncall.manage",
  DEVICES_MANAGE: "pulse.devices.manage",
  ACCESS_MANAGE: "pulse.access.manage",
  SUMMARY_READ: "pulse.summary.read",
  SUMMARY_PUBLISH: "pulse.summary.publish",
  AUDIT_READ: "pulse.audit.read",
  ROLES_REQUEST: "pulse.roles.request",
} as const;

export const PulseRoles = {
  LEAD: "pulse.lead",
  ANALYST: "pulse.analyst",
  ENGINEER: "pulse.engineer",
  RESPONDER: "pulse.responder",
  BOARD_VIEWER: "pulse.board_viewer",
} as const;

export function registerPulsePolicies(): void {
  if (registered) return;
  registered = true;
  // Policy changes, high-impact actions and risk acceptance are confirmed with the person's approval PIN, as in Finance and People.
  requireApprovalPin("pulse");

  const P = PulsePermissions;
  definePermission({ key: P.HEALTH_READ, module: "pulse", description: "See the status board, credits, jobs and deploys" });
  definePermission({ key: P.HEALTH_MANAGE, module: "pulse", description: "Set up checks, thresholds, providers, maintenance windows and runbooks (engineers: own services)" });
  definePermission({ key: P.STATUS_POST, module: "pulse", description: "Post updates to the public status page" });
  definePermission({ key: P.JOBS_RETRY, module: "pulse", description: "Retry failed background jobs that are safe to retry (engineers: own modules)" });
  definePermission({ key: P.FINDINGS_READ, module: "pulse", description: "See security findings on your own repos and assets" });
  definePermission({ key: P.FINDINGS_READ_ALL, module: "pulse", description: "See every security finding" });
  definePermission({ key: P.FINDINGS_UPDATE, module: "pulse", description: "Change a finding's status and notes and link the fix (engineers: own)" });
  definePermission({
    key: P.FINDINGS_FALSE_POSITIVE,
    module: "pulse",
    description: "Mark a finding as a false positive (not one you own)",
    rules: [notCreator()],
  });
  definePermission({
    key: P.RISK_ACCEPT,
    module: "pulse",
    description: "Accept a risk for a set time (not one you own)",
    rules: [notCreator()],
    stepUp: true,
  });
  definePermission({ key: P.SCANS_RUN, module: "pulse", description: "Start a scan now on a verified target (engineers: own repos)" });
  definePermission({ key: P.ASSETS_MANAGE, module: "pulse", description: "Manage the asset register and verify domain ownership" });
  definePermission({ key: P.ALERTS_READ, module: "pulse", description: "See security alerts" });
  definePermission({ key: P.ALERTS_TRIAGE, module: "pulse", description: "Acknowledge, escalate and close security alerts" });
  definePermission({ key: P.BLOCKS_LIFT, module: "pulse", description: "Lift an automatic block early" });
  definePermission({
    key: P.ACTIONS_HIGH,
    module: "pulse",
    description: "High-impact actions: sign someone out everywhere, disable an account, freeze payouts, take a service offline",
    stepUp: true,
  });
  definePermission({
    key: P.RULES_DRAFT,
    module: "pulse",
    description: "Propose a detection-rule change for someone else to switch on",
  });
  definePermission({
    key: P.RULES_MANAGE,
    module: "pulse",
    description: "Turn detection rules on or off and change their mode (a rule change you drafted needs someone else to switch it on)",
    rules: [notCreator()],
    stepUp: true,
  });
  definePermission({
    key: P.POLICY_MANAGE,
    module: "pulse",
    description: "Change SLAs, auto-block limits, the kill switch and allowlists",
    stepUp: true,
  });
  definePermission({ key: P.INCIDENTS_MANAGE, module: "pulse", description: "Open, run and close incidents and their tasks" });
  definePermission({ key: P.ONCALL_MANAGE, module: "pulse", description: "Change the on-call rota and alert routing" });
  definePermission({ key: P.DEVICES_MANAGE, module: "pulse", description: "Review staff devices and mark them trusted or lost" });
  definePermission({ key: P.ACCESS_MANAGE, module: "pulse", description: "Review staff accounts, two-step sign-in and leaver checklists" });
  definePermission({ key: P.SUMMARY_READ, module: "pulse", description: "Read the monthly reliability and security summary" });
  definePermission({ key: P.SUMMARY_PUBLISH, module: "pulse", description: "Publish the monthly summary to the board" });
  definePermission({ key: P.AUDIT_READ, module: "pulse", description: "Read the Pulse audit trail" });
  definePermission({
    key: P.ROLES_REQUEST,
    module: "pulse",
    description: "Ask for someone to be given or lose a Pulse role; the UMS super admin approves",
  });

  const TECH = [P.HEALTH_READ, P.FINDINGS_READ, P.SUMMARY_READ];

  defineRole({
    key: PulseRoles.LEAD,
    module: "pulse",
    label: "Security & ops lead",
    permissions: Object.values(P),
    scopeTypes: ["global"],
    sensitive: true,
  });
  defineRole({
    key: PulseRoles.ANALYST,
    module: "pulse",
    label: "Security analyst",
    permissions: [
      ...TECH, P.HEALTH_MANAGE, P.STATUS_POST, P.JOBS_RETRY, P.FINDINGS_READ_ALL, P.FINDINGS_UPDATE,
      P.FINDINGS_FALSE_POSITIVE, P.SCANS_RUN, P.ASSETS_MANAGE, P.ALERTS_READ, P.ALERTS_TRIAGE, P.BLOCKS_LIFT,
      P.RULES_DRAFT, P.INCIDENTS_MANAGE, P.DEVICES_MANAGE, P.ACCESS_MANAGE, P.AUDIT_READ,
    ],
    scopeTypes: ["global"],
    sensitive: true,
  });
  defineRole({
    key: PulseRoles.ENGINEER,
    module: "pulse",
    label: "Software engineer",
    permissions: [...TECH, P.HEALTH_MANAGE, P.JOBS_RETRY, P.FINDINGS_UPDATE, P.SCANS_RUN],
    scopeTypes: ["global"],
  });
  defineRole({
    key: PulseRoles.RESPONDER,
    module: "pulse",
    label: "On-call responder",
    permissions: [
      ...TECH, P.STATUS_POST, P.JOBS_RETRY, P.FINDINGS_READ_ALL, P.ALERTS_READ, P.ALERTS_TRIAGE,
      P.BLOCKS_LIFT, P.ACTIONS_HIGH, P.INCIDENTS_MANAGE,
    ],
    scopeTypes: ["global"],
    sensitive: true,
  });
  defineRole({
    key: PulseRoles.BOARD_VIEWER,
    module: "pulse",
    label: "Board (summary only)",
    permissions: [P.SUMMARY_READ],
    scopeTypes: ["global"],
  });

  // The board reads the monthly summary. The UMS super admin reads everything
  // in Pulse (status, findings, alerts, audit) and can never change anything.
  extendRole(CoreRoles.BOARD_MEMBER, "pulse", [P.SUMMARY_READ]);
  extendRole(CoreRoles.OVERSIGHT_ADMIN, "pulse", [P.HEALTH_READ, P.FINDINGS_READ, P.FINDINGS_READ_ALL, P.ALERTS_READ, P.SUMMARY_READ, P.AUDIT_READ]);
}
