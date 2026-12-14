/** Shared types, labels and small helpers for the exposure area (assets, findings, scans). */
import dbClient from "@/configs/db";
import { recordAuditEvent, systemActor, type Actor, type DbOrTx, type RequestContext } from "@/modules/core/public";
import { PulseFindingEvents } from "../../db/schema/exposure";

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const FINDING_KINDS = ["dependency", "code", "secret", "config", "surface", "email", "manual"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
export const FINDING_STATUSES = ["open", "in_progress", "fixed_pending_verify", "closed", "risk_accepted", "false_positive"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];
/** The states that still count against the posture score and the SLA. */
export const OPEN_STATUSES: readonly FindingStatus[] = ["open", "in_progress", "fixed_pending_verify"];
export const ASSET_TYPES = ["repo", "app", "domain", "host", "cloud", "third_party", "device"] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

export const DAY_MS = 86_400_000;
export const sevRank = (s: string): number => SEVERITIES.indexOf(s as Severity);

/** Who is acting on a request. `manage` = may reassign owners and see/act on anyone's findings (analyst, lead). */
export interface Viewer {
  constituentId: string;
  /** May see every finding (pulse.findings.read_all). Others see their own. */
  all: boolean;
  /** May act on findings that are not theirs (analyst and lead). */
  manage: boolean;
}
export interface Caller {
  actor: Actor & { type: "USER" };
  request?: RequestContext;
}

/** An audit row in module "pulse". */
export async function audit(
  db: DbOrTx,
  who: Caller | { system: true },
  action: string,
  resource: { type: string; id: string },
  extra: { before?: unknown; after?: unknown; metadata?: unknown; reason?: string } = {},
): Promise<void> {
  const { actor, request } = "system" in who ? { actor: systemActor("pulse.exposure"), request: undefined } : who;
  await recordAuditEvent(db, { actor, module: "pulse", action, resource, request, ...extra });
}

/** Appends to a finding's history. `actorId` null means Pulse itself did it. */
export async function addEvent(db: DbOrTx, findingId: string, actorId: string | null, kind: string, text: string, data?: unknown): Promise<void> {
  await db.insert(PulseFindingEvents).values({ findingId, actorId, kind, text, data: data ?? null });
}

export const db = () => dbClient.db;
export const refOf = (n: number): string => `PUL-${String(n).padStart(3, "0")}`;
export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
