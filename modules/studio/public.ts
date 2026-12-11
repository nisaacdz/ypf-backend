/**
 * Public interface of YPF Studio (`modules/studio`). Other modules import only from
 * "@/modules/studio/public". Importing it registers the module's permissions and
 * roles with the platform-core policy engine.
 */
import { registerStudioPolicies } from "./policies";

registerStudioPolicies();

export { StudioPermissions, StudioRoles, registerStudioPolicies } from "./policies";
export { registerStudioAiJobs } from "./services/ai/jobs";
export { registerStudioPublishingJobs } from "./services/publishing/jobs";
export { registerStudioVideoJobs } from "./services/video/jobs";
export { registerStudioEmailJobs } from "./services/email/jobs";
