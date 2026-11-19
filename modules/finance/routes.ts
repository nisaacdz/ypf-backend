/** HTTP entry point of YPF Finance, mounted at /api/v1/finance. */
import { registerFinancePolicies } from "./policies";

registerFinancePolicies();

export { default as financeRouter } from "./api/v1";
