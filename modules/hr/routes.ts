/** HTTP entry point of YPF People, mounted at /api/v1/hr. */
import { registerHrPolicies } from "./policies";

registerHrPolicies();

export { default as hrRouter } from "./api/v1";
export { default as careersRouter } from "./api/v1/careers";
