/** What incidents add to the posture page and the board summary: how many, how fast they were spotted and fixed, and whether the team practises. */
import { and, desc, eq, gte } from "drizzle-orm";
import dbClient from "@/configs/db";
import { PulseIncidents } from "../../../db/schema";
import { registerPostureSource, type PostureFact } from "../../postureHub";
import { holdsReviewsPending } from "./reviewsPending";

const DAY = 86_400_000;
const hours = (ms: number) => Math.round((ms / 3_600_000) * 10) / 10;
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export async function incidentStats(from: Date, to: Date) {
  const rows = await dbClient.db.select().from(PulseIncidents).where(and(eq(PulseIncidents.drill, false), gte(PulseIncidents.openedAt, from)));
  const inWindow = rows.filter((r) => r.openedAt < to);
  return {
    opened: inWindow.length,
    serious: inWindow.filter((r) => r.severity !== "sev3").length,
    openNow: rows.filter((r) => r.status !== "closed").length,
    sev1Open: rows.filter((r) => r.status !== "closed" && r.severity === "sev1").length,
    sev2Open: rows.filter((r) => r.status !== "closed" && r.severity === "sev2").length,
    mttrH: avg(inWindow.filter((r) => r.recoveredAt).map((r) => hours(r.recoveredAt!.getTime() - r.openedAt.getTime()))),
    mttdH: avg(inWindow.filter((r) => r.startedAt).map((r) => hours(r.openedAt.getTime() - r.startedAt!.getTime()))),
  };
}

registerPostureSource("incidents", {
  area: "Incidents",
  label: "Incidents",
  async facts() {
    const s = await incidentStats(new Date(Date.now() - 90 * DAY), new Date(Date.now() + DAY));
    const [lastDrill] = await dbClient.db.select({ at: PulseIncidents.openedAt }).from(PulseIncidents).where(eq(PulseIncidents.drill, true)).orderBy(desc(PulseIncidents.openedAt)).limit(1);
    const pending = await holdsReviewsPending();
    const out: PostureFact[] = [
      { key: "incidents_open", label: "Incidents open now", value: s.openNow, status: s.sev1Open ? "bad" : s.openNow ? "warn" : "good", href: "/incidents" },
      { key: "incidents_90d", label: "Incidents in 90 days", value: s.opened, status: "good", detail: `${s.serious} serious (Sev 1 or 2)`, href: "/incidents" },
      { key: "mttr_hours", label: "Mean time to recover", value: s.mttrH, unit: "hours", status: s.mttrH === null ? "unknown" : s.mttrH <= 4 ? "good" : s.mttrH <= 24 ? "warn" : "bad", detail: s.mttrH === null ? "No incident has been recovered in 90 days." : "Opened to recovered, last 90 days" },
      { key: "mttd_hours", label: "Mean time to detect", value: s.mttdH, unit: "hours", status: s.mttdH === null ? "unknown" : s.mttdH <= 1 ? "good" : s.mttdH <= 8 ? "warn" : "bad", detail: s.mttdH === null ? "Only incidents with a recorded start time count." : "Started to noticed, last 90 days" },
      { key: "reviews_pending", label: "Reviews still to publish", value: pending, status: pending ? "warn" : "good", href: "/incidents?status=open" },
    ];
    if (lastDrill) out.push({ key: "last_game_day_days", label: "Days since the last game day", value: Math.floor((Date.now() - lastDrill.at.getTime()) / DAY), status: Date.now() - lastDrill.at.getTime() > 180 * DAY ? "warn" : "good", href: "/incidents" });
    else out.push({ key: "last_game_day_days", label: "Days since the last game day", value: null, status: "warn", detail: "The team hasn't practised yet." });
    return out;
  },
});
