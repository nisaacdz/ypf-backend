/**
 * Public interface of YPF People (HR) (`modules/hr`). Other modules import only from
 * "@/modules/hr/public". Importing it registers the module's permissions and
 * roles with the platform-core policy engine.
 */
import { registerHrPolicies } from "./policies";

registerHrPolicies();

export { HrPermissions, HrRoles, HrWorkflows, DEFAULT_CASE_ACCESS_POLICY, registerHrPolicies } from "./policies";
export { registerHrJobs, HrQueues } from "./jobs";
