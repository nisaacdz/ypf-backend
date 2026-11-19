/**
 * Public interface of YPF Finance. Other modules (HR payroll later) import
 * only from "@/modules/finance/public".
 */
import { registerFinancePolicies } from "./policies";

registerFinancePolicies();

export {
  FinancePermissions,
  FinanceRoles,
  FinanceWorkflows,
  DEFAULT_MANUAL_JOURNAL_POLICY,
  DEFAULT_SPEND_REQUEST_POLICY,
  DEFAULT_BUDGET_POLICY,
} from "./policies";
export { postSystemJournal, reverseJournal } from "./services/journals";
export type { SystemJournalInput } from "./services/journals";
export { getEntityByCode, ensureEntity, setupLedger, YPF_GHANA } from "./services/setup";
export { registerFinanceJobs } from "./jobs";
