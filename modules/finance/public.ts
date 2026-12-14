/**
 * Public interface of YPF Finance. Other modules (HR payroll later) import
 * only from "@/modules/finance/public".
 */
import { registerFinancePolicies } from "./policies";
import { registerFinanceAi } from "./ai";
import { registerStudioSpendSubscriber } from "./services/studioSpend";

registerFinancePolicies();
registerFinanceAi();
registerStudioSpendSubscriber();

export {
  FinancePermissions,
  FinanceRoles,
  FinanceWorkflows,
  DEFAULT_MANUAL_JOURNAL_POLICY,
  DEFAULT_SPEND_REQUEST_POLICY,
  DEFAULT_BUDGET_POLICY,
  DEFAULT_EXPENSE_CLAIM_POLICY,
  DEFAULT_CASH_ADVANCE_POLICY,
  DEFAULT_BILL_POLICY,
  DEFAULT_PAYMENT_VOUCHER_POLICY,
} from "./policies";
export { handleTransferWebhook, setPayoutsFrozen, payoutsFrozen } from "./services/payments";
export { payoutTarget } from "./services/vendors";
export { postSystemJournal, reverseJournal } from "./services/journals";
export type { SystemJournalInput } from "./services/journals";
export { getEntityByCode, ensureEntity, setupLedger, YPF_GHANA } from "./services/setup";
export { staffBudgetCheck, financeClearanceFor, postPayrollJournal } from "./services/hrBridge";
export type { PayrollJournalLine } from "./services/hrBridge";
export { registerFinanceJobs } from "./jobs";
