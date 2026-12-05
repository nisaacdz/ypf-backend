/**
 * Finance permissions, roles and workflow types. All finance permissions
 * need an MFA-verified session by default (core rule for the finance
 * module). Sensitive ones also need a fresh step-up.
 */
import { CoreRoles, defineRole, definePermission, defineSodConflict, defineWorkflow, extendRole, notCreator, requireApprovalPin, withinApprovalLimit } from "@/modules/core/public";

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
  BUDGET_READ: "finance.budget.read",
  BUDGET_MANAGE: "finance.budget.manage",
  BUDGET_APPROVE: "finance.budget.approve",
  /** Approve moving money between lines of the live budget (Finance Director). */
  BUDGET_MOVE_APPROVE: "finance.budget.move.approve",
  /** Change the organisation's Finance settings and policies (Finance Director). */
  SETTINGS_MANAGE: "finance.settings.manage",
  /** Read Finance's audit trail. */
  AUDIT_READ: "finance.audit.read",
  OVERSIGHT_REVIEW: "finance.oversight.review",
  SPEND_READ: "finance.spend.read",
  SPEND_APPROVE: "finance.spend.approve",
  SPEND_APPROVE_FD: "finance.spend.approve_fd",
  SPEND_APPROVE_EXECUTIVE: "finance.spend.approve_executive",
  SPEND_APPROVE_BOARD: "finance.spend.approve_board",
  CLAIM_READ: "finance.claim.read",
  CLAIM_PAY: "finance.claim.pay",
  ADVANCE_READ: "finance.advance.read",
  ADVANCE_CASH: "finance.advance.cash",
  PETTY_CASH_MANAGE: "finance.petty_cash.manage",
  PETTY_CASH_TOPUP: "finance.petty_cash.topup",
  VENDOR_READ: "finance.vendor.read",
  VENDOR_MANAGE: "finance.vendor.manage",
  VENDOR_VERIFY: "finance.vendor.verify",
  VENDOR_BANK_APPROVE: "finance.vendor.bank_approve",
  VENDOR_BANK_REVEAL: "finance.vendor.bank_reveal",
  BILL_READ: "finance.bill.read",
  BILL_MANAGE: "finance.bill.manage",
  TAX_MANAGE: "finance.tax.manage",
  PAYMENT_READ: "finance.payment.read",
  PAYMENT_PREPARE: "finance.payment.prepare",
  PAYMENT_RELEASE: "finance.payment.release",
  PAYOUTS_FREEZE: "finance.payouts.freeze",
  INCOME_RECORD: "finance.income.record",
  CASH_TRANSFER: "finance.cash.transfer",
  BANK_RECORD: "finance.bank.record",
  BANK_REVIEW: "finance.bank.review",
  GRANT_READ: "finance.grant.read",
  GRANT_MANAGE: "finance.grant.manage",
  ROLES_REQUEST: "finance.roles.request",
} as const;

export const FinanceRoles = {
  DIRECTOR: "finance.director",
  ACCOUNTANT: "finance.accountant",
  TREASURER: "finance.treasurer",
  AUDITOR: "finance.auditor",
  BUDGET_HOLDER: "finance.budget_holder",
  EXECUTIVE_APPROVER: "finance.executive_approver",
  BOARD_APPROVER: "finance.board_approver",
  GRANTS_MANAGER: "finance.grants_manager",
  ACCESS_ADMIN: "finance.access_admin",
} as const;

/** Read-only view of everything in Finance, used by auditors and the oversight roles. */
const READ_ALL = [
  FinancePermissions.COA_READ,
  FinancePermissions.JOURNAL_READ,
  FinancePermissions.REPORT_READ,
  FinancePermissions.BUDGET_READ,
  FinancePermissions.SPEND_READ,
  FinancePermissions.CLAIM_READ,
  FinancePermissions.ADVANCE_READ,
  FinancePermissions.VENDOR_READ,
  FinancePermissions.BILL_READ,
  FinancePermissions.PAYMENT_READ,
  FinancePermissions.GRANT_READ,
  FinancePermissions.AUDIT_READ,
];

