/** HTTP entry point of YPF Finance, mounted at /api/v1/finance. */
import { registerFinancePolicies } from "./policies";
import { registerFinanceAi } from "./ai";

registerFinancePolicies();
registerFinanceAi();

export { default as financeRouter } from "./api/v1";
