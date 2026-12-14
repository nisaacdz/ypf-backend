/**
 * The security posture score (0 to 100, higher is better) and its trend, for the board summary and the Pulse overview.
 * Every figure is counted from the findings and scan records. Open findings weigh by severity, and ones past their
 * deadline weigh double, so it falls when problems pile up or sit. Findings with an accepted risk don't count (a named
 * person accepted them for a set time); a finding marked fixed but not yet verified still counts.
 */
import { and, eq, gte, inArray, isNotNull, isNull } from "drizzle-orm";
import { PulseAssets, PulseFindings, PulsePostureDaily } from "../../db/schema/exposure";
import { DAY_MS, OPEN_STATUSES, SEVERITIES, db, type Severity } from "./common";
import { SCANNABLE } from "./ownership";

const WEIGHT: Record<Severity, number> = { critical: 25, high: 10, medium: 3, low: 1 };

export function scoreOf(open: { severity: string; overdue: boolean }[]): number {
  const penalty = open.reduce((n, f) => n + (WEIGHT[f.severity as Severity] ?? 1) * (f.overdue ? 2 : 1), 0);
  return Math.round(100 * Math.exp(-penalty / 50));
}
export const levelOf = (score: number) => (score >= 85 ? "strong" : score >= 70 ? "good" : score >= 50 ? "needs_attention" : "at_risk") as "strong" | "good" | "needs_attention" | "at_risk";

async function current() {
  const rows = await db().select({ severity: PulseFindings.severity, dueAt: PulseFindings.dueAt }).from(PulseFindings).where(inArray(PulseFindings.status, [...OPEN_STATUSES]));
  const now = Date.now();
  const open = rows.map((r) => ({ severity: r.severity, overdue: r.dueAt.getTime() < now }));
  const by = Object.fromEntries(SEVERITIES.map((s) => [s, open.filter((o) => o.severity === s).length])) as Record<Severity, number>;
  return { open, by, overdue: open.filter((o) => o.overdue).length, soon: rows.filter((r) => r.dueAt.getTime() >= now && r.dueAt.getTime() < now + 3 * DAY_MS).length, score: scoreOf(open) };
}

export async function recordPostureSnapshot(): Promise<number> {
  const c = await current();
  const day = new Date().toISOString().slice(0, 10);
  await db().insert(PulsePostureDaily).values({ day, score: c.score, open: c.by, overdue: c.overdue }).onConflictDoUpdate({ target: PulsePostureDaily.day, set: { score: c.score, open: c.by, overdue: c.overdue } });
  return c.score;
}

export async function getPosture(days = 30) {
  const c = await current();
  const since = new Date(Date.now() - 90 * DAY_MS);
  const [closed, assets, trend] = await Promise.all([
    db().select({ firstSeenAt: PulseFindings.firstSeenAt, closedAt: PulseFindings.closedAt, dueAt: PulseFindings.dueAt }).from(PulseFindings).where(and(eq(PulseFindings.status, "closed"), isNotNull(PulseFindings.closedAt), gte(PulseFindings.closedAt, since))),
    db().select({ id: PulseAssets.id, type: PulseAssets.type, verifiedAt: PulseAssets.verifiedAt, lastScanAt: PulseAssets.lastScanAt }).from(PulseAssets).where(isNull(PulseAssets.archivedAt)),
    db().select().from(PulsePostureDaily).where(gte(PulsePostureDaily.day, new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10))).orderBy(PulsePostureDaily.day),
  ]);
  const mttf = (d: number) => {
    const f = closed.filter((x) => x.closedAt!.getTime() >= Date.now() - d * DAY_MS);
    return f.length ? Math.round((f.reduce((n, x) => n + (x.closedAt!.getTime() - x.firstSeenAt.getTime()), 0) / f.length / DAY_MS) * 10) / 10 : null;
  };
  const scannable = assets.filter((a) => a.verifiedAt && !["third_party", "device"].includes(a.type));
  const fresh = scannable.filter((a) => a.lastScanAt && a.lastScanAt.getTime() >= Date.now() - 7 * DAY_MS).length;
  const today = new Date().toISOString().slice(0, 10);
  const points = [...trend.filter((t) => t.day !== today).map((t) => ({ day: t.day, score: t.score })), { day: today, score: c.score }];
  const weekAgo = points.find((p) => p.day >= new Date(Date.now() - 7 * DAY_MS).toISOString().slice(0, 10));
  return {
    score: c.score,
    level: levelOf(c.score),
    open: c.by,
    openTotal: c.open.length,
    overdue: c.overdue,
    dueWithin3Days: c.soon,
    slaCompliancePct: closed.length ? Math.round((closed.filter((x) => x.closedAt! <= x.dueAt).length / closed.length) * 100) : null,
    meanDaysToFix30: mttf(30),
    meanDaysToFix90: mttf(90),
    coverage: { scanned: fresh, total: scannable.length },
    waitingForProof: assets.filter((a) => !a.verifiedAt && !["third_party", "device"].includes(a.type)).length,
    scannableTypes: SCANNABLE,
    trend: points,
    changeSince7Days: weekAgo && weekAgo.day !== today ? c.score - weekAgo.score : null,
    howItIsWorked: "Starts at 100. Each open finding takes points off by severity (critical 25, high 10, medium 3, low 1), double when it is past its deadline.",
  };
}

/** Closed or accepted findings don't count; see the header. Exposed for tests. */
export const WEIGHTS = WEIGHT;
