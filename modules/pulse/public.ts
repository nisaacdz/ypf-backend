/**
 * Public interface of YPF Pulse (`modules/pulse`). Other modules import only from
 * "@/modules/pulse/public". Importing it registers the module's permissions and
 * roles with the platform-core policy engine.
 */
import { registerPulsePolicies } from "./policies";

registerPulsePolicies();

export { PulsePermissions, PulseRoles, registerPulsePolicies } from "./policies";
