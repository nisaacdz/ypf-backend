/** Connects the defence area to the rest of the platform. Idempotent: safe to call from the router and from the jobs. */
import { registerSignInGuard } from "@/shared/security/signalHooks";
import { registerOnCallLookup } from "../alertHub";
import { onCallFor } from "../run/oncall";
import { registerDefenceAlertSink } from "./alerts";
import { registerTripwire } from "./detection";
import { signInStatus } from "./enforcement";
import { subscribeToLeavers } from "./leavers";
import { startSignalCollector } from "./signals";
import { registerDefenceSources } from "./sources";

let wired = false;
export function wireDefence(): void {
  if (wired) return;
  wired = true;
  registerOnCallLookup(async (at) => {
    const w = await onCallFor(at);
    return { primaryId: w.primary, backupId: w.backup };
  });
  registerDefenceAlertSink();
  registerDefenceSources();
  registerTripwire();
  startSignalCollector();
  registerSignInGuard(signInStatus);
}

/** The event subscription is only needed where outbox events are handled (the worker side). */
export function wireDefenceEvents(): void {
  subscribeToLeavers();
}
