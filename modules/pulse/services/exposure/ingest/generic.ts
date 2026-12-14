/** The simple format for anything else: `{ "tool": "My scanner", "findings": [{ "title", "severity", "location", ... }] }`. */
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { FINDING_KINDS } from "../common";
import { normaliseSeverity } from "../severity";
import { sha256 } from "../redact";
import type { NormalizedFinding } from "../upsert";
import { MAX_ITEMS, clip } from "./shared";

const Item = z.object({
  title: z.string().trim().min(3).max(300),
  severity: z.union([z.string(), z.number()]).default("medium"),
  ruleId: z.string().trim().max(200).optional(),
  location: z.string().trim().max(400).default(""),
  kind: z.enum(FINDING_KINDS).optional(),
  cve: z.array(z.string().max(40)).max(20).default([]),
  cwe: z.array(z.string().max(20)).max(10).default([]),
  evidence: z.string().max(2000).optional(),
  impact: z.string().max(2000).optional(),
  fix: z.string().max(2000).optional(),
});
const Body = z.object({ tool: z.string().trim().min(2).max(40).default("Custom scanner"), findings: z.array(z.unknown()).max(MAX_ITEMS) });

export function parseGeneric(body: unknown): { items: NormalizedFinding[]; skipped: number } {
  const parsed = Body.safeParse(body);
  if (!parsed.success) throw new ApiError('Send {"tool": "name", "findings": [{"title", "severity", "location"}]}.', 400);
  const items: NormalizedFinding[] = [];
  let skipped = 0;
  for (const raw of parsed.data.findings) {
    const r = Item.safeParse(raw);
    if (!r.success) {
      skipped++;
      continue;
    }
    const x = r.data;
    const kind = x.kind === "manual" ? "config" : (x.kind ?? "config");
    const ruleId = x.ruleId ?? x.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 80);
    items.push({
      tool: parsed.data.tool, ruleId, toolSeverity: normaliseSeverity(x.severity), kind, ruleFamily: `${kind}:${ruleId.toLowerCase()}`, locationKey: x.location || "-", location: x.location,
      title: clip(x.title, 200), cve: x.cve, cwe: x.cwe, evidence: kind === "secret" ? null : x.evidence, secretHash: kind === "secret" ? sha256(`${ruleId}|${x.location}`) : null, impact: x.impact, fix: x.fix,
    });
  }
  return { items, skipped };
}
