/** HTTP entry point of YPF Studio, mounted at /api/v1/studio. */
import { registerStudioPolicies } from "./policies";

registerStudioPolicies();

export { default as studioRouter } from "./api/v1";
export { default as studioPublicRouter } from "./api/v1/public";
export { studioJsonBody } from "./api/jsonBody";
