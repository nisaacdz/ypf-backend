/**
 * YPF Pulse permissions and roles. Keys match the Pulse app
 * (ypf-pulse/lib/permissions.ts) exactly.
 */
import { definePermission, defineRole } from "@/modules/core/public";

export const PulsePermissions = {
  HEALTH_READ: "pulse.health.read",
  HEALTH_MANAGE: "pulse.health.manage",
  STATUS_POST: "pulse.status.post",
  JOBS_RETRY: "pulse.jobs.retry",
  FINDINGS_READ: "pulse.findings.read",
  FINDINGS_ALL: "pulse.findings.read_all",
  FINDINGS_UPDATE: "pulse.findings.update",
  FALSE_POSITIVE: "pulse.findings.false_positive",
  RISK_ACCEPT: "pulse.risk.accept",
  ASSETS: "pulse.assets.manage",
  ALERTS: "pulse.alerts.triage",
  BLOCKS_LIFT: "pulse.blocks.lift",
  ACTIONS_HIGH: "pulse.actions.high",
  POLICY: "pulse.policy.manage",
  ONCALL: "pulse.oncall.manage",
  DEVICES: "pulse.devices.manage",
  ACCESS: "pulse.access.manage",
  SUMMARY_READ: "pulse.summary.read",
  SUMMARY_PUBLISH: "pulse.summary.publish",
  AUDIT: "pulse.audit.read",
} as const;

export const PulseRoles = {
  LEAD: "pulse.lead",
  ANALYST: "pulse.analyst",
  ENGINEER: "pulse.engineer",
  RESPONDER: "pulse.responder",
  BOARD_VIEWER: "pulse.board_viewer",
} as const;

let registered = false;

export function registerPulsePolicies(): void {
  if (registered) return;
  registered = true;
  const P = PulsePermissions;
  const describe: Record<string, string> = {
    [P.HEALTH_READ]: "See service health",
    [P.HEALTH_MANAGE]: "Manage health checks and maintenance windows",
    [P.STATUS_POST]: "Post status updates",
    [P.JOBS_RETRY]: "Retry failed background jobs",
    [P.FINDINGS_READ]: "See security findings for your own services",
    [P.FINDINGS_ALL]: "See all security findings",
    [P.FINDINGS_UPDATE]: "Update security findings",
    [P.FALSE_POSITIVE]: "Mark findings as false positives",
    [P.RISK_ACCEPT]: "Accept a security risk",
    [P.ASSETS]: "Manage the asset register",
    [P.ALERTS]: "Triage alerts",
    [P.BLOCKS_LIFT]: "Lift automatic blocks",
    [P.ACTIONS_HIGH]: "Take high-impact response actions",
    [P.POLICY]: "Change response rules",
    [P.ONCALL]: "Manage the on-call rota",
    [P.DEVICES]: "Manage registered devices",
    [P.ACCESS]: "Manage admin access",
    [P.SUMMARY_READ]: "Read the board security summary",
    [P.SUMMARY_PUBLISH]: "Publish the board security summary",
    [P.AUDIT]: "Read the Pulse audit trail",
  };
  const stepUp = new Set<string>([P.RISK_ACCEPT, P.ACTIONS_HIGH, P.POLICY, P.ACCESS, P.BLOCKS_LIFT]);
  for (const key of Object.values(P)) {
    // Pulse controls production: MFA for everything except the board summary.
    definePermission({ key, module: "pulse", description: describe[key], minAal: key === P.SUMMARY_READ ? 1 : 2, stepUp: stepUp.has(key) || undefined });
  }

  const TECH = [P.HEALTH_READ, P.FINDINGS_READ, P.SUMMARY_READ];
  const scopes = ["global"] as const;
  const role = (key: string, label: string, permissions: string[], sensitive = false) =>
    defineRole({ key, module: "pulse", label, permissions, scopeTypes: [...scopes], sensitive });

  role(PulseRoles.LEAD, "Security & ops lead", [...TECH, P.HEALTH_MANAGE, P.STATUS_POST, P.JOBS_RETRY, P.FINDINGS_ALL, P.FINDINGS_UPDATE, P.FALSE_POSITIVE, P.RISK_ACCEPT, P.ASSETS, P.ALERTS, P.BLOCKS_LIFT, P.ACTIONS_HIGH, P.POLICY, P.ONCALL, P.DEVICES, P.ACCESS, P.SUMMARY_PUBLISH, P.AUDIT], true);
  role(PulseRoles.ANALYST, "Security analyst", [...TECH, P.HEALTH_MANAGE, P.STATUS_POST, P.JOBS_RETRY, P.FINDINGS_ALL, P.FINDINGS_UPDATE, P.FALSE_POSITIVE, P.ASSETS, P.ALERTS, P.BLOCKS_LIFT, P.DEVICES, P.ACCESS, P.AUDIT], true);
  role(PulseRoles.ENGINEER, "Software engineer", [...TECH, P.HEALTH_MANAGE, P.JOBS_RETRY, P.FINDINGS_UPDATE]);
  role(PulseRoles.RESPONDER, "On-call responder", [...TECH, P.STATUS_POST, P.JOBS_RETRY, P.FINDINGS_ALL, P.ALERTS, P.BLOCKS_LIFT, P.ACTIONS_HIGH]);
  role(PulseRoles.BOARD_VIEWER, "Board (summary only)", [P.SUMMARY_READ]);
}
