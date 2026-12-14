/**
 * Public interface of YPF Pulse (`modules/pulse`). Other modules import only from
 * "@/modules/pulse/public". Importing it registers the module's permissions and
 * roles with the platform-core policy engine.
 */
import { registerPulsePolicies } from "./policies";

registerPulsePolicies();

export { PulsePermissions, PulseRoles, registerPulsePolicies } from "./policies";
// Run area: jobs and the on-call contract the alert routing calls.
export { registerPulseRunJobs } from "./services/run/jobsRegister";
export { onCallFor, escalationChain } from "./services/run/oncall";
export { registerPulseRespondJobs } from "./services/respond/jobs";
export { registerPulseExposureJobs } from "./services/exposure/jobs";
// Contracts the other Pulse areas call (see each file's header): who keeps what, so nobody imports another area.
export { notifyPerson, notifyRole } from "./services/respond/notify";
export { registerStatusSink } from "./services/statusHub";
export { registerManualFindingSink } from "./services/findingHub";
export { registerPostureSource } from "./services/postureHub";
export { registerSearchSource } from "./services/searchHub";
export { registerAssistantTools } from "./services/assistantHub";
export { registerPulseDefenceJobs } from "./services/defence/jobs";
export { pulseEdge } from "./services/defence/edge";
export { raiseAlertRecord } from "./services/defence/alerts";
export { getPolicy as getPulsePolicy } from "./services/defence/policy";
export { deviceCompliance } from "./services/defence/devices";
