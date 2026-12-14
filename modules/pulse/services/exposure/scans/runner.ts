/**
 * Runs the built-in scans on a proven asset. The runner refuses anything not proven (guardrail 06 §2), records each run,
 * and turns what it measured into findings through the same path as every other source. A check that could not run
 * (the site was down) never closes findings: only a check that completed and found nothing does.
 */
import { eq } from "drizzle-orm";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import { PulseAssets, PulseScanRuns } from "../../../db/schema/exposure";
import type { AssetRow } from "../assets";
import { audit, db, type Caller } from "../common";
import { requireProven } from "../ownership";
import { resolvePublic } from "../netsafe";
import { tellNewFindings } from "../notify";
import { closeAbsent, fingerprintOf, upsertFindings, type NormalizedFinding } from "../upsert";
import { checkEmail } from "./email";
import { checkHeaders } from "./headers";
import { checkPaths } from "./paths";
import { checkTls } from "./tls";

export type Trigger = "schedule" | "manual" | "verify";
type Group = "tls" | "headers" | "paths" | "email";
const TOOL_OF: Record<Group, string> = { tls: "Pulse TLS check", headers: "Pulse headers check", paths: "Pulse exposed-files check", email: "Pulse email check" };
/** The group a finding's rule family belongs to (for re-checking one finding). */
export function groupOf(ruleFamily: string): Group | null {
  if (ruleFamily.startsWith("web:tls")) return "tls";
  if (ruleFamily.startsWith("web:path:")) return "paths";
  if (ruleFamily.startsWith("web:")) return "headers";
  if (ruleFamily.startsWith("email:")) return "email";
  return null;
}

function groupsFor(a: AssetRow): Group[] {
  if (a.type === "domain") return ["tls", "headers", "paths", "email"];
  if (a.type === "app" || a.type === "host") return ["tls", "headers", "paths"];
  return [];
}

async function runGroup(g: Group, a: AssetRow): Promise<NormalizedFinding[]> {
  if (g === "tls") return checkTls(a.name);
  if (g === "headers") return checkHeaders(a.name);
  if (g === "paths") return checkPaths(a.name);
  return checkEmail(a.name, a.tags);
}

export interface ScanOutcome {
  runId: string;
  completed: Group[];
  failed: { group: Group; error: string }[];
  found: number;
  created: number;
  closed: number;
  /** Fingerprints of what the run found (the verify step looks one up). */
  fingerprints: Set<string>;
}

/** Runs the groups on an asset. `only` limits it to some groups (re-checking one finding). */
export async function runBuiltinScan(asset: AssetRow, opts: { trigger: Trigger; caller?: Caller; only?: Group[]; closeFound?: boolean }): Promise<ScanOutcome> {
  const who = opts.caller ?? { system: true as const };
  const [run] = await db().insert(PulseScanRuns).values({ assetId: asset.id, source: "builtin", trigger: opts.trigger, requestedBy: opts.caller?.actor.constituentId ?? null }).returning();
  try {
    requireProven(asset);
    await resolvePublic(asset.name);
  } catch (e) {
    await db().update(PulseScanRuns).set({ status: "refused", finishedAt: new Date(), detail: (e as Error).message }).where(eq(PulseScanRuns.id, run.id));
    await audit(db(), who, "scan.refused", { type: "pulse_asset", id: asset.id }, { metadata: { name: asset.name, trigger: opts.trigger }, reason: (e as Error).message });
    throw e;
  }
  const groups = (opts.only ?? groupsFor(asset)).filter((g) => groupsFor(asset).includes(g));
  if (!groups.length) throw new ApiError("Nothing to scan on this kind of asset.", 422);
  const out: ScanOutcome = { runId: run.id, completed: [], failed: [], found: 0, created: 0, closed: 0, fingerprints: new Set() };
  const seenIds: string[] = [];
  const items: NormalizedFinding[] = [];
  for (const g of groups) {
    try {
      items.push(...(await runGroup(g, asset)));
      out.completed.push(g);
    } catch (e) {
      out.failed.push({ group: g, error: (e as Error).message });
      logger.warn({ asset: asset.name, group: g, err: (e as Error).message }, "Pulse built-in check could not run");
    }
  }
  for (const it of items) out.fingerprints.add(fingerprintOf(asset.id, it));
  const up = await upsertFindings({ asset, items, scanRunId: run.id, actorId: opts.caller?.actor.constituentId ?? null });
  seenIds.push(...up.seen);
  if (opts.trigger === "schedule") await tellNewFindings(asset.ownerId, asset.name, up.created, up.fresh[0]?.severity ?? "medium", run.id);
  out.found = items.length;
  out.created = up.created;
  if (opts.closeFound !== false && out.completed.length) out.closed = await closeAbsent({ asset, tools: out.completed.map((g) => TOOL_OF[g]), seen: seenIds, label: "Pulse scan" });
  const status = out.completed.length ? "ok" : "failed";
  await db().update(PulseScanRuns).set({ status, finishedAt: new Date(), counts: { found: out.found, created: up.created, reopened: up.reopened, closed: out.closed, failed: out.failed.length }, detail: out.failed.map((f) => `${f.group}: ${f.error}`).join("; ") || null }).where(eq(PulseScanRuns.id, run.id));
  if (out.completed.length) await db().update(PulseAssets).set({ lastScanAt: new Date() }).where(eq(PulseAssets.id, asset.id));
  await audit(db(), who, "scan.completed", { type: "pulse_asset", id: asset.id }, { metadata: { name: asset.name, trigger: opts.trigger, ...out.failed.length ? { failed: out.failed.length } : {}, found: out.found, closed: out.closed } });
  return out;
}
