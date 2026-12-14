/** Reading findings: lists, one finding with its history, and who may see which. */
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { PulseAssets, PulseFindingEvents, PulseFindingSources, PulseFindings, PulseRiskAcceptances } from "../../db/schema/exposure";
import { dto as assetDto, peopleNames } from "./assets";
import { OPEN_STATUSES, SEVERITIES, db, iso, refOf, type FindingKind, type FindingStatus, type Severity, type Viewer } from "./common";

export type FindingRow = typeof PulseFindings.$inferSelect;

/** What a person is allowed to see: everything, or what is theirs (their findings, or findings on assets they own). */
export function visibleTo(v: Viewer): SQL | undefined {
  return v.all ? undefined : or(eq(PulseFindings.ownerId, v.constituentId), sql`${PulseFindings.assetId} IN (SELECT id FROM pulse.assets WHERE owner_id = ${v.constituentId})`);
}

export interface ListFilter {
  status?: "open" | "closed" | FindingStatus;
  severity?: Severity;
  mine?: boolean;
  assetId?: string;
  limit?: number;
}

function where(v: Viewer, f: ListFilter): SQL | undefined {
  const parts: (SQL | undefined)[] = [visibleTo(v)];
  if (f.status === "open") parts.push(inArray(PulseFindings.status, [...OPEN_STATUSES]));
  else if (f.status === "closed") parts.push(inArray(PulseFindings.status, ["closed", "risk_accepted", "false_positive"]));
  else if (f.status) parts.push(eq(PulseFindings.status, f.status));
  if (f.severity) parts.push(eq(PulseFindings.severity, f.severity));
  if (f.mine) parts.push(eq(PulseFindings.ownerId, v.constituentId));
  if (f.assetId) parts.push(eq(PulseFindings.assetId, f.assetId));
  return and(...parts);
}

const sevOrder = sql`CASE ${PulseFindings.severity} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END`;

export function summary(f: FindingRow, assetName: string, ownerName: string | null, sources: string[]) {
  return {
    id: f.id,
    ref: refOf(f.refNo),
    title: f.title,
    kind: f.kind as FindingKind,
    severity: f.severity as Severity,
    severityReason: f.severityReason,
    status: f.status as FindingStatus,
    sources,
    assetId: f.assetId,
    asset: assetName,
    location: f.location,
    cve: f.cve,
    cwe: f.cwe,
    owner: f.ownerId ?? "",
    ownerName: ownerName ?? "Nobody yet",
    dueAt: f.dueAt.toISOString(),
    firstSeen: f.firstSeenAt.toISOString(),
    lastSeen: f.lastSeenAt.toISOString(),
    impact: f.impact,
    fix: f.fix,
    issue: f.githubIssue,
    issueUrl: f.issueUrl,
    prUrl: f.prUrl,
    regressions: f.regressions,
    rotatedAt: iso(f.rotatedAt),
  };
}

export async function listFindings(v: Viewer, filter: ListFilter = {}) {
  const rows = await db()
    .select({ f: PulseFindings, assetName: PulseAssets.name })
    .from(PulseFindings)
    .innerJoin(PulseAssets, eq(PulseAssets.id, PulseFindings.assetId))
    .where(where(v, filter))
    .orderBy(sql`(${PulseFindings.status} IN ('open','in_progress','fixed_pending_verify')) DESC`, asc(sevOrder), asc(PulseFindings.dueAt), desc(PulseFindings.refNo))
    .limit(Math.min(filter.limit ?? 2000, 5000));
  if (!rows.length) return [];
  const ids = rows.map((r) => r.f.id);
  const [src, names] = await Promise.all([
    db().select({ findingId: PulseFindingSources.findingId, tool: PulseFindingSources.tool }).from(PulseFindingSources).where(inArray(PulseFindingSources.findingId, ids)),
    peopleNames(rows.map((r) => r.f.ownerId)),
  ]);
  const tools = new Map<string, string[]>();
  for (const s of src) tools.set(s.findingId, [...new Set([...(tools.get(s.findingId) ?? []), s.tool])]);
  return rows.map((r) => summary(r.f, r.assetName, r.f.ownerId ? names.get(r.f.ownerId) ?? null : null, tools.get(r.f.id) ?? []));
}

/** Loads one finding the viewer may see, or throws 404 (never 403, so ids of other people's findings aren't confirmed). */
export async function loadFinding(v: Viewer, id: string): Promise<{ f: FindingRow; asset: typeof PulseAssets.$inferSelect }> {
  const [r] = await db()
    .select({ f: PulseFindings, a: PulseAssets })
    .from(PulseFindings)
    .innerJoin(PulseAssets, eq(PulseAssets.id, PulseFindings.assetId))
    .where(and(eq(PulseFindings.id, id), visibleTo(v)));
  if (!r) throw new ApiError("That finding isn't one you can see.", 404);
  return { f: r.f, asset: r.a };
}

export async function getFinding(v: Viewer, id: string) {
  const { f, asset } = await loadFinding(v, id);
  const [src, events, risk] = await Promise.all([
    db().select().from(PulseFindingSources).where(eq(PulseFindingSources.findingId, id)),
    db().select().from(PulseFindingEvents).where(eq(PulseFindingEvents.findingId, id)).orderBy(asc(PulseFindingEvents.at), asc(PulseFindingEvents.id)),
    db().select().from(PulseRiskAcceptances).where(and(eq(PulseRiskAcceptances.findingId, id), isNull(PulseRiskAcceptances.revokedAt))),
  ]);
  const names = await peopleNames([f.ownerId, asset.ownerId, ...events.map((e) => e.actorId), ...risk.map((r) => r.approvedBy), f.fpBy]);
  const nm = (x: string | null) => (x ? names.get(x) ?? "Someone" : "Pulse (automatic)");
  const r = risk[0];
  return {
    ...summary(f, asset.name, f.ownerId ? names.get(f.ownerId) ?? null : null, [...new Set(src.map((s) => s.tool))]),
    evidence: f.evidence,
    asset: assetDto(asset, asset.ownerId ? names.get(asset.ownerId) ?? null : null),
    sourceRules: src.map((s) => ({ tool: s.tool, ruleId: s.ruleId, severity: s.toolSeverity, lastSeen: s.lastSeenAt.toISOString() })),
    risk: r ? { reason: r.reason, control: r.control, expiresAt: r.expiresAt.toISOString(), approvedBy: r.approvedBy, approvedByName: nm(r.approvedBy) } : null,
    falsePositive: f.status === "false_positive" ? { reason: f.fpReason, by: f.fpBy, byName: nm(f.fpBy), at: iso(f.fpAt) } : null,
    events: events.map((e) => ({ at: e.at.toISOString(), by: e.actorId ?? "system", byName: nm(e.actorId), text: e.text, kind: e.kind })),
    ai: f.aiExplanation ?? null,
  };
}

export const SEVERITY_LIST = SEVERITIES;
