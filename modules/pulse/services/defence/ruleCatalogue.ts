/**
 * The detection rules Pulse ships (pulse-management 03 §2.3, SR-DT-4), with their tunable thresholds.
 * The matchers live in detectors.ts; the mode and the thresholds actually in force live in `pulse.rules`.
 * Rules that need something YPF does not have yet are listed honestly as unavailable instead of pretending.
 */
export type RuleMode = "off" | "dry_run" | "alert" | "auto";
export type AutoKind = "ip_block" | "signin_throttle" | "session_stepup";

export interface RuleDef {
  key: string;
  title: string;
  description: string;
  severity: "critical" | "high" | "medium" | "low";
  autoActions: AutoKind[];
  defaults: Record<string, number>;
  /** [min, max] allowed for each tunable value, so nobody can set a threshold of 0 or switch a rule into noise. */
  bounds: Record<string, [number, number]>;
  /** How the thresholds read on the Rules page. */
  label: (p: Record<string, number>) => string;
  /** "events" rules look at what happened since they last ran; "window" rules count over the last `windowMin`. */
  style: "window" | "events";
  unavailable?: string;
}

const none = {};
export const RULES: RuleDef[] = [
  { key: "R1", title: "Brute force on one account", description: "Many failed sign-ins to one account in a short time", severity: "high", autoActions: ["signin_throttle"], defaults: { threshold: 10, windowMin: 10 }, bounds: { threshold: [3, 100], windowMin: [1, 60] }, label: (p) => `≥ ${p.threshold} failures / ${p.windowMin} min`, style: "window" },
  { key: "R2", title: "Password stuffing from one address", description: "One address tries many different accounts in a short time", severity: "high", autoActions: ["ip_block"], defaults: { threshold: 20, windowMin: 10 }, bounds: { threshold: [5, 500], windowMin: [1, 60] }, label: (p) => `≥ ${p.threshold} accounts / ${p.windowMin} min · block 1 h`, style: "window" },
  { key: "R3", title: "Impossible travel", description: "Sign-ins from two places too far apart for the time between them", severity: "high", autoActions: [], defaults: {}, bounds: none, label: () => "Needs an IP location database", style: "events", unavailable: "Pulse has no IP location data (it would need a free offline database such as MaxMind GeoLite2, which needs a licence key). Not switched on." },
  { key: "R4", title: "New device, then a sensitive action", description: "A sign-in from a new device followed within 1 hour by payments, bank details, exports or role changes", severity: "critical", autoActions: ["session_stepup"], defaults: {}, bounds: none, label: () => "Needs per-device sign-ins", style: "events", unavailable: "Sign-ins aren't tied to a registered device yet, so Pulse can't tell a new device from a known one." },
  { key: "R5", title: "Role or SoD change outside working hours", description: "Role grants or separation-of-duties overrides outside working hours (Accra time)", severity: "medium", autoActions: [], defaults: { startHour: 7, endHour: 19 }, bounds: { startHour: [0, 12], endHour: [12, 24] }, label: (p) => `${String(p.startHour).padStart(2, "0")}:00–${String(p.endHour).padStart(2, "0")}:00`, style: "events" },
  { key: "R6", title: "Large number of downloads", description: "One account downloading many exports or reports in an hour", severity: "medium", autoActions: [], defaults: { threshold: 10, windowMin: 60 }, bounds: { threshold: [3, 500], windowMin: [5, 1440] }, label: (p) => `≥ ${p.threshold} downloads / ${p.windowMin} min`, style: "window" },
  { key: "R7", title: "Webhook signature failures", description: "Several failed signatures on payment-provider webhooks", severity: "medium", autoActions: [], defaults: { threshold: 5, windowMin: 10 }, bounds: { threshold: [2, 100], windowMin: [1, 60] }, label: (p) => `≥ ${p.threshold} / ${p.windowMin} min`, style: "window" },
  { key: "R8", title: "Vulnerability scanner pattern", description: "Many different missing pages requested in a minute from one address", severity: "medium", autoActions: ["ip_block"], defaults: { threshold: 50, windowMin: 1 }, bounds: { threshold: [20, 1000], windowMin: [1, 5] }, label: (p) => `≥ ${p.threshold} distinct 404s / ${p.windowMin} min`, style: "window" },
  { key: "R9", title: "Sign-in with a breached password", description: "The password appears in public breach lists (checked privately)", severity: "high", autoActions: [], defaults: {}, bounds: none, label: () => "Not connected", style: "events", unavailable: "The private breached-password check (a free range lookup that never sends the password) is not built into sign-in yet." },
  { key: "R10", title: "MFA reset, then a sensitive action", description: "Two-step sign-in reset followed soon after by a Finance or People action by the same person", severity: "high", autoActions: [], defaults: { hours: 24 }, bounds: { hours: [1, 72] }, label: (p) => `within ${p.hours} h`, style: "events" },
  { key: "R11", title: "Sensitive role granted", description: "Anyone given a role that is flagged sensitive, at any hour", severity: "medium", autoActions: [], defaults: {}, bounds: none, label: () => "Every grant", style: "events" },
  { key: "R12", title: "Password-reset flood", description: "Many reset codes requested for one account, or from one address", severity: "medium", autoActions: [], defaults: { threshold: 5, windowMin: 10 }, bounds: { threshold: [2, 50], windowMin: [1, 60] }, label: (p) => `≥ ${p.threshold} / ${p.windowMin} min per account`, style: "window" },
  { key: "R13", title: "Locked out of two-step sign-in or PIN", description: "Someone got their authenticator code or approval PIN wrong five times", severity: "medium", autoActions: [], defaults: {}, bounds: none, label: () => "Every lockout", style: "events" },
  { key: "R14", title: "Impossible volume", description: "An account making more requests in a minute than a person could", severity: "medium", autoActions: [], defaults: { threshold: 400, windowMin: 1 }, bounds: { threshold: [120, 5000], windowMin: [1, 10] }, label: (p) => `≥ ${p.threshold} requests / ${p.windowMin} min`, style: "window" },
  { key: "R15", title: "Tripwire", description: "A request for a hidden page nobody legitimate uses (a scanner or attacker)", severity: "high", autoActions: ["ip_block"], defaults: {}, bounds: none, label: () => "Any request · block 24 h", style: "events" },
];

export const RULE_BY_KEY = new Map(RULES.map((r) => [r.key, r]));
/** Rules that can only alert start in alert mode; rules that can act start watch-only (dry run), as the guardrails say. */
export const defaultMode = (r: RuleDef): RuleMode => (r.unavailable ? "off" : r.autoActions.length ? "dry_run" : "alert");
