/**
 * The board summary: read (the board and the UMS super admin see published months only; the team also sees this month's draft),
 * draft (numbers recomputed, words from code or GTAI), and publish (the lead, once per month; afterwards the database refuses changes).
 */
import { desc, eq, isNotNull } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { CoreRoles, activeRoleHolders } from "@/modules/core/public";
import { PulseBoardSummaries } from "../../../db/schema";
import { PulsePermissions, PulseRoles } from "../../../policies";
import { auditPulse, holds, isTechnical, namesOf, type Caller, type Viewer } from "../access";
import { notifyPerson } from "../notify";
import { draftText } from "./draft";
import { metricsFor, monthLabel, monthNow, type SummaryMetrics } from "./metrics";

type Row = typeof PulseBoardSummaries.$inferSelect;
export interface SummaryDto {
  month: string; riskLevel: Row["riskLevel"]; metrics: Record<string, unknown>; text: string; publishedBy: string | null; publishedByName: string | null; publishedAt: string | null;
  aiDrafted: boolean; draft: boolean; metricSources: Record<string, string>; notMeasured: string[]; riskBasis: string | null; aiNote?: string | null;
}

const asDto = (r: Row, names: Record<string, string>): SummaryDto => {
  const extra = (r.metrics as { _sources?: Record<string, string>; _notMeasured?: string[]; _basis?: string }) ?? {};
  const { _sources, _notMeasured, _basis, ...metrics } = extra as Record<string, unknown>;
  return {
    month: r.month, riskLevel: r.riskLevel as Row["riskLevel"], metrics, text: r.text, publishedBy: r.publishedBy, publishedByName: r.publishedBy ? (names[r.publishedBy] ?? "Someone") : null,
    publishedAt: r.publishedAt?.toISOString() ?? null, aiDrafted: r.aiDrafted, draft: !r.publishedAt, metricSources: (_sources as Record<string, string>) ?? {}, notMeasured: (_notMeasured as string[]) ?? [], riskBasis: (_basis as string) ?? null,
  };
};
const pack = (m: SummaryMetrics) => ({ ...m.metrics, _sources: m.sources, _notMeasured: m.notMeasured, _basis: m.riskBasis });

export function requireSummaryRead(v: Viewer): void {
  if (!holds(v.subject, PulsePermissions.SUMMARY_READ)) throw new ApiError("You don't have access to the board summary.", 403, "FORBIDDEN");
}

/** Published months, newest first, and (for the technical team) this month's draft: stored if someone saved one, else worked out now. */
export async function listSummaries(v: Viewer): Promise<{ list: SummaryDto[]; current: SummaryDto | null }> {
  requireSummaryRead(v);
  const rows = await dbClient.db.select().from(PulseBoardSummaries).where(isNotNull(PulseBoardSummaries.publishedAt)).orderBy(desc(PulseBoardSummaries.month)).limit(24);
  const month = monthNow();
  const published = rows.find((r) => r.month === month);
  const names = await namesOf(rows.map((r) => r.publishedBy));
  const list = rows.map((r) => asDto(r, names));
  if (published) return { list, current: asDto(published, names) };
  if (!isTechnical(v.subject)) return { list, current: null };
  const [stored] = await dbClient.db.select().from(PulseBoardSummaries).where(eq(PulseBoardSummaries.month, month));
  if (stored) return { list, current: asDto(stored, names) };
  const m = await metricsFor(month);
  const { text, aiDrafted } = await draftText({ type: "USER", constituentId: v.constituentId } as never, m, false);
  return { list, current: { month, riskLevel: m.riskLevel, metrics: m.metrics, text, publishedBy: null, publishedByName: null, publishedAt: null, aiDrafted, draft: true, metricSources: m.sources, notMeasured: m.notMeasured, riskBasis: m.riskBasis } };
}

function checkMonth(month: string): void {
  const now = new Date();
  const prev = monthNow(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)));
  if (month !== monthNow() && month !== prev) throw new ApiError("Only this month's or last month's summary can be drafted or published.", 422);
}

/** Works the numbers out again and writes the words (code, or GTAI when asked). Saves it as this month's draft; a published month can't be redrafted. */
export async function draftSummary(c: Caller, v: Viewer, month: string, useAi: boolean): Promise<SummaryDto> {
  if (!holds(v.subject, PulsePermissions.SUMMARY_PUBLISH) && !isTechnical(v.subject)) throw new ApiError("Drafting the summary is for the technical team.", 403, "FORBIDDEN");
  checkMonth(month);
  const [existing] = await dbClient.db.select().from(PulseBoardSummaries).where(eq(PulseBoardSummaries.month, month));
  if (existing?.publishedAt) throw new ApiError(`${monthLabel(month)} is already published and can't be changed.`, 409, "SUMMARY_PUBLISHED");
  const m = await metricsFor(month);
  const d = await draftText(c.actor, m, useAi);
  const values = { month, metrics: pack(m), riskLevel: m.riskLevel, text: d.text, aiDrafted: d.aiDrafted, draftedAt: new Date() };
  const [row] = await dbClient.db.insert(PulseBoardSummaries).values(values).onConflictDoUpdate({ target: PulseBoardSummaries.month, set: values }).returning();
  await auditPulse(dbClient.db, c, "summary.drafted", { type: "board_summary", id: month }, { target: monthLabel(month), detail: d.aiDrafted ? "Wording by GTAI" : "Wording from the numbers" });
  return { ...asDto(row, {}), aiNote: d.aiNote };
}

export async function publishSummary(c: Caller, v: Viewer, month: string, text: string): Promise<SummaryDto> {
  if (!holds(v.subject, PulsePermissions.SUMMARY_PUBLISH)) throw new ApiError("Only the lead publishes the board summary.", 403, "FORBIDDEN");
  checkMonth(month);
  const clean = text.trim();
  if (clean.length < 80) throw new ApiError("The summary is too short for the board.", 422);
  const [existing] = await dbClient.db.select().from(PulseBoardSummaries).where(eq(PulseBoardSummaries.month, month));
  if (existing?.publishedAt) throw new ApiError(`${monthLabel(month)} is already published.`, 409, "SUMMARY_PUBLISHED");
  const m = await metricsFor(month);
  const now = new Date();
  const values = { month, metrics: pack(m), riskLevel: m.riskLevel, text: clean, aiDrafted: existing?.aiDrafted ?? false, publishedBy: c.constituentId, publishedAt: now };
  const row = await dbClient.db.transaction(async (tx) => {
    const [r] = await tx.insert(PulseBoardSummaries).values(values).onConflictDoUpdate({ target: PulseBoardSummaries.month, set: values }).returning();
    await auditPulse(tx, c, "summary.published", { type: "board_summary", id: month }, { target: monthLabel(month), detail: `Risk level ${m.riskLevel}` });
    return r;
  });
  const people = new Set<string>([...(await activeRoleHolders(PulseRoles.BOARD_VIEWER)), ...(await activeRoleHolders(CoreRoles.BOARD_MEMBER))]);
  people.delete(c.constituentId);
  for (const id of people) await notifyPerson(id, { title: `YPF Pulse summary for ${monthLabel(month)}`, body: `Risk level: ${m.riskLevel}`, href: "/summary", tone: "info", kind: "summary", dedupeKey: `summary:${month}` });
  return asDto(row, { [c.constituentId]: "You" });
}
