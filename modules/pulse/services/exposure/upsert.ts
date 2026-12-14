/**
 * The one way a weakness becomes a finding, whoever reported it (CI upload, built-in scan, pen-test entry):
 * fingerprint, merge with what is known, compute severity and deadline, route to the asset's owner, keep the history.
 * See SR-VF-1..6. A finding someone marked a false positive is never reopened by the same fingerprint.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { PulseFindings, PulseFindingSources } from "../../db/schema/exposure";
import { clearFindingAlerts, raiseCriticalAlert, raiseSecretAlert, type AlertableFinding } from "./alerts";
import { DAY_MS, OPEN_STATUSES, addEvent, db, type FindingKind, type Severity } from "./common";
import type { AssetRow } from "./assets";
import { redactText } from "./redact";
import { computeSeverity } from "./severity";
import { dueFrom, getSla } from "./sla";

export interface NormalizedFinding {
  /** Display name of the tool, e.g. "Semgrep". */
  tool: string;
  ruleId: string;
  toolSeverity: Severity;
  title: string;
  kind: FindingKind;
  /** The kind of weakness: with the location it makes the fingerprint (`dep:CVE-2025-1`, `code:sql-injection`). */
  ruleFamily: string;
  /** Other names for the same weakness (`dep:CVE-2025-1` for `dep:GHSA-…`), so reports from different tools merge. */
  aliases?: string[];
  /** What is affected, stable across edits (package name, file path with a line hash, URL). */
  locationKey: string;
  /** Shown to people. */
  location: string;
  cve?: string[];
  cwe?: string[];
  evidence?: string | null;
  secretHash?: string | null;
  impact?: string;
  fix?: string;
  unreachable?: boolean;
  exploited?: boolean;
}

export const fingerprintOf = (assetId: string, f: Pick<NormalizedFinding, "kind" | "ruleFamily" | "locationKey">): string =>
  createHash("sha256").update([assetId, f.kind, f.ruleFamily.toLowerCase(), f.locationKey.toLowerCase()].join("\u0000")).digest("hex");

export interface UpsertResult {
  created: number;
  updated: number;
  reopened: number;
  suppressed: number;
  seen: string[];
  /** Findings that need an alert at once (new or back secrets and criticals). */
  fresh: { id: string; title: string; severity: string }[];
}
export interface UpsertArgs {
  asset: AssetRow;
  items: NormalizedFinding[];
  scanRunId?: string | null;
  /** Who did it: a person (manual entry) or null for Pulse itself. */
  actorId?: string | null;
  /** Owner chosen by a person; otherwise the asset's owner. */
  ownerId?: string | null;
  /** Pen test, audit, disclosure: the person decides the severity, so no computation. */
  fixedSeverity?: { severity: Severity; reason: string };
}

const clean = (f: NormalizedFinding) => ({
  title: redactText(f.title, 240),
  location: redactText(f.location, 300),
  evidence: f.evidence ? redactText(f.evidence, 400, true) : null,
  impact: redactText(f.impact ?? "", 1500, true),
  fix: redactText(f.fix ?? "", 1500, true),
});

