/** HTTP entry point of YPF Pulse, mounted at /api/v1/pulse (and /api/v1/pulse-public for the few open routes). */
import { registerPulsePolicies } from "./policies";

registerPulsePolicies();

export { default as pulseRouter } from "./api/v1";
export { default as pulsePublicRouter } from "./api/v1/public";
