/**
 * The summary's words. A plain draft is written by code from the numbers (always available, always true). GTAI can reword it in
 * a calmer, plainer voice; its answer is used only if every number in it appears in the plain draft, otherwise the plain draft stands.
 * A person edits and publishes either way.
 */
import { ApiError } from "@/shared/types";
import { generate, restorePii, type Actor } from "@/modules/core/public";
import { PulseAi } from "../ai";
import { incidentStats } from "../incidents/posture";
import { monthLabel, monthRange, type SummaryMetrics } from "./metrics";

const num = (v: number | string) => (typeof v === "number" ? v.toLocaleString("en-GB") : v);
const known = (v: number | string | undefined): v is number | string => v !== undefined && v !== "Not measured";

export async function plainDraft(m: SummaryMetrics): Promise<string> {
  const x = m.metrics;
  const inc = await incidentStats(...monthRange(m.month));
  const P: string[] = [];
  P.push(
    known(x.uptime)
      ? `YPF's systems were up ${x.uptime} of the time over the last 30 days${known(x.outages) ? `, with ${num(x.outages)} outage${x.outages === 1 ? "" : "s"}` : ""}.`
      : "We can't yet say how reliable YPF's systems were: uptime isn't being measured.",
  );
  if (known(x.criticalOpen) && known(x.highOpen)) {
    P.push(`${num(x.criticalOpen)} critical and ${num(x.highOpen)} high-risk weaknesses are open${known(x.onTime) ? `; ${x.onTime} of weaknesses have been fixed within their deadline` : ""}. Overall risk level: **${m.riskLevel}**.`);
  } else P.push(`Overall risk level: **${m.riskLevel}**. ${m.riskBasis}`);
  P.push(
    inc.opened
      ? `${inc.opened} incident${inc.opened === 1 ? " was" : "s were"} opened in ${monthLabel(m.month)}, ${inc.serious} of them serious${inc.mttrH !== null ? `, and on average it took ${inc.mttrH} hours to recover` : ""}.`
      : `No incidents were opened in ${monthLabel(m.month)}.`,
  );
  const protect = [known(x.blocked) ? `${num(x.blocked)} automated attack attempts were blocked` : null, known(x.devices) ? `${x.devices} of staff devices used for YPF work pass their security check` : null, known(x.mfa) ? `${x.mfa} of staff accounts use two-step sign-in` : null].filter(Boolean);
  if (protect.length) P.push(`${protect.join("; ")}.`);
  if (m.notMeasured.length) P.push(`Not yet measured: ${m.notMeasured.join(", ").toLowerCase()}. The numbers above are only those Pulse really measured.`);
  return `${monthLabel(m.month)}\n\n${P.join("\n\n")}`;
}

const numbersIn = (t: string) => new Set((t.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((s) => s.replace(/,/g, "")));

export interface Drafted { text: string; aiDrafted: boolean; aiNote: string | null }

/** `useAi`: ask GTAI to reword. An AI that is off or unreliable never blocks the summary: the plain draft is returned with the reason. */
export async function draftText(actor: Actor, m: SummaryMetrics, useAi: boolean): Promise<Drafted> {
  const plain = await plainDraft(m);
  if (!useAi) return { text: plain, aiDrafted: false, aiNote: null };
  try {
    const r = await generate<{ text: string }>({ prompt: PulseAi.BOARD_SUMMARY_PROMPT, actor, input: "Rewrite the plain draft for the board.", documents: [{ label: "Measured facts and plain draft", content: `Plain draft:\n${plain}\n\nRisk level: ${m.riskLevel}. ${m.riskBasis}` }] });
    if (r.status !== "OK" || !r.data) return { text: plain, aiDrafted: false, aiNote: "GTAI couldn't reword it this time, so this is the plain draft." };
    const text = restorePii(r.data.text, r.piiMap).trim();
    const allowed = numbersIn(plain);
    const extra = [...numbersIn(text)].filter((n) => !allowed.has(n));
    if (extra.length) return { text: plain, aiDrafted: false, aiNote: `GTAI's wording used a number that isn't in the data (${extra.slice(0, 3).join(", ")}), so it was dropped. This is the plain draft.` };
    return { text, aiDrafted: true, aiNote: null };
  } catch (e) {
    if (e instanceof ApiError && e.statusCode >= 500) return { text: plain, aiDrafted: false, aiNote: e.statusCode === 503 ? "GTAI isn't available right now, so this is the plain draft." : "GTAI couldn't be reached, so this is the plain draft." };
    if (e instanceof ApiError && (e.statusCode === 403 || e.statusCode === 429)) return { text: plain, aiDrafted: false, aiNote: `${e.message} This is the plain draft.` };
    throw e;
  }
}
