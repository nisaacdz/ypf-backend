/**
 * YPF People (HR) permissions, roles and workflow types.
 *
 * The People screens (ypf-people) already use these strings; registering them
 * here makes the roles grantable and checkable before the HR endpoints exist,
 * so every HR route can start with `requirePermission(HrPermissions.X)`.
 *
 * Design: ../../../hr-management/03-SRS.md §5 and 06-security-and-privacy.md §5.
 * Every HR permission needs an MFA-verified session (core rule for "hr").
 *
 * Not roles, on purpose:
 *  - Line managers, hiring managers and interviewers get their rights from the
 *    org chart and the interview panel (relationship checks in the HR service).
 *  - The ER / safeguarding case team is named per case. Anyone else needs
 *    break-glass access, approved by the HR Manager and then the Executive
 *    Director (workflow `hr.case_access`).
 *  - Candidates sign in to the careers portal with an email code; they are
 *    not YPF accounts and hold no roles.
 */
import {
  CoreRoles,
  defineRole,
  definePermission,
  defineSodConflict,
  defineWorkflow,
  extendRole,
  notCreator,
  notPriorActor,
  requireApprovalPin,
} from "@/modules/core/public";

let registered = false;

export const HrPermissions = {
  SELF_SERVICE: "hr.self.service",
  CLOCK_SELF: "hr.clock.self",
  RECORDS_READ: "hr.records.read",
  RECORDS_MANAGE: "hr.records.manage",
  JOB_CHANGE_APPROVE: "hr.job_change.approve",
  COMPENSATION_READ: "hr.compensation.read",
  TIMESHEETS_APPROVE: "hr.timesheets.approve",
  ATTENDANCE_READ: "hr.attendance.read",
  ATTENDANCE_MANAGE: "hr.attendance.manage",
  RECRUIT: "hr.recruitment.manage",
  REQUISITION_APPROVE: "hr.requisition.approve",
  OFFER_APPROVE: "hr.offer.approve",
  PAYROLL_PREPARE: "hr.payroll.prepare",
  PAYROLL_APPROVE_HR: "hr.payroll.approve_hr",
  PAYROLL_APPROVE: "hr.payroll.approve",
  CASES_MANAGE: "hr.cases.manage",
  CASES_BREAK_GLASS_APPROVE: "hr.cases.break_glass_approve",
  SETTINGS: "hr.settings.manage",
  REPORTS: "hr.reports.read",
  SUMMARY_READ: "hr.summary.read",
  AUDIT_READ: "hr.audit.read",
  ROLES_REQUEST: "hr.roles.request",
} as const;

export const HrRoles = {
  EMPLOYEE: "hr.employee",
  MANAGER: "hr.manager",
  OFFICER: "hr.officer",
  RECRUITER: "hr.recruiter",
  PAYROLL_OFFICER: "hr.payroll_officer",
  PAYROLL_APPROVER: "hr.payroll_approver",
  EXECUTIVE: "hr.executive",
  AUDITOR: "hr.auditor",
  ACCESS_ADMIN: "hr.access_admin",
} as const;

export const HrWorkflows = {
  /** Break-glass access to a restricted ER / safeguarding case. */
  CASE_ACCESS: "hr.case_access",
} as const;

const step = (name: string, permission: string, extra: Record<string, unknown> = {}) => ({ name, permission, ...extra });

/**
 * Suggested policy for break-glass case access: the HR Manager, then the
 * Executive Director, each with a fresh approval PIN. Activate it through
 * POST /api/v1/core/workflows/policies + /activate (two different people).
 * The grant that follows must be time-boxed and is reported to the Board chair.
 */
export const DEFAULT_CASE_ACCESS_POLICY = {
  currency: "GHS",
  bands: [
    {
      upTo: null,
      steps: [
        step("HR Manager", HrPermissions.CASES_BREAK_GLASS_APPROVE, { scope: "global", requireStepUp: true, slaHours: 24 }),
        step("Executive Director", HrPermissions.CASES_BREAK_GLASS_APPROVE, { scope: "global", requireStepUp: true, slaHours: 24 }),
      ],
    },
  ],
};

/** Read-only HR data (no pay, no cases). */
const READ = [HrPermissions.RECORDS_READ, HrPermissions.REPORTS];
/** Everything an HR auditor reads: the UMS super admin's view of People. */
export const OVERSIGHT_READ = [
  ...READ,
  HrPermissions.COMPENSATION_READ,
  HrPermissions.ATTENDANCE_READ,
  HrPermissions.SUMMARY_READ,
  HrPermissions.AUDIT_READ,
];

