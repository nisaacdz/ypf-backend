/** The summary's contribution to the "needs you" list: the lead is reminded to publish this month's summary from the 25th until it is out. */
import { eq, isNotNull, and } from "drizzle-orm";
import dbClient from "@/configs/db";
import { PulseBoardSummaries } from "../../../db/schema";
import { PulsePermissions } from "../../../policies";
import { registerTaskSource } from "../../sources";
import { viewerFor, holds } from "../access";
import { monthLabel, monthNow } from "./metrics";

registerTaskSource("summary", async (v) => {
  if (!holds((await viewerFor(v.constituentId)).subject, PulsePermissions.SUMMARY_PUBLISH)) return [];
  const now = new Date();
  const prev = monthNow(now);
  if (now.getUTCDate() < 25) return [];
  const [done] = await dbClient.db.select({ m: PulseBoardSummaries.month }).from(PulseBoardSummaries).where(and(eq(PulseBoardSummaries.month, prev), isNotNull(PulseBoardSummaries.publishedAt)));
  if (done) return [];
  return [{ id: `summary-${prev}`, kind: "SUMMARY", title: `Publish the board summary for ${monthLabel(prev)}`, detail: "Check the numbers and the wording, then publish", href: "/summary", at: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 25)).toISOString() }];
});
