/** Raising and clearing the alerts that belong to findings. The alert store is the security-defence area's (services/alertHub.ts). */
import { raiseAlert, resolveAlert } from "../alertHub";
import logger from "@/configs/logger";
import { refOf } from "./common";

export interface AlertableFinding {
  id: string;
  refNo: number;
  title: string;
  severity: string;
  assetName: string;
}
const level = (s: string) => (s === "critical" ? "critical" : s === "high" ? "high" : s === "medium" ? "medium" : "low") as "critical" | "high" | "medium" | "low";

/** Never lets a failing alert sink break a scan or a status change. */
async function safely(p: Promise<void>, what: string): Promise<void> {
  try {
    await p;
  } catch (err) {
    logger.error({ err, what }, "Pulse could not raise or clear a finding alert");
  }
}

/** A secret was found: the fast path. Critical at once, with the runbook for a leaked secret. */
export const raiseSecretAlert = (f: AlertableFinding) =>
  safely(
    raiseAlert({
      kind: "finding", severity: "critical", title: `Secret exposed in ${f.assetName} (${refOf(f.refNo)})`,
      detail: `${f.title}. Rotate it at the provider now; deleting it from the code is not enough. Pulse never stores the secret itself.`,
      subject: { type: "finding", id: f.id }, runbook: "leaked-secret", dedupeKey: `finding-secret:${f.id}`, href: `/findings/${f.id}`,
    }),
    "secret",
  );

export const raiseCriticalAlert = (f: AlertableFinding) =>
  safely(
    raiseAlert({
      kind: "finding", severity: "critical", title: `Critical finding on ${f.assetName} (${refOf(f.refNo)})`, detail: f.title,
      subject: { type: "finding", id: f.id }, dedupeKey: `finding-critical:${f.id}`, href: `/findings/${f.id}`,
    }),
    "critical",
  );

export const raiseOverdueAlert = (f: AlertableFinding, daysLate: number) =>
  safely(
    raiseAlert({
      kind: "finding", severity: level(f.severity), title: `${refOf(f.refNo)} is ${daysLate} day${daysLate === 1 ? "" : "s"} past its deadline`,
      detail: `${f.title} on ${f.assetName}`, subject: { type: "finding", id: f.id }, dedupeKey: `finding-overdue:${f.id}`, href: `/findings/${f.id}`,
    }),
    "overdue",
  );

/** The finding is no longer a live problem: close every alert about it. */
export async function clearFindingAlerts(id: string, note: string): Promise<void> {
  for (const k of ["finding-secret", "finding-critical", "finding-overdue"]) await safely(resolveAlert(`${k}:${id}`, note), "resolve");
}
