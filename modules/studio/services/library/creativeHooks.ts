/**
 * What the library tells the Creative area (designs and videos), through the seams that area
 * defines in services/creative/hooks.ts: the facts about the photos in a design (consent status,
 * a face that may be a child, the event) and whether a volunteer may reach them.
 */
import { and, count, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import dbClient from "@/configs/db";
import { loadSubject, type Subject } from "@/modules/core/public";
import { StudioAssets, StudioFaceRegions } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { registerAssetFacts, registerAssetScope } from "../creative/hooks";
import { registerDashboardPart } from "../dashboard";
import { accessOf, andScope, inScope } from "./access";
import { assetDtos } from "./assetDto";
import { eventNames } from "./events";

export async function assetFactsFor(ids: string[]) {
  if (!ids.length) return [];
  const rows = await dbClient.db.select().from(StudioAssets).where(inArray(StudioAssets.id, ids));
  const minors = await dbClient.db.select({ id: StudioFaceRegions.assetId }).from(StudioFaceRegions).where(and(inArray(StudioFaceRegions.assetId, ids), eq(StudioFaceRegions.possibleMinor, true), isNull(StudioFaceRegions.versionId)));
  const withMinor = new Set(minors.map((m) => m.id));
  const events = await eventNames([...new Set(rows.map((r) => r.umsEventId).filter((x): x is string => !!x))]);
  return rows.map((r) => {
    const ev = r.umsEventId ? events.get(r.umsEventId) : undefined;
    return { id: r.id, title: r.title, kind: r.kind, durationS: r.durationMs == null ? null : Math.round(r.durationMs / 100) / 10, consentStatus: r.consentStatus, possibleMinor: withMinor.has(r.id), event: ev ? { name: ev.name, place: ev.place, programme: ev.programme } : null };
  });
}

/** True only when every asset exists and sits inside what this person reaches. */
export async function assetsReachable(constituentId: string, ids: string[]): Promise<boolean> {
  const access = accessOf(await loadSubject(constituentId), P.LIBRARY_READ);
  if (!access) return false;
  if (!ids.length) return true;
  const rows = await dbClient.db.select({ id: StudioAssets.id, chapterId: StudioAssets.chapterId, projectId: StudioAssets.projectId }).from(StudioAssets).where(inArray(StudioAssets.id, ids));
  return rows.length === new Set(ids).size && rows.every((r) => inScope(access, r));
}

let registered = false;
export function registerCreativeHooks(): void {
  if (registered) return;
  registered = true;
  registerAssetFacts(assetFactsFor);
  registerAssetScope((v, ids) => assetsReachable(v.constituentId, ids));
}

/** The library's part of the Studio home page: the newest media this person may see, and how much can't be published yet. */
export async function dashboardPart(v: { constituentId: string; subject?: Subject }) {
  const subject = v.subject ?? (await loadSubject(v.constituentId));
  const access = accessOf(subject, P.LIBRARY_READ);
  if (!access) return { recent: [], needsConsent: 0 };
  const scope = andScope(access, isNull(StudioAssets.archivedAt));
  const rows = await dbClient.db.select().from(StudioAssets).where(scope).orderBy(desc(StudioAssets.createdAt)).limit(8);
  const [{ n }] = await dbClient.db.select({ n: count() }).from(StudioAssets).where(andScope(access, isNull(StudioAssets.archivedAt), ne(StudioAssets.consentStatus, "clear")));
  const viewer = { constituentId: v.constituentId, subject, auth: { sessionId: null, aal: 2 as const, mfaVerifiedAt: null }, actor: { type: "USER" as const, constituentId: v.constituentId } };
  return { recent: await assetDtos(viewer, rows), needsConsent: n };
}
registerDashboardPart("library", dashboardPart);
