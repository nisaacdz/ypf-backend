/** What the assistant may look at in the library: only what this person may see (their chapter or project for a volunteer). */
import { and, desc, eq, inArray, ilike, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioAssets, StudioFaceRegions } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { accessOf, andScope, type Access } from "../library/access";
import { viewerFor } from "../work/access";

export interface PersonScope {
  constituentId: string;
  access: Access | null;
}

export async function scopeOf(constituentId: string): Promise<PersonScope> {
  const v = await viewerFor(constituentId);
  return { constituentId, access: accessOf(v.subject, P.LIBRARY_READ) };
}

const STOP = new Set("the and for with about from into our your their this that these those make create design post posts flyer story video photo picture image using use footage clip clips".split(" "));
export const wordsOf = (text: string): string[] =>
  [...new Set(text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)))].slice(0, 8);

export interface PickedMedia {
  id: string;
  title: string;
  durationMs: number | null;
}

/** Cleared (consent "clear"), unarchived media of one kind whose title matches the words; newest first. Nothing matches: nothing is invented. */
export async function pickMedia(scope: PersonScope, kind: "photo" | "video", text: string, limit = 1): Promise<PickedMedia[]> {
  const ws = wordsOf(text);
  if (!scope.access || !ws.length) return [];
  const like = (w: string): SQL => ilike(StudioAssets.title, `%${w.replace(/[%_\\]/g, "\\$&")}%`);
  const rows = await dbClient.db
    .select({ id: StudioAssets.id, title: StudioAssets.title, durationMs: StudioAssets.durationMs })
    .from(StudioAssets)
    .where(andScope(scope.access, eq(StudioAssets.kind, kind), eq(StudioAssets.consentStatus, "clear"), isNull(StudioAssets.archivedAt), or(...ws.map(like))))
    .orderBy(desc(StudioAssets.createdAt))
    .limit(limit);
  return rows;
}

/** Counts of the library by kind and by consent status, and a few of the newest items. Titles of photos that may show young people are left out. */
export async function librarySummary(scope: PersonScope, filter: { kind?: "photo" | "video" | "graphic"; consent?: string }) {
  if (!scope.access) return null;
  const where = andScope(scope.access, isNull(StudioAssets.archivedAt), filter.kind ? eq(StudioAssets.kind, filter.kind) : undefined, filter.consent ? eq(StudioAssets.consentStatus, filter.consent as "clear") : undefined);
  const [counts, items] = await Promise.all([
    dbClient.db.select({ kind: StudioAssets.kind, consent: StudioAssets.consentStatus, n: sql<number>`count(*)::int` }).from(StudioAssets).where(where).groupBy(StudioAssets.kind, StudioAssets.consentStatus),
    dbClient.db.select({ id: StudioAssets.id, kind: StudioAssets.kind, title: StudioAssets.title, consent: StudioAssets.consentStatus }).from(StudioAssets).where(where).orderBy(desc(StudioAssets.createdAt)).limit(8),
  ]);
  const minors = new Set(
    items.length
      ? (await dbClient.db.select({ id: StudioFaceRegions.assetId }).from(StudioFaceRegions).where(and(inArray(StudioFaceRegions.assetId, items.map((i) => i.id)), eq(StudioFaceRegions.possibleMinor, true), ne(StudioFaceRegions.decision, "not_identifiable")))).map((r) => r.id)
      : [],
  );
  const by = (key: "kind" | "consent") => {
    const m: Record<string, number> = {};
    for (const c of counts) m[c[key]] = (m[c[key]] ?? 0) + c.n;
    return m;
  };
  return {
    total: counts.reduce((n, c) => n + c.n, 0),
    byKind: by("kind"),
    byConsent: by("consent"),
    newest: items.map((a) => ({ id: a.id, kind: a.kind, status: a.consent, title: minors.has(a.id) ? `${a.kind} (people in it are not named here)` : a.title })),
  };
}
