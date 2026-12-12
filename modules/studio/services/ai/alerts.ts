/** Tells the comms lead when the month's AI spend passes 80% of the limit (shown in Studio's notifications). */
import { asc, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioAiUsage } from "../../db/schema";
import { StudioRoles } from "../../policies";
import { registerNoteSource } from "../sources";
import { budgetFor, monthOf } from "./budget";
import { fromCents, toCents } from "./catalog";

registerNoteSource("ai.budget", async (v, since) => {
  if (!v.roles.includes(StudioRoles.COMMS_LEAD)) return [];
  const month = monthOf();
  const { cap } = await budgetFor(month);
  const threshold = toCents(cap) * 0.8;
  if (threshold <= 0) return [];
  const rows = await dbClient.db.select({ cost: StudioAiUsage.costGhs, at: StudioAiUsage.at }).from(StudioAiUsage).where(eq(StudioAiUsage.month, month)).orderBy(asc(StudioAiUsage.at));
  let total = 0;
  for (const r of rows) {
    total += toCents(r.cost);
    if (total >= threshold) {
      if (r.at < since) return [];
      const spent = rows.reduce((n, x) => n + toCents(x.cost), 0);
      return [{ id: `ai-80-${month}`, at: r.at.toISOString(), title: "AI budget is 80% used", body: `GHS ${fromCents(spent)} of ${cap} this month`, href: "/settings?tab=ai", tone: "warn" as const }];
    }
  }
  return [];
});
