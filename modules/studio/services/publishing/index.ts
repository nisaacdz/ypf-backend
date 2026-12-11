/** Publishing registers itself with the other Studio areas once, when its router loads. */
import { registerConsentHooks } from "./consentHooks";
import { registerIntegrations } from "./integrations";
import { registerPublishingSources } from "./sources";

let done = false;
export function registerPublishing(): void {
  if (done) return;
  done = true;
  registerConsentHooks();
  registerIntegrations();
  registerPublishingSources();
}
