/**
 * The daily security digest: one short notification each morning for the technical team with what happened in
 * the last 24 hours (alerts, blocks, lifted blocks, rule matches, device and access gaps). It is a notification
 * source (see sources.ts), computed from real rows when asked, plus a record that it was produced.
 */
import { and, count, eq, gte, isNotNull, ne } from "drizzle-orm";
import dbClient from "@/configs/db";
import { PulseActions, PulseAlerts, PulseDefenceState, PulseRuleHits } from "../../db/schema/security";
import { HOUR } from "./common";
import { listDevices } from "./devices";
import { accessOverview } from "./access";

export interface Digest {
  since: string;
  alerts: { total: number; security: number; critical: number; unacknowledged: number };
  blocks: { automatic: number; manual: number; lifted: number; wouldHave: number };
  ruleHits: number;
  devicesNeedingAttention: number;
  accessGaps: { noMfa: number; dormant: number };
  text: string;
}

export async function buildDigest(now = new Date()): Promise<Digest> {
  const since = new Date(now.getTime() - 24 * HOUR);
  const one = async (q: Promise<{ n: number }[]>) => (await q)[0]?.n ?? 0;
  const [total, security, critical, unack, auto, human, lifted, would, hits] = await Promise.all([
    one(dbClient.db.select({ n: count() }).from(PulseAlerts).where(gte(PulseAlerts.firstAt, since))),
    one(dbClient.db.select({ n: count() }).from(PulseAlerts).where(and(gte(PulseAlerts.firstAt, since), eq(PulseAlerts.kind, "security")))),
    one(dbClient.db.select({ n: count() }).from(PulseAlerts).where(and(gte(PulseAlerts.firstAt, since), eq(PulseAlerts.severity, "critical")))),
    one(dbClient.db.select({ n: count() }).from(PulseAlerts).where(eq(PulseAlerts.status, "new"))),
    one(dbClient.db.select({ n: count() }).from(PulseActions).where(and(gte(PulseActions.createdAt, since), eq(PulseActions.mode, "auto"), eq(PulseActions.kind, "ip_block")))),
    one(dbClient.db.select({ n: count() }).from(PulseActions).where(and(gte(PulseActions.createdAt, since), eq(PulseActions.mode, "human"), eq(PulseActions.kind, "ip_block")))),
    one(dbClient.db.select({ n: count() }).from(PulseActions).where(and(gte(PulseActions.liftedAt, since), isNotNull(PulseActions.liftedAt)))),
    one(dbClient.db.select({ n: count() }).from(PulseActions).where(and(gte(PulseActions.createdAt, since), eq(PulseActions.mode, "dry_run")))),
    one(dbClient.db.select({ n: count() }).from(PulseRuleHits).where(and(gte(PulseRuleHits.at, since), ne(PulseRuleHits.modeAtHit, "off")))),
  ]);
  const { compliance } = await listDevices();
  const access = await accessOverview();
  const attention = compliance.failing + compliance.expired + compliance.unchecked;
  const text = [
    `${total} alert${total === 1 ? "" : "s"} in the last 24 hours (${security} security, ${critical} critical); ${unack} still waiting for someone.`,
    `${auto} address${auto === 1 ? "" : "es"} blocked automatically, ${human} by hand, ${lifted} block${lifted === 1 ? "" : "s"} lifted early, ${would} "would have" record${would === 1 ? "" : "s"} from watch-only rules.`,
    `${attention} device${attention === 1 ? "" : "s"} need${attention === 1 ? "s" : ""} a check; ${access.summary.noMfa} sensitive-role holder${access.summary.noMfa === 1 ? "" : "s"} without two-step sign-in, ${access.summary.dormant} dormant.`,
  ].join(" ");
  return { since: since.toISOString(), alerts: { total, security, critical, unacknowledged: unack }, blocks: { automatic: auto, manual: human, lifted, wouldHave: would }, ruleHits: hits, devicesNeedingAttention: attention, accessGaps: { noMfa: access.summary.noMfa, dormant: access.summary.dormant }, text };
}

export async function latestDigest(): Promise<(Digest & { generatedAt: string }) | null> {
  const [s] = await dbClient.db.select().from(PulseDefenceState).where(eq(PulseDefenceState.key, "digest.last"));
  return (s?.value as (Digest & { generatedAt: string }) | undefined) ?? null;
}
