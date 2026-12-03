/**
 * YPF People (HR) permissions and roles. Role keys match the People app
 * (ypf-people/lib/permissions.ts). Permission keys follow the backend's
 * module.resource.action rule, so a few differ from the app's display keys
 * (app "hr.recruit" = "hr.recruitment.manage", "hr.settings" =
 * "hr.settings.manage", "hr.reports" = "hr.reports.read").
 *
 * HR permissions need an MFA-verified session (core rule for the hr module).
 * Clocking in is not a permission: every member of staff may clock in.
 */
import { definePermission, defineRole, defineSodConflict } from "@/modules/core/public";

export const HrPermissions = {
  RECORDS_MANAGE: "hr.records.manage",
  RECORDS_READ: "hr.records.read",
  COMPENSATION_READ: "hr.compensation.read",
  RECRUITMENT_MANAGE: "hr.recruitment.manage",
  OFFER_APPROVE: "hr.offer.approve",
  REQUISITION_APPROVE: "hr.requisition.approve",
  PAYROLL_PREPARE: "hr.payroll.prepare",
  PAYROLL_APPROVE_HR: "hr.payroll.approve_hr",
  PAYROLL_APPROVE: "hr.payroll.approve",
  SETTINGS_MANAGE: "hr.settings.manage",
  REPORTS_READ: "hr.reports.read",
  AUDIT_READ: "hr.audit.read",
  ATTENDANCE_READ: "hr.attendance.read",
  ATTENDANCE_MANAGE: "hr.attendance.manage",
} as const;

export const HrRoles = {
  MANAGER: "hr.manager",
  OFFICER: "hr.officer",
  RECRUITER: "hr.recruiter",
  PAYROLL_OFFICER: "hr.payroll_officer",
  PAYROLL_APPROVER: "hr.payroll_approver",
  EXECUTIVE: "hr.executive",
  AUDITOR: "hr.auditor",
} as const;

let registered = false;

export function registerHrPolicies(): void {
  if (registered) return;
  registered = true;
  const P = HrPermissions;
  const describe: Record<string, string> = {
    [P.RECORDS_MANAGE]: "Create and update employee records",
    [P.RECORDS_READ]: "Read employee records",
    [P.COMPENSATION_READ]: "See pay and compensation",
    [P.RECRUITMENT_MANAGE]: "Run recruitment: jobs, candidates, interviews",
    [P.OFFER_APPROVE]: "Approve job offers",
    [P.REQUISITION_APPROVE]: "Approve hiring requests",
    [P.PAYROLL_PREPARE]: "Prepare payroll runs",
    [P.PAYROLL_APPROVE_HR]: "HR approval of payroll runs",
    [P.PAYROLL_APPROVE]: "Final approval of payroll runs",
    [P.SETTINGS_MANAGE]: "Change People settings",
    [P.REPORTS_READ]: "Read HR reports",
    [P.AUDIT_READ]: "Read the People audit trail",
    [P.ATTENDANCE_READ]: "See everyone's clock-ins and timesheets",
    [P.ATTENDANCE_MANAGE]: "Set work sites and clock-in rules",
  };
  const stepUp = new Set<string>([P.PAYROLL_APPROVE_HR, P.PAYROLL_APPROVE, P.OFFER_APPROVE]);
  for (const key of Object.values(P)) {
    definePermission({ key, module: "hr", description: describe[key], stepUp: stepUp.has(key) || undefined });
  }

  const scopes = ["global", "entity"] as const;
  const role = (key: string, label: string, permissions: string[], sensitive = false) =>
    defineRole({ key, module: "hr", label, permissions, scopeTypes: [...scopes], sensitive });

  role(HrRoles.MANAGER, "HR Manager", [P.RECORDS_MANAGE, P.RECORDS_READ, P.COMPENSATION_READ, P.RECRUITMENT_MANAGE, P.OFFER_APPROVE, P.REQUISITION_APPROVE, P.PAYROLL_APPROVE_HR, P.SETTINGS_MANAGE, P.REPORTS_READ, P.AUDIT_READ, P.ATTENDANCE_READ, P.ATTENDANCE_MANAGE], true);
  role(HrRoles.OFFICER, "HR Officer", [P.RECORDS_MANAGE, P.RECORDS_READ, P.RECRUITMENT_MANAGE, P.REPORTS_READ, P.ATTENDANCE_READ]);
  role(HrRoles.RECRUITER, "Recruiter", [P.RECRUITMENT_MANAGE]);
  role(HrRoles.PAYROLL_OFFICER, "Payroll Officer", [P.RECORDS_READ, P.COMPENSATION_READ, P.PAYROLL_PREPARE, P.REPORTS_READ, P.ATTENDANCE_READ], true);
  role(HrRoles.PAYROLL_APPROVER, "Payroll Approver", [P.RECORDS_READ, P.COMPENSATION_READ, P.PAYROLL_APPROVE, P.REQUISITION_APPROVE, P.REPORTS_READ], true);
  role(HrRoles.EXECUTIVE, "Executive Director", [P.RECORDS_READ, P.COMPENSATION_READ, P.OFFER_APPROVE, P.REQUISITION_APPROVE, P.REPORTS_READ]);
  role(HrRoles.AUDITOR, "Auditor", [P.RECORDS_READ, P.COMPENSATION_READ, P.REPORTS_READ, P.AUDIT_READ, P.ATTENDANCE_READ]);

  defineSodConflict(HrRoles.PAYROLL_OFFICER, HrRoles.PAYROLL_APPROVER, "Whoever prepares payroll can't also give it final approval");
}
