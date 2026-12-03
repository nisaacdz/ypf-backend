/** What other modules and the app shell may use from YPF People. */
import { registerHrPolicies } from "./policies";

registerHrPolicies();

export { HrPermissions, HrRoles, registerHrPolicies } from "./policies";
export { registerHrJobs, HrQueues } from "./jobs";
