/**
 * The month's numbers for the board summary, worked out by code from what Pulse measured (posture facts from every area, plus
 * this month's incidents). Nothing is estimated: a number nobody measured is "Not measured", and the risk level says what it
 * was based on.
 */
import { collectPosture, factValue, type PostureFact } from "../../postureHub";
import { incidentStats } from "../incidents/posture";

export type RiskLevel = "Low" | "Guarded" | "Elevated" | "High";
export interface SummaryMetrics {
  month: string;
  metrics: Record<string, number | string>;
  sources: Record<string, string>;
  notMeasured: string[];
  riskLevel: RiskLevel;
  riskBasis: string;
}

export const monthNow = (d = new Date()) => d.toISOString().slice(0, 7);
export const monthLabel = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
export const monthRange = (m: string): [Date, Date] => {
  const [y, mo] = m.split("-").map(Number);
  return [new Date(Date.UTC(y, mo - 1, 1)), new Date(Date.UTC(y, mo, 1))];
};

const NA = "Not measured";
const pct = (n: number | null) => (n === null ? NA : `${Math.round(n * 100) / 100}%`);
const count = (n: number | null) => (n === null ? NA : n);
const find = (facts: PostureFact[], key: string) => facts.find((f) => f.key === key && f.value !== null);

export async function metricsFor(month: string): Promise<SummaryMetrics> {
  const [{ facts, sources: srcs }, inc] = await Promise.all([collectPosture(), incidentStats(...monthRange(month))]);
  const n = (k: string) => factValue(facts, k);
  const who = (k: string) => find(facts, k)?.source;
  const metrics: Record<string, number | string> = {
    uptime: pct(n("uptime_30d")), outages: count(n("outages_30d")), criticalOpen: count(n("open_critical")), highOpen: count(n("open_high")),
    onTime: pct(n("sla_compliance")), blocked: count(n("attacks_blocked_30d")), incidents: inc.opened, devices: pct(n("devices_passing")),
    securityScore: count(n("security_score")), mfa: pct(n("mfa_coverage")),
  };
  const labels: Record<string, string> = { uptime: "Uptime", outages: "Outages", criticalOpen: "Critical weaknesses open", highOpen: "High-risk weaknesses open", onTime: "Fixed on time", blocked: "Attacks blocked", devices: "Devices passing checks", securityScore: "Security score", mfa: "Two-step sign-in coverage" };
  const keyFor: Record<string, string> = { uptime: "uptime_30d", outages: "outages_30d", criticalOpen: "open_critical", highOpen: "open_high", onTime: "sla_compliance", blocked: "attacks_blocked_30d", devices: "devices_passing", securityScore: "security_score", mfa: "mfa_coverage" };
  const sources: Record<string, string> = { incidents: "Incidents" };
  const notMeasured: string[] = [];
  for (const [m, label] of Object.entries(labels)) {
    const s = who(keyFor[m]);
    if (s) sources[m] = s;
    else notMeasured.push(label);
  }
  const crit = n("open_critical") ?? 0;
  const high = n("open_high") ?? 0;
  const overdue = n("overdue") ?? 0;
  // Services well below their uptime target are a risk of their own, even with no weaknesses open.
  const up = n("uptime_30d");
  const target = n("uptime_target");
  const unreliable = up !== null && target !== null && up < target - 1;
  const riskLevel: RiskLevel =
    crit > 1 || (crit && overdue) || inc.sev1Open > 1 ? "High" : crit || high > 3 || inc.sev1Open ? "Elevated" : high || overdue || inc.sev2Open || unreliable ? "Guarded" : "Low";
  const missing = ["open_critical", "open_high"].filter((k) => n(k) === null);
  const down = srcs.filter((s) => !s.connected).map((s) => s.label);
  const riskBasis = `Based on ${["open incidents", ...(missing.length ? [] : ["open weaknesses and deadlines"]), ...(up !== null && target !== null ? ["service uptime"] : [])].join(" and ")}.${missing.length ? " Weaknesses aren't measured yet, so this level may be too low." : ""}${down.length ? ` Couldn't be read just now: ${down.join(", ")}.` : ""}`;
  return { month, metrics, sources, notMeasured, riskLevel, riskBasis };
}
