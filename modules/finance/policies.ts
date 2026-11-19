/**
 * Finance permissions, roles and workflow types. All finance permissions
 * need an MFA-verified session by default (core rule for the finance
 * module). Sensitive ones also need a fresh step-up.
 */
import { defineRole, definePermission, defineWorkflow, notCreator } from "@/modules/core/public";

export const FinancePermissions = {
  COA_READ: "finance.coa.read",
  COA_MANAGE: "finance.coa.manage",
  FUND_MANAGE: "finance.fund.manage",
  JOURNAL_READ: "finance.journal.read",
  JOURNAL_CREATE: "finance.journal.create",
  JOURNAL_APPROVE: "finance.journal.approve",
  JOURNAL_REVERSE: "finance.journal.reverse",
  PERIOD_MANAGE: "finance.period.manage",
  PERIOD_POST_SOFT_CLOSED: "finance.period.post_soft_closed",
  REPORT_READ: "finance.report.read",
  LEDGER_SYNC: "finance.ledger.sync",
  LEDGER_CONFIGURE: "finance.ledger.configure",
} as const;

export const FinanceRoles = {
  DIRECTOR: "finance.director",
  ACCOUNTANT: "finance.accountant",
  TREASURER: "finance.treasurer",
  AUDITOR: "finance.auditor",
} as const;

export const FinanceWorkflows = {
  MANUAL_JOURNAL: "finance.manual_journal",
} as const;

/**
 * Suggested starting approval policy for manual journals (activate through
 * POST /api/v1/core/workflows/policies + /activate by two different people).
 */
export const DEFAULT_MANUAL_JOURNAL_POLICY = {
  currency: "GHS",
  bands: [
    {
      upTo: null,
      steps: [
        {
          name: "Finance Director",
          permission: FinancePermissions.JOURNAL_APPROVE,
          scope: "resource",
          requireStepUp: true,
          slaHours: 48,
        },
      ],
    },
  ],
};

let registered = false;

export function registerFinancePolicies(): void {
  if (registered) return;
  registered = true;

  const P = FinancePermissions;
  definePermission({ key: P.COA_READ, module: "finance", description: "View the chart of accounts and funds" });
  definePermission({ key: P.COA_MANAGE, module: "finance", description: "Add and change accounts", stepUp: true });
  definePermission({ key: P.FUND_MANAGE, module: "finance", description: "Add and change funds", stepUp: true });
  definePermission({ key: P.JOURNAL_READ, module: "finance", description: "View journal entries" });
  definePermission({ key: P.JOURNAL_CREATE, module: "finance", description: "Draft and submit manual journals" });
  definePermission({
    key: P.JOURNAL_APPROVE,
    module: "finance",
    description: "Approve manual journals (never your own)",
    rules: [notCreator()],
  });
  definePermission({ key: P.JOURNAL_REVERSE, module: "finance", description: "Reverse posted journals", stepUp: true });
  definePermission({ key: P.PERIOD_MANAGE, module: "finance", description: "Close and reopen accounting periods", stepUp: true });
  definePermission({ key: P.PERIOD_POST_SOFT_CLOSED, module: "finance", description: "Post into a soft-closed period" });
  definePermission({ key: P.REPORT_READ, module: "finance", description: "View financial reports" });
  definePermission({ key: P.LEDGER_SYNC, module: "finance", description: "Run the revenue-to-ledger sync and see posting exceptions" });
  definePermission({ key: P.LEDGER_CONFIGURE, module: "finance", description: "Set up the ledger and change ledger settings", stepUp: true });

  const scopes = ["global", "entity"] as const;
  defineRole({
    key: FinanceRoles.DIRECTOR,
    module: "finance",
    label: "Finance Director",
    permissions: Object.values(P),
    scopeTypes: [...scopes],
    sensitive: true,
  });
  defineRole({
    key: FinanceRoles.ACCOUNTANT,
    module: "finance",
    label: "Accountant / Finance Officer",
    permissions: [P.COA_READ, P.JOURNAL_READ, P.JOURNAL_CREATE, P.REPORT_READ, P.LEDGER_SYNC],
    scopeTypes: [...scopes],
  });
  defineRole({
    key: FinanceRoles.TREASURER,
    module: "finance",
    label: "Treasurer",
    permissions: [P.COA_READ, P.JOURNAL_READ, P.REPORT_READ],
    scopeTypes: [...scopes],
  });
  defineRole({
    key: FinanceRoles.AUDITOR,
    module: "finance",
    label: "External auditor (read-only; grant with an end date)",
    permissions: [P.COA_READ, P.JOURNAL_READ, P.REPORT_READ],
    scopeTypes: [...scopes],
  });

  defineWorkflow({
    docType: FinanceWorkflows.MANUAL_JOURNAL,
    module: "finance",
    label: "Manual journal",
    resourceType: "journal_entry",
  });
}
