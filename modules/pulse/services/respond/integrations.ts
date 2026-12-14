/**
 * What Pulse is connected to, and what to do about what isn't. Only whether something is set up is reported, never a value.
 * Each item says plainly how to connect it, so "not connected" is an instruction, not a mystery.
 */
import variables from "@/configs/env";
import { isFieldEncryptionConfigured } from "@/modules/core/crypto";
import { getAiProvider, isAiFeatureEnabled } from "@/modules/core/ai/gateway";
import { findingsConnected } from "../findingHub";
import { statusPageConnected } from "../statusHub";
import { PulseAi } from "./ai";

export interface Integration { key: string; name: string; area: string; connected: boolean; detail: string; setup: string }

export async function integrations(): Promise<Integration[]> {
  const ai = (await isAiFeatureEnabled(PulseAi.GTAI)) && getAiProvider().isConfigured();
  const I = (key: string, name: string, area: string, connected: boolean, detail: string, setup: string): Integration => ({ key, name, area, connected, detail, setup });
  return [
    I("ai", "GTAI (AI gateway)", "Respond", ai, ai ? "On. Advisory only: it explains and drafts, it never acts." : "Off or no key. The summary uses its plain draft and the assistant says it is unavailable.", "Set ANTHROPIC_API_KEY and AI_ENABLED on the backend; each feature can be switched in the AI settings."),
    I("status", "Public status page", "Run", statusPageConnected(), statusPageConnected() ? "Incident updates can be posted to the status page." : "Incident updates are kept on the incident only.", "Starts with the run area's workers (job processing must be running)."),
    I("findings", "Findings (exposure)", "Exposure", findingsConnected(), findingsConnected() ? "Review follow-ups and outside reports can become findings." : "Follow-ups become tasks instead.", "Loads with the Pulse API; check the server started without errors."),
    I("health-token", "Health check token", "Run", !!variables.security.healthToken, "Lets Pulse read the deep health of each app.", "Set HEALTH_TOKEN on the backend and in the checker."),
    I("sentry", "Sentry (errors)", "Run", !!variables.services.sentry.dsn, variables.services.sentry.dsn ? "Errors from the API are tracked." : "No error tracking.", "Create a free Sentry project and set SENTRY_DSN."),
    I("redis", "Redis (blocklist and queues)", "Defence", !!variables.services.redis.url, variables.services.redis.url ? "Configured." : "Not configured: blocks can't be enforced at the edge.", "Set REDIS_URL."),
    I("encryption", "Field encryption keys", "Platform", isFieldEncryptionConfigured(), isFieldEncryptionConfigured() ? "Stored provider tokens are encrypted." : "Provider tokens can't be stored safely yet.", "Set CORE_KEK_KEYS, CORE_KEK_ACTIVE and CORE_BLIND_INDEX_KEY."),
    I("security-txt", "security.txt and report form", "Respond", true, "Served at /api/v1/pulse-public/security.txt and /disclosure.", "Publish the security.txt on the website at /.well-known/security.txt and add a form that posts to /disclosure. Optional: PULSE_SECURITY_CONTACT."),
  ];
}