export function registerHrPolicies(): void {
  if (registered) return;
  registered = true;
  // People approvals are confirmed with the person's approval PIN, as in Finance.
  requireApprovalPin("hr");

  const P = HrPermissions;
  definePermission({ key: P.SELF_SERVICE, module: "hr", description: "Use self-service: your own profile, payslips, leave and documents" });
  definePermission({ key: P.CLOCK_SELF, module: "hr", description: "Clock in and out from any YPF app, and see your own days" });
  definePermission({ key: P.RECORDS_READ, module: "hr", description: "View employee records (not pay or cases)" });
  definePermission({ key: P.RECORDS_MANAGE, module: "hr", description: "Create and change employee records, contracts and job changes" });
  definePermission({
    key: P.JOB_CHANGE_APPROVE,
    module: "hr",
    description: "Approve promotions, pay changes, transfers and renewals (never one you proposed)",
    rules: [notCreator()],
    stepUp: true,
  });
  definePermission({
    key: P.COMPENSATION_READ,
    module: "hr",
    description: "See salaries and pay details. Revealing a person's pay or bank details also needs the approval PIN at the endpoint",
  });
  definePermission({
    key: P.TIMESHEETS_APPROVE,
    module: "hr",
    description: "Approve timesheets built from clock-ins, set programme splits and correct days (never your own)",
    rules: [notCreator()],
  });
  definePermission({ key: P.ATTENDANCE_READ, module: "hr", description: "See everyone's clock-ins, forgotten clock-outs and work sites" });
  definePermission({ key: P.ATTENDANCE_MANAGE, module: "hr", description: "Set work sites and clock-in rules", stepUp: true });
  definePermission({ key: P.RECRUIT, module: "hr", description: "Run recruitment: jobs, pipelines, interviews and draft offers" });
  definePermission({ key: P.REQUISITION_APPROVE, module: "hr", description: "Approve requests to hire (never your own)", rules: [notCreator()] });
  definePermission({ key: P.OFFER_APPROVE, module: "hr", description: "Approve job offers (never your own)", rules: [notCreator()], stepUp: true });
  definePermission({ key: P.PAYROLL_PREPARE, module: "hr", description: "Calculate and submit the monthly pay run" });
  definePermission({
    key: P.PAYROLL_APPROVE_HR,
    module: "hr",
    description: "HR sign-off on a pay run (not the preparer)",
    rules: [notCreator(), notPriorActor()],
    stepUp: true,
  });
  definePermission({
    key: P.PAYROLL_APPROVE,
    module: "hr",
    description: "Final payroll approval before Finance pays (not the preparer or HR approver)",
    rules: [notCreator(), notPriorActor()],
    stepUp: true,
  });
  definePermission({
    key: P.CASES_MANAGE,
    module: "hr",
    description: "Work on disciplinary, grievance and safeguarding cases: the HR Manager on every case, others only where they're on the case team or have approved break-glass access",
    stepUp: true,
  });
  definePermission({
    key: P.CASES_BREAK_GLASS_APPROVE,
    module: "hr",
    description: "Approve time-boxed break-glass access to a restricted case (HR Manager, then Executive Director)",
    rules: [notCreator()],
    stepUp: true,
  });
  definePermission({ key: P.SETTINGS, module: "hr", description: "Change HR settings, leave and pay rules, and clock-in policy", stepUp: true });
  definePermission({ key: P.REPORTS, module: "hr", description: "View HR reports" });
  definePermission({
    key: P.SUMMARY_READ,
    module: "hr",
    description: "View the board summary: headcount, turnover, payroll totals and case counts. No individual records",
  });
  definePermission({ key: P.AUDIT_READ, module: "hr", description: "Read the HR audit trail" });
  definePermission({
    key: P.ROLES_REQUEST,
    module: "hr",
    description: "Ask for someone to be given or lose a People role; the UMS super admin approves",
  });

  const scopes = ["global", "entity", "department"] as const;

  defineRole({
    key: HrRoles.EMPLOYEE,
    module: "hr",
    label: "Employee (self-service and clock in; given on hire, removed on exit)",
    permissions: [P.SELF_SERVICE, P.CLOCK_SELF],
    scopeTypes: ["global", "entity"],
  });
  defineRole({
    key: HrRoles.MANAGER,
    module: "hr",
    label: "HR Manager",
    permissions: [
      P.RECORDS_READ, P.RECORDS_MANAGE, P.JOB_CHANGE_APPROVE, P.COMPENSATION_READ, P.TIMESHEETS_APPROVE, P.ATTENDANCE_READ, P.ATTENDANCE_MANAGE, P.RECRUIT,
      P.REQUISITION_APPROVE, P.OFFER_APPROVE, P.PAYROLL_APPROVE_HR, P.CASES_MANAGE,
      P.CASES_BREAK_GLASS_APPROVE, P.SETTINGS, P.REPORTS, P.SUMMARY_READ, P.AUDIT_READ, P.ROLES_REQUEST,
    ],
    scopeTypes: [...scopes],
    sensitive: true,
  });
  defineRole({
    key: HrRoles.OFFICER,
    module: "hr",
    label: "HR Officer",
    // Case work only on cases where they're on the case team (checked by the HR service).
    permissions: [P.RECORDS_READ, P.RECORDS_MANAGE, P.TIMESHEETS_APPROVE, P.ATTENDANCE_READ, P.RECRUIT, P.CASES_MANAGE, P.REPORTS, P.SUMMARY_READ],
    scopeTypes: [...scopes],
  });
  defineRole({
    key: HrRoles.RECRUITER,
    module: "hr",
    label: "Recruiter",
    permissions: [P.RECRUIT],
    scopeTypes: [...scopes],
  });
  defineRole({
    key: HrRoles.PAYROLL_OFFICER,
    module: "hr",
    label: "Payroll Officer (prepares pay runs)",
    permissions: [P.RECORDS_READ, P.COMPENSATION_READ, P.PAYROLL_PREPARE, P.ATTENDANCE_READ, P.REPORTS],
    scopeTypes: ["global", "entity"],
    sensitive: true,
  });
  defineRole({
    key: HrRoles.PAYROLL_APPROVER,
    module: "hr",
    label: "Payroll Approver (final sign-off)",
    permissions: [P.RECORDS_READ, P.COMPENSATION_READ, P.PAYROLL_APPROVE, P.REQUISITION_APPROVE, P.REPORTS, P.SUMMARY_READ],
    scopeTypes: ["global", "entity"],
    sensitive: true,
  });
  defineRole({
    key: HrRoles.EXECUTIVE,
    module: "hr",
    label: "Executive Director",
    permissions: [
      P.RECORDS_READ, P.COMPENSATION_READ, P.OFFER_APPROVE, P.REQUISITION_APPROVE,
      P.CASES_MANAGE, P.CASES_BREAK_GLASS_APPROVE, P.REPORTS, P.SUMMARY_READ,
    ],
    scopeTypes: ["global", "entity"],
    sensitive: true,
  });
  defineRole({
    key: HrRoles.AUDITOR,
    module: "hr",
    label: "Auditor (read-only; grant with an end date)",
    permissions: [...OVERSIGHT_READ],
    scopeTypes: ["global", "entity"],
  });
  defineRole({
    key: HrRoles.ACCESS_ADMIN,
    module: "hr",
    // SRS "SYS": manages who has which People role, sees no HR data.
    label: "People access admin (asks for role changes; no access to HR data)",
    permissions: [P.ROLES_REQUEST],
    scopeTypes: ["global"],
    sensitive: true,
  });

  // The board sees aggregates only. The UMS super admin views everything an
  // HR auditor does (records, payroll, attendance, reports, audit) and can
  // never change anything: running and approving payroll stays with the
  // payroll team and approvers. Case files stay behind break-glass.
  extendRole(CoreRoles.BOARD_MEMBER, "hr", [P.SUMMARY_READ]);
  extendRole(CoreRoles.OVERSIGHT_ADMIN, "hr", [...OVERSIGHT_READ]);

  defineWorkflow({ docType: HrWorkflows.CASE_ACCESS, module: "hr", label: "Break-glass case access", resourceType: "hr_case" });

  // Payroll needs different people at each step (SRS: preparer ≠ HR approver ≠ Finance approver ≠ releaser).
  defineSodConflict(HrRoles.PAYROLL_OFFICER, HrRoles.PAYROLL_APPROVER, "preparing payroll vs approving it");
  defineSodConflict(HrRoles.PAYROLL_OFFICER, HrRoles.MANAGER, "preparing payroll vs giving the HR sign-off");
  // Whoever manages access doesn't also use it.
  for (const role of [HrRoles.MANAGER, HrRoles.OFFICER, HrRoles.PAYROLL_OFFICER, HrRoles.PAYROLL_APPROVER]) {
    defineSodConflict(HrRoles.ACCESS_ADMIN, role, "asking for People access vs working with HR data");
  }
}
