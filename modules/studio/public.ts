/** What other modules and the app shell may use from YPF Studio. */
import { registerStudioPolicies } from "./policies";

registerStudioPolicies();

export { StudioPermissions, StudioRoles, registerStudioPolicies } from "./policies";
