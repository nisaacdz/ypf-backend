/**
 * Severity is computed, not copied (SR-VF-3): the tool's severity, raised for internet exposure or a crown-jewel
 * asset, lowered when the weakness can't be reached (a dev-only dependency). The reason is stored and shown.
 */
import { SEVERITIES, sevRank, type FindingKind, type Severity } from "./common";

/** Maps tool wording (SARIF levels, npm audit, CVSS bands) onto our four levels. */
export function normaliseSeverity(raw: string | number | null | undefined): Severity {
  if (typeof raw === "number") return raw >= 9 ? "critical" : raw >= 7 ? "high" : raw >= 4 ? "medium" : "low";
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "critical") return "critical";
  if (s === "high" || s === "error") return "high";
  if (s === "medium" || s === "moderate" || s === "warning") return "medium";
  if (s === "low" || s === "note" || s === "info" || s === "none") return "low";
  const n = Number(s);
  if (Number.isFinite(n) && s !== "") return normaliseSeverity(n);
  return "medium";
}

const up = (s: Severity): Severity => SEVERITIES[Math.max(0, sevRank(s) - 1)];
const down = (s: Severity): Severity => SEVERITIES[Math.min(SEVERITIES.length - 1, sevRank(s) + 1)];

export interface SeverityContext {
  kind: FindingKind;
  tool: Severity;
  criticality: string;
  exposure: string;
  /** The weakness sits in something that is not shipped (a dev dependency) or only in staging. */
  unreachable?: boolean;
  /** An exploit is known to be used in the wild (CISA KEV), when the report says so. */
  exploited?: boolean;
}

export function computeSeverity(c: SeverityContext): { severity: Severity; reason: string } {
  let sev = c.tool;
  const why: string[] = [`${c.tool} from the tool`];
  if (c.kind === "secret" && sevRank(sev) > sevRank("high")) {
    sev = "high";
    why.push("a secret in code is at least High");
  }
  let raised = false;
  if (c.exploited && sev !== "critical") {
    sev = up(sev);
    raised = true;
    why.push("known to be exploited in the wild");
  }
  if (!raised && sevRank(sev) <= sevRank("medium") && c.exposure === "internet" && (c.criticality === "crown" || c.criticality === "high")) {
    sev = up(sev);
    raised = true;
    why.push(`internet-facing ${c.criticality === "crown" ? "crown-jewel" : "high-importance"} asset`);
  }
  if (!raised && c.kind !== "secret" && c.criticality === "crown" && sevRank(sev) >= sevRank("high") && sev !== "critical") {
    sev = up(sev);
    why.push("crown-jewel asset");
  }
  if (c.unreachable) {
    sev = down(sev);
    why.push("lowered: not reachable in production");
  }
  return { severity: sev, reason: why.join("; ") };
}
