/**
 * Where a manual finding is created, without the respond area knowing who stores findings.
 *
 * CONTRACT. The exposure area owns findings and calls `registerManualFindingSink` once when it loads. It creates an
 * open manual finding (source given), owned by whoever its routing rules choose, and returns the reference people see.
 * Used by the incident review ("follow-up finding") and by responsible-disclosure reports a person accepts.
 * Until a sink exists, callers fall back to a task and say so.
 */
export interface ManualFindingInput {
  title: string;
  severity: "critical" | "high" | "medium" | "low";
  source: "incident_review" | "disclosure";
  detail: string;
  location?: string;
  by: string;
}
type FindingSink = (input: ManualFindingInput) => Promise<{ id: string; ref: string; href: string }>;
let sink: FindingSink | null = null;
export const registerManualFindingSink = (s: FindingSink): void => void (sink = s);
export const findingsConnected = (): boolean => sink !== null;
export async function createManualFinding(input: ManualFindingInput): Promise<{ id: string; ref: string; href: string } | null> {
  return sink ? sink(input) : null;
}
