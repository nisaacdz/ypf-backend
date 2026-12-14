/**
 * The weekly digest: on Monday morning each person on the technical team gets one short note of what is waiting for them and how
 * things stand, from real counts (their needs-you list, open incidents, posture items that need attention). One per person per
 * ISO week, however often the job runs; people can switch it off in Settings → Notifications.
 */
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { systemActor, recordAuditEvent } from "@/modules/core/public";
import { PulseRoles } from "../../policies";
import { collectPosture } from "../postureHub";
import { collectTasks } from "../sources";
import { listIncidents } from "./incidents/dto";
import { getPrefs } from "./inbox";
import { notifyPerson } from "./notify";
import { teamMembers } from "./people";
import { viewerFor } from "./access";

export function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const y = t.getUTCFullYear();
  const w = Math.ceil(((t.getTime() - Date.UTC(y, 0, 1)) / 86_400_000 + 1) / 7);
  return `${y}-W${String(w).padStart(2, "0")}`;
}
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export async function sendWeeklyDigest(now = new Date()): Promise<{ sent: number }> {
  const week = isoWeek(now);
  const [team, posture] = await Promise.all([teamMembers(), collectPosture()]);
  const attention = posture.facts.filter((f) => f.status === "bad" || f.status === "warn").length;
  let sent = 0;
  for (const m of team) {
    if ((await getPrefs(m.id)).digest?.inApp === false) continue;
    const v = await viewerFor(m.id);
    const [tasks, incidents] = await Promise.all([collectTasks({ constituentId: m.id, roles: m.roles }), listIncidents(v, { status: "open" })]);
    const open = incidents.filter((i) => !i.drill);
    const lines = [`${plural(tasks.length, "thing")} waiting for you`, `${plural(open.length, "incident")} open`, ...(m.roles.some((r) => r !== PulseRoles.ENGINEER) ? [`${plural(attention, "measure")} need attention on the posture page`] : [])];
    const ok = await notifyPerson(m.id, { title: `Your week in Pulse (${week})`, body: lines.join(" · "), href: tasks.length ? "/todo" : "/posture", tone: tasks.length || open.length ? "warn" : "good", kind: "digest", dedupeKey: `digest:${week}` });
    if (ok) sent++;
  }
  if (sent) await recordAuditEvent(dbClient.db, { actor: systemActor("pulse.digest"), module: "pulse", action: "digest.sent", metadata: { target: week, detail: `${sent} people` } });
  logger.info({ week, sent }, "Pulse weekly digest");
  return { sent };
}
