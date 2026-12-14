/** Findings as CSV for audits and donors. Cells that a spreadsheet would run as a formula are neutralised. */
import type { Viewer } from "./common";
import { listFindings, type ListFilter } from "./findings";

const cell = (v: unknown): string => {
  let s = Array.isArray(v) ? v.join("; ") : String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function findingsCsv(v: Viewer, filter: ListFilter): Promise<{ csv: string; rows: number }> {
  const rows = await listFindings(v, { ...filter, limit: 5000 });
  const head = ["Ref", "Title", "Severity", "Status", "Kind", "Asset", "Where", "Owner", "Fix by", "First seen", "Last seen", "Found by", "CVE", "CWE", "Regressions", "GitHub issue", "Pull request"];
  const lines = rows.map((f) => [f.ref, f.title, f.severity, f.status, f.kind, f.asset, f.location, f.ownerName, f.dueAt.slice(0, 10), f.firstSeen.slice(0, 10), f.lastSeen.slice(0, 10), f.sources, f.cve, f.cwe, f.regressions, f.issueUrl ?? "", f.prUrl ?? ""].map(cell).join(","));
  return { csv: `﻿${[head.join(","), ...lines].join("\r\n")}\r\n`, rows: rows.length };
}