export async function upsertFindings(args: UpsertArgs): Promise<UpsertResult> {
  const { asset, items } = args;
  const out: UpsertResult = { created: 0, updated: 0, reopened: 0, suppressed: 0, seen: [], fresh: [] };
  if (!items.length) return out;
  const sla = (await getSla()).days;
  const byFp = new Map<string, NormalizedFinding[]>();
  await db().transaction(async (tx) => {
    // A report may name the weakness by an alias the finding was first recorded under: look all of them up.
    const candidates = items.map((it) => [fingerprintOf(asset.id, it), ...(it.aliases ?? []).map((a) => fingerprintOf(asset.id, { ...it, ruleFamily: a }))]);
    const existing = await tx.select().from(PulseFindings).where(inArray(PulseFindings.fingerprint, candidates.flat())).for("update");
    const known = new Map(existing.map((e) => [e.fingerprint, e]));
    items.forEach((it, i) => {
      const fp = candidates[i].find((c) => known.has(c)) ?? candidates[i][0];
      byFp.set(fp, [...(byFp.get(fp) ?? []), it]);
    });
    const now = new Date();
    for (const [fp, group] of byFp) {
      const it = group[0];
      const c = clean(it);
      const ex = known.get(fp);
      const worst = group.map((g) => g.toolSeverity).sort((a, b) => ["critical", "high", "medium", "low"].indexOf(a) - ["critical", "high", "medium", "low"].indexOf(b))[0];
      const sev = args.fixedSeverity ?? computeSeverity({ kind: it.kind, tool: worst, criticality: asset.criticality, exposure: asset.exposure, unreachable: it.unreachable, exploited: it.exploited });
      let findingId: string;
      if (!ex) {
        const [row] = await tx
          .insert(PulseFindings)
          .values({
            fingerprint: fp, assetId: asset.id, title: c.title, kind: it.kind, ruleFamily: it.ruleFamily, cve: it.cve ?? [], cwe: it.cwe ?? [], location: c.location, evidence: c.evidence,
            secretHash: it.secretHash ?? null, severityTool: worst, severity: sev.severity, severityReason: sev.reason, ownerId: args.ownerId ?? asset.ownerId, dueAt: dueFrom(sla, sev.severity, now),
            impact: c.impact, fix: c.fix, createdBy: args.actorId ?? null,
          })
          .returning();
        findingId = row.id;
        await addEvent(tx, row.id, args.actorId ?? null, "opened", `Found by ${[...new Set(group.map((g) => g.tool))].join(" and ")}`);
        out.created++;
        if (it.kind === "secret" || sev.severity === "critical") out.fresh.push({ id: row.id, title: row.title, severity: sev.severity });
      } else {
        findingId = ex.id;
        if (ex.status === "false_positive") {
          out.suppressed++;
          out.seen.push(ex.id);
          continue;
        }
        const patch: Partial<typeof PulseFindings.$inferInsert> = { lastSeenAt: now, updatedAt: now };
        if (ex.status === "closed") {
          Object.assign(patch, { status: "open", closedAt: null, regressions: ex.regressions + 1, severity: sev.severity, severityReason: sev.reason, dueAt: dueFrom(sla, sev.severity, now), escalatedAt: null, remindedOn: null });
          await addEvent(tx, ex.id, null, "reopen", `Came back after being closed (regression ${ex.regressions + 1}): found by ${it.tool}`);
          out.reopened++;
          if (it.kind === "secret" || sev.severity === "critical") out.fresh.push({ id: ex.id, title: ex.title, severity: sev.severity });
        } else if (ex.status === "fixed_pending_verify") {
          Object.assign(patch, { status: "open" });
          await addEvent(tx, ex.id, null, "verify", `Verify scan by ${it.tool}: still present, so it is open again`);
          out.updated++;
        } else out.updated++;
        await tx.update(PulseFindings).set(patch).where(eq(PulseFindings.id, ex.id));
      }
      for (const g of group) {
        await tx
          .insert(PulseFindingSources)
          .values({ findingId, tool: g.tool, ruleId: g.ruleId.slice(0, 200), toolSeverity: g.toolSeverity, scanRunId: args.scanRunId ?? null })
          .onConflictDoUpdate({ target: [PulseFindingSources.findingId, PulseFindingSources.tool, PulseFindingSources.ruleId], set: { lastSeenAt: now, toolSeverity: g.toolSeverity, scanRunId: args.scanRunId ?? null } });
      }
      out.seen.push(findingId);
    }
  });
  if (out.fresh.length) {
    const rows = await db().select({ id: PulseFindings.id, refNo: PulseFindings.refNo, title: PulseFindings.title, severity: PulseFindings.severity, kind: PulseFindings.kind }).from(PulseFindings).where(inArray(PulseFindings.id, out.fresh.map((f) => f.id)));
    for (const r of rows) {
      const a: AlertableFinding = { id: r.id, refNo: r.refNo, title: r.title, severity: r.severity, assetName: asset.name };
      await (r.kind === "secret" ? raiseSecretAlert(a) : raiseCriticalAlert(a));
    }
  }
  return out;
}

/**
 * After a COMPLETE run of `tools` on an asset: anything those tools used to report and no longer do is fixed.
 * A finding only closes when every tool that reported it was part of the run (a second tool still seeing it keeps it open),
 * and a secret stays open until it has been rotated, even when it is gone from the code (SR-VF-4).
 */
export async function closeAbsent(args: { asset: AssetRow; tools: string[]; seen: string[]; label: string }): Promise<number> {
  const { asset, tools, seen } = args;
  if (!tools.length) return 0;
  const rows = await db()
    .select({ id: PulseFindings.id, refNo: PulseFindings.refNo, status: PulseFindings.status, kind: PulseFindings.kind, rotatedAt: PulseFindings.rotatedAt, firstSeenAt: PulseFindings.firstSeenAt, dueAt: PulseFindings.dueAt, title: PulseFindings.title, severity: PulseFindings.severity })
    .from(PulseFindings)
    .where(
      and(
        eq(PulseFindings.assetId, asset.id),
        inArray(PulseFindings.status, [...OPEN_STATUSES]),
        seen.length ? notInArray(PulseFindings.id, seen) : undefined,
        sql`EXISTS (SELECT 1 FROM pulse.finding_sources s WHERE s.finding_id = ${PulseFindings.id} AND s.tool IN (${sql.join(tools.map((t) => sql`${t}`), sql`, `)}))`,
        sql`NOT EXISTS (SELECT 1 FROM pulse.finding_sources s WHERE s.finding_id = ${PulseFindings.id} AND s.tool NOT IN (${sql.join(tools.map((t) => sql`${t}`), sql`, `)}))`,
      ),
    );
  let closed = 0;
  for (const r of rows) {
    if (r.kind === "secret" && !r.rotatedAt) continue;
    const now = new Date();
    const days = Math.max(1, Math.round((now.getTime() - r.firstSeenAt.getTime()) / DAY_MS));
    await db().transaction(async (tx) => {
      await tx.update(PulseFindings).set({ status: "closed", closedAt: now, updatedAt: now }).where(eq(PulseFindings.id, r.id));
      await addEvent(tx, r.id, null, "verify", `${args.label}: no longer found. Closed in ${days} day${days > 1 ? "s" : ""}${now <= r.dueAt ? ", within the deadline" : ", after the deadline"}`);
    });
    await clearFindingAlerts(r.id, "No longer found by the scan");
    closed++;
  }
  return closed;
}
