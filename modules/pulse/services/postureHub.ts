/**
 * What the posture page and the board summary are made of: facts that every area can contribute, each labelled with
 * where it came from, so nothing is invented and a missing source is shown as "not connected".
 *
 * CONTRACT. An area calls `registerPostureSource(key, { area, label, facts })` once when it loads. `facts` returns the
 * numbers that area really measured (leave a fact out, or give `value: null`, when it can't be measured). Known keys the
 * posture page and the summary look for (any area may provide them):
 *   security_score (0-100) · sla_compliance (%) · mttr_days · open_critical · open_high · overdue · scan_coverage (%)
 *   uptime_30d (%) · uptime_target (%) · mfa_coverage (%) · backup_age_h · restore_drill_days · certs_expiring (count in 30 days)
 *   devices_passing (%) · attacks_blocked_30d · outages_30d
 * Keys outside this list are shown as they are.
 */
import logger from "@/configs/logger";

export type FactStatus = "good" | "warn" | "bad" | "unknown";
export interface PostureFact {
  key: string;
  label: string;
  value: number | string | null;
  unit?: string;
  status: FactStatus;
  detail?: string;
  href?: string;
  /** Who measured it, as the person reads it: "Exposure scans", "Service checks", "Incidents". Set by the hub. */
  source?: string;
}
export interface PostureSource {
  area: string;
  label: string;
  facts: () => Promise<PostureFact[]>;
}
export interface PostureResult {
  facts: PostureFact[];
  sources: { key: string; area: string; label: string; connected: boolean; error: string | null }[];
}

const sources = new Map<string, PostureSource>();
export const registerPostureSource = (key: string, s: PostureSource): void => void sources.set(key, s);

export async function collectPosture(): Promise<PostureResult> {
  const out: PostureResult = { facts: [], sources: [] };
  await Promise.all(
    [...sources.entries()].map(async ([key, s]) => {
      try {
        const facts = await s.facts();
        out.facts.push(...facts.map((f) => ({ ...f, source: f.source ?? s.label })));
        out.sources.push({ key, area: s.area, label: s.label, connected: true, error: null });
      } catch (e) {
        logger.warn({ err: e, source: key }, "Pulse posture source failed");
        out.sources.push({ key, area: s.area, label: s.label, connected: false, error: "Couldn't be read just now." });
      }
    }),
  );
  out.sources.sort((a, b) => a.key.localeCompare(b.key));
  return out;
}
export const factValue = (facts: PostureFact[], key: string): number | null => {
  const v = facts.find((f) => f.key === key)?.value;
  return typeof v === "number" ? v : null;
};
