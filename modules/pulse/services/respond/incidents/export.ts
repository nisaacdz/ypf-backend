/** An incident as a markdown document: the paper trail for the Data Protection Commission, the board or the review meeting. */
import type { IncidentDetail } from "./dto";
import { STAGE_LABEL } from "./dto";

const when = (iso: string | null) => (iso ? iso.slice(0, 16).replace("T", " ") + " UTC" : "not recorded");

export function incidentMarkdown(d: IncidentDetail): { filename: string; markdown: string } {
  const L: string[] = [];
  L.push(`# ${d.ref}: ${d.title}${d.drill ? " (game day)" : ""}`, "");
  L.push(`- **Severity:** ${d.severity.toUpperCase()}`, `- **Status:** ${STAGE_LABEL[d.status]}`, `- **Commander:** ${d.commander ?? "none"}`, `- **Services affected:** ${d.services.join(", ") || "none named"}`, `- **Personal data involved:** ${d.personalData ? "yes" : "no"}`);
  L.push(`- **Started:** ${when(d.startedAt)}`, `- **Opened:** ${when(d.openedAt)}`, `- **Triaged:** ${when(d.triagedAt)}`, `- **Contained:** ${when(d.containedAt)}`, `- **Recovered:** ${when(d.recoveredAt)}`, `- **Closed:** ${when(d.closedAt)}`, "");
  if (d.summary) L.push("## Summary", "", d.summary, "");
  if (d.links.length) L.push("## Linked", "", ...d.links.map((l) => `- ${l.kind.replace("_", " ")}: ${l.label}`), "");
  L.push("## Timeline", "", ...d.events.map((e) => `- ${when(e.at)} (${e.by}) ${e.text}`), "");
  if (d.taskList.length) L.push("## Tasks", "", ...d.taskList.map((t) => `- [${t.done ? "x" : " "}] ${t.title}${t.owner ? ` (${t.owner})` : ""}${t.done && t.doneBy ? `, done by ${t.doneBy} ${when(t.doneAt)}` : ""}${t.needsPin ? " (needs approval PIN)" : ""}`), "");
  if (d.review) {
    L.push(`## Review${d.review.publishedAt ? ` (published ${when(d.review.publishedAt)} by ${d.review.publishedBy})` : " (draft)"}`, "");
    L.push("### What happened", "", d.review.whatHappened, "", "### Impact", "", d.review.impact, "", "### What went well", "", d.review.wentWell, "", "### What to change", "", d.review.toChange, "");
    if (d.review.followUps.length) L.push("### Follow-ups", "", ...d.review.followUps.map((f) => `- ${f.title} (${f.kind}${f.createdRef ? `, ${f.createdRef === "task" ? "task created" : `finding ${f.createdRef}`}` : ""})`), "");
  }
  L.push("---", "Exported from YPF Pulse. Figures and times come from the incident record.");
  return { filename: `${d.ref}.md`, markdown: L.join("\n") };
}
