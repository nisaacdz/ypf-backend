/** Is this person in the register one the viewer may reach? Staff with a global grant: everyone. Scoped staff: people they recorded or who appear in their chapter's or project's media. */
import { eq, inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { StudioAssets, StudioConsentPeople, StudioFaceRegions } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { readAccessFor, assetScope, type Access, type Viewer } from "./access";

export async function reachablePeople(v: Viewer, access: Access): Promise<Set<string> | null> {
  if (access.global) return null;
  const mine = await dbClient.db.select({ id: StudioConsentPeople.id }).from(StudioConsentPeople).where(eq(StudioConsentPeople.createdBy, v.constituentId));
  const assets = await dbClient.db.select({ id: StudioAssets.id, sheet: StudioAssets.groupConsentPersonId }).from(StudioAssets).where(assetScope(access));
  const linked = assets.length ? await dbClient.db.select({ p: StudioFaceRegions.consentPersonId }).from(StudioFaceRegions).where(inArray(StudioFaceRegions.assetId, assets.map((a) => a.id))) : [];
  return new Set([...mine.map((m) => m.id), ...linked.map((l) => l.p).filter((x): x is string => !!x), ...assets.map((a) => a.sheet).filter((x): x is string => !!x)]);
}

export async function visiblePersonFor(v: Viewer, personId: string): Promise<void> {
  const access = readAccessFor(v, P.CONSENT_EDIT);
  const reach = await reachablePeople(v, access);
  if (reach && !reach.has(personId)) throw new ApiError("Not found", 404);
}