export const FinanceWorkflows = {
  MANUAL_JOURNAL: "finance.manual_journal",
  SPEND_REQUEST: "finance.spend_request",
  BUDGET: "finance.budget",
  EXPENSE_CLAIM: "finance.expense_claim",
  CASH_ADVANCE: "finance.cash_advance",
  BILL: "finance.bill",
  PAYMENT_VOUCHER: "finance.payment_voucher",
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

const step = (name: string, permission: string, extra: Record<string, unknown> = {}) => ({ name, permission, ...extra });

/**
 * Suggested spend-request policy from the confirmed v1 Delegation of
 * Authority: ≤ GHS 2,000 budget holder · ≤ 20,000 + Finance Director ·
 * ≤ 100,000 + Executive Director · above that + Board Treasurer.
 * Over-budget requests (soft-control budgets) always add the Finance Director.
 */
export const DEFAULT_SPEND_REQUEST_POLICY = {
  currency: "GHS",
  bands: [
    {
      upTo: "2000",
      steps: [
        step("Budget holder", "finance.spend.approve", { slaHours: 48 }),
        step("Finance Director (over budget)", "finance.spend.approve_fd", { scope: "global", slaHours: 48, when: [{ fact: "overBudget", equals: true }] }),
      ],
    },
    {
      upTo: "20000",
      steps: [step("Budget holder", "finance.spend.approve", { slaHours: 48 }), step("Finance Director", "finance.spend.approve_fd", { scope: "global", slaHours: 48 })],
    },
    {
      upTo: "100000",
      steps: [
        step("Budget holder", "finance.spend.approve", { slaHours: 48 }),
        step("Finance Director", "finance.spend.approve_fd", { scope: "global", slaHours: 48 }),
        step("Executive Director", "finance.spend.approve_executive", { scope: "global", requireStepUp: true, slaHours: 72 }),
      ],
    },
    {
      upTo: null,
      steps: [
        step("Budget holder", "finance.spend.approve", { slaHours: 48 }),
        step("Finance Director", "finance.spend.approve_fd", { scope: "global", slaHours: 48 }),
        step("Executive Director", "finance.spend.approve_executive", { scope: "global", requireStepUp: true, slaHours: 72 }),
        step("Board Treasurer", "finance.spend.approve_board", { scope: "global", requireStepUp: true, slaHours: 120 }),
      ],
    },
  ],
};

/**
 * Suggested expense-claim policy: the budget holder approves; the Finance
 * Director also reviews claims over GHS 2,000 and any claim with policy
 * flags or over budget (`needsFinanceReview`).
 */
export const DEFAULT_EXPENSE_CLAIM_POLICY = {
  currency: "GHS",
  bands: [
    {
      upTo: "2000",
      steps: [
        step("Budget holder", "finance.spend.approve", { slaHours: 48 }),
        step("Finance review", "finance.spend.approve_fd", { scope: "global", slaHours: 48, when: [{ fact: "needsFinanceReview", equals: true }] }),
      ],
    },
    {
      upTo: null,
      steps: [step("Budget holder", "finance.spend.approve", { slaHours: 48 }), step("Finance Director", "finance.spend.approve_fd", { scope: "global", slaHours: 48 })],
    },
  ],
};

/**
 * Suggested bill policy: DoA bands like spend requests; small bills with
 * flags (look-alike invoice, no invoice file, unconfirmed WHT rate) or over
 * budget also get a Finance review.
 */
export const DEFAULT_BILL_POLICY = {
  currency: "GHS",
  bands: [
    {
      upTo: "2000",
      steps: [
        step("Budget holder", "finance.spend.approve", { slaHours: 72 }),
        step("Finance review", "finance.spend.approve_fd", { scope: "global", slaHours: 72, when: [{ fact: "needsFinanceReview", equals: true }] }),
      ],
    },
    ...DEFAULT_SPEND_REQUEST_POLICY.bands.slice(1),
  ],
};

/**
 * Suggested payment-voucher policy (authority to pay, after the bill itself
 * was approved): Finance Director; above GHS 100,000 also the Executive
 * Director, with step-up.
 */
export const DEFAULT_PAYMENT_VOUCHER_POLICY = {
  currency: "GHS",
  bands: [
    { upTo: "100000", steps: [step("Finance Director", "finance.spend.approve_fd", { scope: "global", slaHours: 48 })] },
    {
      upTo: null,
      steps: [
        step("Finance Director", "finance.spend.approve_fd", { scope: "global", slaHours: 48 }),
        step("Executive Director", "finance.spend.approve_executive", { scope: "global", requireStepUp: true, slaHours: 72 }),
      ],
    },
  ],
};

/** Cash advances follow the same DoA bands as spend requests. */
export const DEFAULT_CASH_ADVANCE_POLICY = DEFAULT_SPEND_REQUEST_POLICY;

/** Suggested budget approval: Finance Director, then Executive Director / Board. */
export const DEFAULT_BUDGET_POLICY = {
  currency: "GHS",
  bands: [
    {
      upTo: null,
      steps: [
        step("Finance Director review", "finance.spend.approve_fd", { scope: "global", slaHours: 120 }),
        step("Executive / Board approval", "finance.budget.approve", { scope: "global", requireStepUp: true, slaHours: 240 }),
      ],
    },
  ],
};

let registered = false;

export function registerFinancePolicies(): void {
  if (registered) return;
  registered = true;
  // Approvals and money movements are confirmed with the person's own approval PIN.
  requireApprovalPin("finance");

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

  definePermission({ key: P.BUDGET_READ, module: "finance", description: "View budgets and budget-vs-actual" });
  definePermission({ key: P.BUDGET_MANAGE, module: "finance", description: "Draft and submit budgets" });
  definePermission({ key: P.SETTINGS_MANAGE, module: "finance", description: "Change Finance settings and policies (thresholds, payment rules, receipts)", stepUp: true });
  definePermission({ key: P.AUDIT_READ, module: "finance", description: "Read Finance's audit trail and check it hasn't been tampered with" });
  definePermission({ key: P.OVERSIGHT_REVIEW, module: "finance", description: "Mark Finance's actions reviewed and ask Finance about them (board and UMS super admin)" });
  definePermission({ key: P.BUDGET_MOVE_APPROVE, module: "finance", description: "Approve moving money between lines of the live budget", stepUp: true });
  definePermission({ key: P.BUDGET_APPROVE, module: "finance", description: "Give final approval to a budget", rules: [notCreator()] });
  definePermission({ key: P.SPEND_READ, module: "finance", description: "View everyone's spend requests" });
  definePermission({
    key: P.SPEND_APPROVE,
    module: "finance",
    description: "Approve spend requests in your area, up to your approval limit",
    rules: [notCreator(), withinApprovalLimit()],
  });
  definePermission({ key: P.SPEND_APPROVE_FD, module: "finance", description: "Finance Director approval step on spend requests and budgets", rules: [notCreator()] });
  definePermission({ key: P.SPEND_APPROVE_EXECUTIVE, module: "finance", description: "Executive Director approval step on large spend requests", rules: [notCreator()] });
  definePermission({ key: P.SPEND_APPROVE_BOARD, module: "finance", description: "Board Treasurer approval step on the largest spend requests", rules: [notCreator()] });

  definePermission({ key: P.CLAIM_READ, module: "finance", description: "View everyone's expense claims" });
  definePermission({ key: P.CLAIM_PAY, module: "finance", description: "Record reimbursement of approved expense claims", stepUp: true });
  definePermission({ key: P.ADVANCE_READ, module: "finance", description: "View everyone's cash advances" });
  definePermission({ key: P.ADVANCE_CASH, module: "finance", description: "Pay out cash advances and record refunds", stepUp: true });
  definePermission({ key: P.PETTY_CASH_MANAGE, module: "finance", description: "Set up petty cash floats and accept cash counts", stepUp: true });
  definePermission({ key: P.PETTY_CASH_TOPUP, module: "finance", description: "Top up petty cash floats", stepUp: true });
  definePermission({ key: P.VENDOR_READ, module: "finance", description: "View suppliers" });
  definePermission({ key: P.VENDOR_MANAGE, module: "finance", description: "Add suppliers and request payment-detail changes" });
  definePermission({ key: P.VENDOR_VERIFY, module: "finance", description: "Verify new suppliers (not ones you added)", stepUp: true });
  definePermission({ key: P.VENDOR_BANK_APPROVE, module: "finance", description: "Approve supplier payment details after verifying them (not your own requests)", stepUp: true });
  definePermission({ key: P.VENDOR_BANK_REVEAL, module: "finance", description: "See full supplier account numbers", stepUp: true });
  definePermission({ key: P.BILL_READ, module: "finance", description: "View supplier bills and accounts payable" });
  definePermission({ key: P.BILL_MANAGE, module: "finance", description: "Enter and submit supplier bills" });
  definePermission({ key: P.TAX_MANAGE, module: "finance", description: "Confirm and change tax rates", stepUp: true });
  definePermission({ key: P.PAYMENT_READ, module: "finance", description: "View payment vouchers, batches and payments" });
  definePermission({ key: P.PAYMENT_PREPARE, module: "finance", description: "Prepare payment vouchers and payment batches" });
  definePermission({
    key: P.PAYMENT_RELEASE,
    module: "finance",
    description: "Release payment batches and confirm manual transfers (never batches or vouchers you prepared or approved)",
    stepUp: true,
  });
  definePermission({ key: P.PAYOUTS_FREEZE, module: "finance", description: "Emergency stop: freeze all outgoing payments", stepUp: true });
  definePermission({ key: P.CASH_TRANSFER, module: "finance", description: "Move money between the bank, MoMo and Paystack, and pay withholding tax to GRA", stepUp: true });
  definePermission({ key: P.BANK_RECORD, module: "finance", description: "Record bank charges, interest and deposits, and prepare bank reconciliations" });
  definePermission({ key: P.BANK_REVIEW, module: "finance", description: "Sign off a bank reconciliation someone else prepared", stepUp: true });

  definePermission({ key: P.INCOME_RECORD, module: "finance", description: "Record money received outside Paystack: cash and MoMo donations, dues, shop sales, banking cash" });
  definePermission({ key: P.GRANT_READ, module: "finance", description: "View grants, what each donor gave, spent and has left, and donor reports" });
  definePermission({ key: P.GRANT_MANAGE, module: "finance", description: "Set up grants and their budgets, and prepare donor reports" });
  definePermission({
    key: P.ROLES_REQUEST,
    module: "finance",
    description: "Ask for someone to be given or lose a Finance role; the UMS super admin approves",
  });

  const scopes = ["global", "entity"] as const;
  defineRole({
    key: FinanceRoles.DIRECTOR,
    module: "finance",
    label: "Finance Director",
    permissions: Object.values(P).filter(
      (p) => p !== P.SPEND_APPROVE_EXECUTIVE && p !== P.SPEND_APPROVE_BOARD && p !== P.BUDGET_APPROVE && p !== P.SPEND_APPROVE && p !== P.OVERSIGHT_REVIEW,
    ),
    scopeTypes: [...scopes],
    sensitive: true,
  });
  defineRole({
    key: FinanceRoles.ACCOUNTANT,
    module: "finance",
    label: "Accountant / Finance Officer",
    permissions: [P.COA_READ, P.JOURNAL_READ, P.JOURNAL_CREATE, P.REPORT_READ, P.LEDGER_SYNC, P.BUDGET_READ, P.BUDGET_MANAGE, P.SPEND_READ, P.CLAIM_READ, P.ADVANCE_READ, P.VENDOR_READ, P.VENDOR_MANAGE, P.BILL_READ, P.BILL_MANAGE, P.PAYMENT_READ, P.PAYMENT_PREPARE, P.INCOME_RECORD, P.GRANT_READ, P.GRANT_MANAGE, P.BANK_RECORD, P.BANK_REVIEW],
    scopeTypes: [...scopes],
  });
  defineRole({
    key: FinanceRoles.TREASURER,
    module: "finance",
    label: "Treasurer",
    permissions: [P.COA_READ, P.JOURNAL_READ, P.REPORT_READ, P.BUDGET_READ, P.SPEND_READ, P.CLAIM_READ, P.CLAIM_PAY, P.ADVANCE_READ, P.ADVANCE_CASH, P.PETTY_CASH_TOPUP, P.VENDOR_READ, P.VENDOR_VERIFY, P.VENDOR_BANK_APPROVE, P.BILL_READ, P.PAYMENT_READ, P.PAYMENT_RELEASE, P.PAYOUTS_FREEZE, P.INCOME_RECORD, P.GRANT_READ, P.CASH_TRANSFER, P.BANK_RECORD, P.BANK_REVIEW],
    scopeTypes: [...scopes],
  });
  defineRole({
    key: FinanceRoles.AUDITOR,
    module: "finance",
    label: "External auditor (read-only; grant with an end date)",
    permissions: [...READ_ALL],
    scopeTypes: [...scopes],
  });

  defineRole({
    key: FinanceRoles.BUDGET_HOLDER,
    module: "finance",
    // Also the SRS "Approver" (a line manager approving their department's
    // claims, advances and spend): the same rights, granted at department scope.
    label: "Budget holder / approver (chapter lead, committee chair, project lead, line manager); grant with approvalLimit + currency",
    permissions: [P.SPEND_APPROVE, P.BUDGET_READ],
    scopeTypes: ["entity", "project", "chapter", "committee", "department"],
  });
  defineRole({
    key: FinanceRoles.EXECUTIVE_APPROVER,
    module: "finance",
    label: "Executive Director (approval steps)",
    permissions: [P.SPEND_APPROVE_EXECUTIVE, P.BUDGET_APPROVE, P.BUDGET_READ, P.SPEND_READ, P.REPORT_READ],
    scopeTypes: [...scopes],
    sensitive: true,
  });
  defineRole({
    key: FinanceRoles.BOARD_APPROVER,
    module: "finance",
    label: "Board Treasurer / Finance Committee (approval steps)",
    permissions: [P.SPEND_APPROVE_BOARD, P.BUDGET_APPROVE, P.BUDGET_READ, P.SPEND_READ, P.REPORT_READ],
    scopeTypes: [...scopes],
    sensitive: true,
  });
  defineRole({
    key: FinanceRoles.GRANTS_MANAGER,
    module: "finance",
    label: "Grants manager (donor grants and reports)",
    permissions: [P.GRANT_READ, P.GRANT_MANAGE, P.BUDGET_READ, P.REPORT_READ, P.COA_READ],
    scopeTypes: ["global", "entity", "grant", "fund"],
  });
  defineRole({
    key: FinanceRoles.ACCESS_ADMIN,
    module: "finance",
    // SRS "System admin": manages who has which Finance role, sees no money.
    label: "Finance access admin (asks for role changes; no access to finance data)",
    permissions: [P.ROLES_REQUEST],
    scopeTypes: ["global"],
    sensitive: true,
  });

  // The oversight roles read everything in Finance and never act on it.
  extendRole(CoreRoles.OVERSIGHT_ADMIN, "finance", [...READ_ALL, P.OVERSIGHT_REVIEW]);
  extendRole(CoreRoles.BOARD_MEMBER, "finance", [...READ_ALL, P.OVERSIGHT_REVIEW]);

  defineWorkflow({ docType: FinanceWorkflows.SPEND_REQUEST, module: "finance", label: "Spend request", resourceType: "spend_request", withdrawInModule: true });
  defineWorkflow({ docType: FinanceWorkflows.BUDGET, module: "finance", label: "Budget", resourceType: "budget", withdrawInModule: true });
  defineWorkflow({ docType: FinanceWorkflows.EXPENSE_CLAIM, module: "finance", label: "Expense claim", resourceType: "expense_claim", withdrawInModule: true });
  defineWorkflow({ docType: FinanceWorkflows.CASH_ADVANCE, module: "finance", label: "Cash advance", resourceType: "cash_advance", withdrawInModule: true });
  defineWorkflow({ docType: FinanceWorkflows.BILL, module: "finance", label: "Supplier bill", resourceType: "bill", withdrawInModule: true });
  defineWorkflow({ docType: FinanceWorkflows.PAYMENT_VOUCHER, module: "finance", label: "Payment voucher", resourceType: "payment_voucher", withdrawInModule: true });

  // Whoever enters suppliers and bills shouldn't also approve payment details
  // or release payments.
  defineSodConflict(FinanceRoles.ACCOUNTANT, FinanceRoles.TREASURER, "entering suppliers and bills vs approving payment details and releasing payments");
  // Whoever manages access doesn't also use it to move money.
  for (const role of [FinanceRoles.DIRECTOR, FinanceRoles.ACCOUNTANT, FinanceRoles.TREASURER]) {
    defineSodConflict(FinanceRoles.ACCESS_ADMIN, role, "asking for Finance access vs handling money");
  }

  defineWorkflow({
    docType: FinanceWorkflows.MANUAL_JOURNAL,
    module: "finance",
    label: "Manual journal",
    resourceType: "journal_entry",
    withdrawInModule: true,
  });
}
