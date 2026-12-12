/**
 * Who may open a brand font or an embedded picture or sound (the file route checks this, never the blob id).
 *
 *  · A font: any Studio person who can use the brand kit (everyone but a scoped volunteer). A volunteer
 *    opens it only when a design they can see sets text in it.
 *  · A picture or sound: its uploader, or anyone who can see a design, video or template that embeds it.
 */
import { and, eq, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioDesigns, StudioTemplates, StudioVideoProjects, StudioVideoTemplates, type SceneJson, type VariantJson } from "../../db/schema";
import type { Caller } from "./access";
import { visibleTo } from "./designAccess";
import { videoVisibleTo } from "./videos";

const CANDIDATES = 100;

const fontsOf = (variants: VariantJson[]): Set<string> => {
  const out = new Set<string>();
  for (const v of variants) for (const el of [v.scene, ...(v.pages ?? [])].flat() as SceneJson[]) if (typeof el.fontFamily === "string") out.add(el.fontFamily.toLowerCase());
  return out;
};

/** Whether this person may open the brand font called `name`. */
export async function canOpenFont(c: Caller, name: string): Promise<boolean> {
  if (!c.scoped) return true;
  const key = name.toLowerCase();
  const rows = await dbClient.db
    .select()
    .from(StudioDesigns)
    .where(sql`position(${key} in lower(${StudioDesigns.variants}::text)) > 0`)
    .orderBy(sql`${StudioDesigns.updatedAt} desc`)
    .limit(CANDIDATES);
  for (const d of rows) if (fontsOf(d.variants).has(key) && (await visibleTo(c, d))) return true;
  return false;
}

/** Whether this person may open an embedded picture or sound (`uploadedBy` is its uploader). */
export async function canOpenMedia(c: Caller, mediaId: string, uploadedBy: string | null): Promise<boolean> {
  if (uploadedBy === c.userId) return true;
  const ref = `studio-media:${mediaId}`;
  const has = (col: unknown) => sql`position(${ref} in ${col}::text) > 0`;

  const designs = await dbClient.db.select().from(StudioDesigns).where(has(StudioDesigns.variants)).limit(CANDIDATES);
  for (const d of designs) if (await visibleTo(c, d)) return true;

  const videos = await dbClient.db.select().from(StudioVideoProjects).where(has(StudioVideoProjects.doc)).limit(CANDIDATES);
  for (const v of videos) if (await videoVisibleTo(c, v)) return true;

  const [vt] = await dbClient.db.select({ id: StudioVideoTemplates.id }).from(StudioVideoTemplates).where(has(StudioVideoTemplates.doc)).limit(1);
  if (vt) return true;

  // Templates are offered the way the template list offers them: published, or the person's own draft (the comms lead sees all).
  const offered = c.isLead || c.oversight ? undefined : or(eq(StudioTemplates.status, "published"), and(eq(StudioTemplates.status, "draft"), eq(StudioTemplates.createdBy, c.userId)));
  const [t] = await dbClient.db.select({ id: StudioTemplates.id }).from(StudioTemplates).where(and(has(StudioTemplates.layouts), offered)).limit(1);
  return !!t;
}
