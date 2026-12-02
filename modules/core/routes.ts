/**
 * HTTP entry point of the platform core, mounted at /api/v1/core. Kept apart
 * from public.ts because routes depend on the shared auth middleware, which
 * itself depends on public.ts.
 */
import { registerCorePolicies } from "./policy/corePolicies";

registerCorePolicies();

export { default as coreRouter } from "./api/v1";
