/** Receiving a report from a pipeline: authenticate, parse as hostile input, merge into findings, record the run. */
import { eq } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { PulseAssets, PulseIngestSources, PulseScanRuns } from "../../../db/schema/exposure";
import { audit, db } from "../common";
import { tellNewFindings } from "../notify";
import { closeAbsent, upsertFindings } from "../upsert";
import { parseReport, type IngestTool } from "./parse";
import { authenticateToken } from "./tokens";

export interface IngestOptions {
  commit?: string;
  /** The report covers everything the tools check on this repo (a scan of the main branch), so what is missing is fixed. */
  full: boolean;
  trigger: "push" | "pr" | "schedule" | "manual";
}

export async function ingest(authHeader: string | undefined, tool: IngestTool, body: unknown, opts: IngestOptions) {
  const { s, a } = await authenticateToken(authHeader);
  const [run] = await db().insert(PulseScanRuns).values({ assetId: a.id, source: `ingest:${tool}`, trigger: opts.trigger === "manual" ? "manual" : opts.trigger, commitSha: opts.commit?.slice(0, 64) ?? null, ingestSourceId: s.id }).returning();
  const fail = async (message: string, status: number): Promise<never> => {
    await db().update(PulseScanRuns).set({ status: "failed", finishedAt: new Date(), detail: message }).where(eq(PulseScanRuns.id, run.id));
    await db().update(PulseIngestSources).set({ lastUsedAt: new Date(), lastTool: tool, lastStatus: "rejected" }).where(eq(PulseIngestSources.id, s.id));
    throw new ApiError(message, status);
  };
  let parsed;
  try {
    parsed = parseReport(tool, body);
  } catch (e) {
    return fail(e instanceof ApiError ? e.message : "The report could not be read.", e instanceof ApiError ? e.statusCode : 400);
  }
  const up = await upsertFindings({ asset: a, items: parsed.items, scanRunId: run.id });
  await tellNewFindings(a.ownerId, a.name, up.created, up.fresh[0]?.severity ?? "medium", run.id);
  const closed = opts.full && opts.trigger !== "pr" ? await closeAbsent({ asset: a, tools: parsed.tools, seen: up.seen, label: `Scan by ${parsed.tools.join(" and ")}` }) : 0;
  const counts = { received: parsed.items.length, created: up.created, updated: up.updated, reopened: up.reopened, suppressed: up.suppressed, closed, skipped: parsed.skipped };
  await db().update(PulseScanRuns).set({ status: "ok", finishedAt: new Date(), counts }).where(eq(PulseScanRuns.id, run.id));
  await db().update(PulseIngestSources).set({ lastUsedAt: new Date(), lastTool: tool, lastStatus: "ok" }).where(eq(PulseIngestSources.id, s.id));
  await db().update(PulseAssets).set({ lastScanAt: new Date() }).where(eq(PulseAssets.id, a.id));
  await audit(db(), { system: true }, "ingest.received", { type: "pulse_asset", id: a.id }, { metadata: { tool, source: s.name, trigger: opts.trigger, ...counts } });
  return { runId: run.id, asset: a.name, ...counts };
}
