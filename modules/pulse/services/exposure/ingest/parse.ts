/** Turns an uploaded report into normalised findings. The report's size and shape are checked before anything is stored. */
import { ApiError } from "@/shared/types";
import type { FindingKind } from "../common";
import type { NormalizedFinding } from "../upsert";
import { parseNpmAudit, parseOsv } from "./deps";
import { parseGeneric } from "./generic";
import { parseSarif } from "./sarif";

/** The `:tool` in `/ingest/:tool`. */
export const INGEST_TOOLS = ["sarif", "semgrep", "codeql", "trivy", "gitleaks", "zizmor", "osv", "npm-audit", "generic"] as const;
export type IngestTool = (typeof INGEST_TOOLS)[number];

const SARIF_HINT: Partial<Record<IngestTool, FindingKind>> = { semgrep: "code", codeql: "code", gitleaks: "secret", zizmor: "config" };

const NAME: Partial<Record<IngestTool, string>> = { "npm-audit": "npm audit", osv: "OSV-Scanner" };

export function parseReport(tool: IngestTool, body: unknown): { items: NormalizedFinding[]; skipped: number; tools: string[] } {
  const r = parseRaw(tool, body);
  return { ...r, tools: "tools" in r ? (r as { tools: string[] }).tools : [...new Set([NAME[tool] ?? "", ...r.items.map((i) => i.tool)].filter(Boolean))] };
}

function parseRaw(tool: IngestTool, body: unknown): { items: NormalizedFinding[]; skipped: number; tools?: string[] } {
  if (!body || typeof body !== "object") throw new ApiError("The report is empty or not JSON.", 400);
  if (tool === "npm-audit") return parseNpmAudit(body);
  if (tool === "osv") return parseOsv(body);
  if (tool === "generic") return parseGeneric(body);
  if (!Array.isArray((body as { runs?: unknown }).runs)) throw new ApiError("That does not look like a SARIF 2.1 report (it has no \"runs\").", 400);
  return parseSarif(body, SARIF_HINT[tool] ?? null);
}
