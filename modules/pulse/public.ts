/** What other modules and the app shell may use from YPF Pulse. */
import { registerPulsePolicies } from "./policies";

registerPulsePolicies();

export { PulsePermissions, PulseRoles, registerPulsePolicies } from "./policies";
