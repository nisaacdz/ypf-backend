/**
 * Names for the people who appear in creative work (owners, commenters, proposers), so screens can
 * say who. Only people who actually appear in this area's records are answered, so it isn't a directory.
 */
import { inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { StudioPermissions as P } from "../../policies";
import type { Caller } from "./access";

export async function creativeNames(c: Caller, ids: string[]): Promise<Record<string, string>> {
  c.need(P.LIBRARY_READ);
  const wanted = [...new Set(ids)].slice(0, 100);
  if (!wanted.length) return {};
  const known = await dbClient.db.execute<{ id: string }>(sql`
    SELECT id FROM (
      SELECT owner_id AS id FROM studio.designs UNION SELECT owner_id FROM studio.video_projects
      UNION SELECT author_id FROM studio.design_comments UNION SELECT created_by FROM studio.templates
      UNION SELECT created_by FROM studio.video_templates UNION SELECT created_by FROM studio.fonts
      UNION SELECT proposed_by FROM studio.brand_proposals UNION SELECT decided_by FROM studio.brand_proposals
      UNION SELECT created_by FROM studio.brand_kits
    ) x WHERE id IN (${sql.join(wanted.map((i) => sql`${i}::uuid`), sql`, `)})`);
  const found = known.map((r) => r.id);
  if (!found.length) return {};
  const rows = await dbClient.db
    .select({ id: Constituents.id, firstName: Constituents.firstName, lastName: Constituents.lastName, preferredName: Constituents.preferredName })
    .from(Constituents)
    .where(inArray(Constituents.id, found));
  return Object.fromEntries(rows.map((r) => [r.id, `${r.preferredName || r.firstName} ${r.lastName}`.trim()]));
}
