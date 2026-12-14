/**
 * What the exposure area gives the other Pulse areas through their hubs: the manual-finding sink (incident follow-ups, disclosures),
 * facts for the posture page and board summary, global search, the "needs you" list and read-only assistant tools.
 */
import { and, desc, eq, ilike, inArray, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { activeRoleHolders } from "@/modules/core/public";
import { PulsePermissions, PulseRoles } from "../../policies";
import { PulseAssets, PulseFindings } from "../../db/schema/exposure";
import { registerAssistantTools } from "../assistantHub";
import { registerManualFindingSink } from "../findingHub";
import { registerPostureSource, type PostureFact } from "../postureHub";
import { holds, type Viewer as PulseViewer } from "../respond/access";
import { registerSearchSource } from "../searchHub";
import { registerTaskSource } from "../sources";
import { createAsset } from "./assets";
import { db, refOf, type Viewer } from "./common";
import { listFindings, visibleTo } from "./findings";
import { addManualFinding } from "./manual";
import { getPosture } from "./posture";

const GENERAL = "General (no specific asset)";

/** Findings that are not about one system (an incident follow-up) live on one internal asset, owned by the lead. */
async function generalAssetId(): Promise<string> {
  const [a] = await db().select({ id: PulseAssets.id }).from(PulseAssets).where(and(eq(PulseAssets.type, "cloud"), sql`lower(${PulseAssets.name}) = lower(${GENERAL})`));
  if (a) return a.id;
  const [lead] = await activeRoleHolders(PulseRoles.LEAD);
  if (!lead) throw new Error("There is no security lead to own this finding yet.");
  const row = await createAsset({ actor: { type: "USER", constituentId: lead } }, { type: "cloud", name: GENERAL, owner: lead, criticality: "high", exposure: "internal", dataHeld: [] });
  return row.id;
}

export const viewerOf = (v: PulseViewer): Viewer => ({ constituentId: v.constituentId, all: holds(v.subject, PulsePermissions.FINDINGS_READ_ALL), manage: holds(v.subject, PulsePermissions.FINDINGS_FALSE_POSITIVE) });

const tone = (v: number | null, good: (n: number) => boolean, warn: (n: number) => boolean): PostureFact["status"] => (v === null ? "unknown" : good(v) ? "good" : warn(v) ? "warn" : "bad");

export async function postureFacts(): Promise<PostureFact[]> {
  const p = await getPosture(30);
  const cov = p.coverage.total ? Math.round((p.coverage.scanned / p.coverage.total) * 100) : null;
  return [
    { key: "security_score", label: "Security posture", value: p.coverage.total ? p.score : null, unit: "/100", status: tone(p.coverage.total ? p.score : null, (n) => n >= 85, (n) => n >= 60), detail: p.coverage.total ? p.howItIsWorked : "No assets are registered yet, so there is nothing to score.", href: "/findings" },
    { key: "open_critical", label: "Open critical findings", value: p.open.critical, status: p.open.critical ? "bad" : "good", href: "/findings" },
    { key: "open_high", label: "Open high findings", value: p.open.high, status: p.open.high ? "warn" : "good", href: "/findings" },
    { key: "overdue", label: "Findings past their deadline", value: p.overdue, status: p.overdue ? "bad" : "good", href: "/findings" },
    { key: "sla_compliance", label: "Fixed within the deadline (90 days)", value: p.slaCompliancePct, unit: "%", status: tone(p.slaCompliancePct, (n) => n >= 90, (n) => n >= 70), detail: p.slaCompliancePct === null ? "Nothing has been closed in the last 90 days yet." : undefined },
    { key: "mttr_days", label: "Average days to fix (90 days)", value: p.meanDaysToFix90, unit: "days", status: p.meanDaysToFix90 === null ? "unknown" : "good" },
    { key: "scan_coverage", label: "Assets scanned in the last 7 days", value: cov, unit: "%", status: tone(cov, (n) => n >= 90, (n) => n >= 60), detail: `${p.coverage.scanned} of ${p.coverage.total} proven assets`, href: "/assets" },
  ];
}

export function registerExposureHubs(): void {
  registerManualFindingSink(async (i) => {
    const row = await addManualFinding(null, {
      title: i.title, severity: i.severity, assetId: await generalAssetId(), location: i.location ?? "", impact: i.detail, fix: "See the incident review for what to change.",
      owner: (await activeRoleHolders(PulseRoles.LEAD))[0], source: i.source === "incident_review" ? "Incident review" : "Responsible disclosure", actorId: i.by,
    });
    return { id: row.id, ref: refOf(row.refNo), href: `/findings/${row.id}` };
  });
  registerPostureSource("exposure", { area: "exposure", label: "Exposure scans", facts: postureFacts });
  registerSearchSource("exposure", {
    kind: "finding", permission: [PulsePermissions.FINDINGS_READ, PulsePermissions.FINDINGS_READ_ALL],
    find: async (q, v) => {
      const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const rows = await db().select({ id: PulseFindings.id, refNo: PulseFindings.refNo, title: PulseFindings.title, severity: PulseFindings.severity }).from(PulseFindings).where(and(visibleTo(viewerOf(v)), or(ilike(PulseFindings.title, like), ilike(PulseFindings.location, like), sql`${PulseFindings.cve}::text ILIKE ${like}`))).orderBy(desc(PulseFindings.refNo)).limit(8);
      return rows.map((r) => ({ id: r.id, kind: "finding", title: `${refOf(r.refNo)} ${r.title}`, ref: r.severity, href: `/findings/${r.id}` }));
    },
  });
  registerTaskSource("exposure", async (v) => {
    const lead = v.roles.includes(PulseRoles.LEAD);
    const soon = new Date(Date.now() + 3 * 86_400_000);
    const rows = await db().select().from(PulseFindings).where(and(inArray(PulseFindings.status, ["open", "in_progress"]), or(and(eq(PulseFindings.ownerId, v.constituentId), lt(PulseFindings.dueAt, soon)), lead ? and(ne(sql`coalesce(${PulseFindings.ownerId}, ${v.constituentId})`, v.constituentId), lt(PulseFindings.dueAt, new Date())) : undefined))).limit(50);
    return rows.map((f) => ({ id: `finding-${f.id}`, title: `${refOf(f.refNo)}: ${f.title}`, detail: `${f.severity}${f.dueAt.getTime() < Date.now() ? " · overdue" : ` · due ${f.dueAt.toISOString().slice(0, 10)}`}${f.ownerId === v.constituentId ? "" : " · someone else's"}`, href: `/findings/${f.id}`, at: f.dueAt.toISOString(), kind: "FINDING" }));
  });
  registerAssistantTools("exposure", (v, out) => [
    {
      name: "list_open_findings", description: "Open security findings the person may see, most urgent first (ref, title, severity, deadline, asset).", input: z.object({ mine: z.boolean().optional(), severity: z.enum(["critical", "high", "medium", "low"]).optional() }),
      run: async (i: { mine?: boolean; severity?: "critical" | "high" | "medium" | "low" }) => {
        const rows = (await listFindings(viewerOf(v), { status: "open", mine: i.mine, severity: i.severity, limit: 10 }));
        out.links.push({ label: "All findings", href: "/findings" });
        return rows.map((f) => ({ ref: f.ref, title: f.title, severity: f.severity, status: f.status, dueAt: f.dueAt.slice(0, 10), asset: f.asset }));
      },
    },
  ]);
}
