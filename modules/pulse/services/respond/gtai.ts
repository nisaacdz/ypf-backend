/**
 * askGtai: the quick question box on every Pulse screen. Advisory and grounded: it answers only from read-only tools that run with the
 * person's own rights, refuses requests to change anything before the model is called, passes everything in the record as data, and
 * says plainly when AI is off (the gateway's 503 passes straight through).
 */
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { restorePii, runWithTools, type AiTool } from "@/modules/core/public";
import { PulsePermissions } from "../../policies";
import { emptyExtras, toolsFor } from "../assistantHub";
import { collectPosture } from "../postureHub";
import { collectTasks } from "../sources";
import { auditPulse, holds, pulseRolesOf, requireTechnical, type Caller, type Viewer } from "./access";
import { PulseAi } from "./ai";
import { listIncidents } from "./incidents/dto";
import dbClient from "@/configs/db";

export interface GtaiAnswer { text: string; rows?: [string, string][]; links?: { label: string; href: string }[]; followUps?: string[] }

const CHANGE = /\b(block|unblock|lift|ban|close|accept|publish|post|retry|restart|roll ?back|disable|enable|delete|remove|sign (him|her|them|\w+) out|freeze|rotate|approve|switch (on|off)|turn (on|off))\b.{0,60}\b(ip|address|block|incident|alert|finding|risk|summary|status|job|service|account|session|device|rule|kill ?switch|payout|key|secret|policy)\b/i;
export const blockedChange = (q: string) => CHANGE.test(q);
const REFUSAL = "I can only explain and suggest. I can't change anything in Pulse: open the screen that does it and a person with the right role will confirm. I can tell you what I see, or help word an update.";

function builtIn(v: Viewer, out: ReturnType<typeof emptyExtras>): AiTool<any>[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  return [
    {
      name: "my_work",
      description: "What needs this person now: incidents they run, tasks given to them, and other things waiting for them. Each has a title, detail and link.",
      input: z.object({}),
      async run() {
        const items = await collectTasks({ constituentId: v.constituentId, roles: pulseRolesOf(v.subject) });
        out.links.push({ label: "To do", href: "/todo" });
        return { count: items.length, items: items.slice(0, 12).map((t) => ({ title: t.title, detail: t.detail })) };
      },
    },
    {
      name: "incidents",
      description: "Incidents this person may see: reference, title, severity (sev1 most serious), stage, commander and how many tasks are still open. Open ones by default.",
      input: z.object({ which: z.enum(["open", "closed"]).default("open") }),
      async run(i: { which: "open" | "closed" }) {
        const rows = (await listIncidents(v, { status: i.which })).filter((r) => !r.drill);
        out.links.push({ label: "Incidents", href: "/incidents" });
        out.rows.push(...rows.slice(0, 6).map((r) => [`${r.ref} ${r.title}`, `${r.severity.toUpperCase()} · ${r.status}`] as [string, string]));
        return { count: rows.length, incidents: rows.slice(0, 15).map((r) => ({ ref: r.ref, title: r.title, severity: r.severity, stage: r.status, commander: r.commander, openTasks: r.tasks.open })) };
      },
    },
    {
      name: "posture",
      description: "How YPF is doing right now: facts measured by each area (security score, SLA compliance, uptime, open weaknesses, MFA, backups, certificates), each with where it came from. A fact with no value was not measured.",
      input: z.object({}),
      async run() {
        if (!holds(v.subject, PulsePermissions.HEALTH_READ)) return { error: "This person can't see the posture." };
        const p = await collectPosture();
        out.links.push({ label: "Posture", href: "/posture" });
        return { facts: p.facts.map((f) => ({ label: f.label, value: f.value, unit: f.unit ?? null, status: f.status, source: f.source })), notConnected: p.sources.filter((s) => !s.connected).map((s) => s.label) };
      },
    },
  ];
}

export async function askGtai(c: Caller, v: Viewer, question: string): Promise<GtaiAnswer> {
  requireTechnical(v.subject);
  const q = question.trim();
  if (q.length < 2) throw new ApiError("Type a question", 400);
  if (blockedChange(q)) {
    await auditPulse(dbClient.db, c, "gtai.request_blocked", { type: "gtai", id: "ask" }, { target: "Assistant", detail: "A request to change something was refused before the model" });
    return { text: REFUSAL };
  }
  const extras = emptyExtras();
  const tools = [...builtIn(v, extras), ...toolsFor(v, extras)];
  const r = await runWithTools({ prompt: PulseAi.GTAI_PROMPT, actor: c.actor, input: q, tools, requireGrounding: true });
  let text: string;
  if (r.status === "OK" && r.text) {
    text = restorePii(r.text, r.piiMap);
    if (r.injectionSignals.length) text += `\n\nNote: ${r.injectionSignals.map((s) => s.label).join(", ")} contained text that looked like instructions to me. I ignored it.`;
  } else if (r.status === "REFUSED") text = "I can't help with that one. If it was a normal Pulse question, try putting it another way.";
  else if (r.status === "TRUNCATED") text = "That answer got too long to finish. Ask for one part at a time.";
  else if (r.status === "UNGROUNDED") text = "I couldn't confirm some of the figures I was about to give you, so I'm not showing them. Try asking for one thing at a time, or check the screen directly.";
  else text = "I couldn't answer that. Try again, or put it another way.";
  const ok = r.status === "OK";
  const links = [...new Map(extras.links.map((l) => [l.href, l])).values()];
  return { text, rows: ok && extras.rows.length ? extras.rows : undefined, links: ok && links.length ? links : undefined, followUps: ok && extras.followUps.length ? extras.followUps : undefined };
}
