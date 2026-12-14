/**
 * Where any Pulse area (or another module) raises an alert, without knowing who stores and routes it.
 *
 * CONTRACT. The security area owns the alerts table, de-duplication, routing and on-call escalation, and
 * calls `registerAlertSink` once when it loads. Until a sink exists, raised alerts are only logged.
 * `dedupeKey` makes the same problem raise one alert (it updates the open one instead of adding another).
 * Call `resolveAlert(dedupeKey)` when the cause has cleared (a service recovered, a balance was topped up).
 */
import logger from "@/configs/logger";

export type AlertSeverity = "critical" | "high" | "medium" | "low";
export type AlertKind = "service" | "credit" | "job" | "backup" | "integrity" | "attack" | "finding" | "device" | "account" | "expiry" | "other";

export interface RaiseAlertInput {
  kind: AlertKind;
  severity: AlertSeverity;
  title: string;
  detail?: string;
  /** Pulse asset or service key this is about, when there is one. */
  subject?: { type: string; id: string };
  /** Runbook key to show with the alert. */
  runbook?: string;
  dedupeKey: string;
  href?: string;
}

export interface AlertSink {
  raise(input: RaiseAlertInput): Promise<void>;
  resolve(dedupeKey: string, note?: string): Promise<void>;
}
let sink: AlertSink | null = null;
export const registerAlertSink = (s: AlertSink): void => void (sink = s);

export async function raiseAlert(input: RaiseAlertInput): Promise<void> {
  if (!sink) return void logger.warn({ alert: input.dedupeKey }, "Pulse alert raised before the alert store was loaded");
  await sink.raise(input);
}
export async function resolveAlert(dedupeKey: string, note?: string): Promise<void> {
  if (sink) await sink.resolve(dedupeKey, note);
}

/**
 * Who is on call at a moment. The run area registers this (its rota is `onCallFor(date)` in ./onCall.ts); the alert
 * store uses it to page the primary, then the backup after 15 minutes, then the lead. Until one is registered the
 * store pages the Pulse lead(s) directly.
 */
export interface OnCallLookup {
  (at: Date): Promise<{ primaryId: string | null; backupId: string | null } | null>;
}
let onCall: OnCallLookup | null = null;
export const registerOnCallLookup = (fn: OnCallLookup): void => void (onCall = fn);
export const onCallNow = async (at = new Date()) => (onCall ? onCall(at) : null);

/** Finds the runbook (a markdown page the run/respond area owns) an alert points to by key. */
export interface RunbookView {
  slug: string;
  title: string;
  services: string[];
  steps: string[];
  updatedBy: string | null;
  updatedAt: string;
}
let runbooks: ((slug: string) => Promise<RunbookView | null>) | null = null;
export const registerRunbookLookup = (fn: (slug: string) => Promise<RunbookView | null>): void => void (runbooks = fn);
export const findRunbook = async (slug: string | null | undefined): Promise<RunbookView | null> => (slug && runbooks ? runbooks(slug) : null);
