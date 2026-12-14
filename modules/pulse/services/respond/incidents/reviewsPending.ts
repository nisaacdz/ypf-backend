import { and, eq, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { PulseIncidentReviews, PulseIncidents } from "../../../db/schema";

/** Sev 1 and 2 incidents that are recovering or in review but whose review isn't published. */
export async function holdsReviewsPending(): Promise<number> {
  const rows = await dbClient.db
    .select({ id: PulseIncidents.id })
    .from(PulseIncidents)
    .leftJoin(PulseIncidentReviews, eq(PulseIncidentReviews.incidentId, PulseIncidents.id))
    .where(and(eq(PulseIncidents.drill, false), inArray(PulseIncidents.status, ["recover", "review"]), inArray(PulseIncidents.severity, ["sev1", "sev2"]), sql`(${PulseIncidentReviews.publishedAt} is null)`));
  return rows.length;
}
