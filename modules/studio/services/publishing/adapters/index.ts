/**
 * Which adapter handles which platform. Every platform starts on the manual adapter; a real one
 * replaces it with `registerAdapter(adapter)` (for example from `adapters/instagram.ts`).
 */
import type { PlatformName } from "../../../db/schema";
import { manualAdapter } from "./manual";
import type { PlatformAdapter } from "./types";

export type { AdapterAccount, PlatformAdapter, PublishInput, PublishOutcome, RemoveOutcome } from "./types";
export { PLATFORM_LABEL } from "./manual";

const registry = new Map<PlatformName, PlatformAdapter>();

export const registerAdapter = (adapter: PlatformAdapter): void => void registry.set(adapter.platform, adapter);

export function adapterFor(platform: PlatformName): PlatformAdapter {
  let a = registry.get(platform);
  if (!a) {
    a = manualAdapter(platform);
    registry.set(platform, a);
  }
  return a;
}
