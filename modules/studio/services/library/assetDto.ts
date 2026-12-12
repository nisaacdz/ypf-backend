/** Asset rows as the app shows them: tags, faces, versions, usage and albums are gathered in a few queries, not one per asset. */
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import dbClient from "@/configs/db";
import { getFieldEncryptor } from "@/modules/core/public";
import { StudioAssetTags, StudioAssetUsage, StudioAssetVersions, StudioAssets, StudioCollectionItems, StudioCollections, StudioDropUploads, StudioFaceRegions, type StudioBox } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { hasGlobal, type Viewer } from "./access";
import { chapterNames } from "./events";

export const CONTACT_CONTEXT = "studio.contact";

export interface FaceDto {
  id: string;
  box: StudioBox;
  possibleMinor: boolean;
  decision: "consented" | "blur" | "not_identifiable" | "undecided";
  personId: string | null;
  decidedBy: string | null;
  source: "ai" | "person";
}
export interface VersionDto {
  id: string;
  label: string;
  ops: unknown[];
  createdAt: string;
  createdBy: string;
  ai: string[];
  /** Has exported pixels (otherwise it's an edit list applied in the browser). */
  exported: boolean;
}
export interface AssetDto {
  id: string;
  kind: "photo" | "video" | "graphic";
  title: string;
  /** Path under /studio; the session cookie authorises it. */
  src: string;
  poster: string | null;
  width: number;
  height: number;
  durationS: number | null;
  takenAt: string;
  place: string;
  credit: string;
  eventId: string | null;
  chapter: string;
  tags: { tag: string; source: "ai" | "person"; confidence: number }[];
  faces: FaceDto[];
  groupConsentId: string | null;
  facesChecked: boolean;
  versions: VersionDto[];
  uploadedBy: string;
  uploadedAt: string;
  archived: boolean;
  consentStatus: "clear" | "needs_blur" | "needs_consent" | "not_for_publication";
  aiTouched: boolean;
  usedIn: { kind: "design" | "video" | "post"; id: string; title: string }[];
  collections: string[];
  droppedBy: string | null;
}

type Row = typeof StudioAssets.$inferSelect;

export async function assetDtos(v: Viewer, rows: Row[]): Promise<AssetDto[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const db = dbClient.db;
  const [tags, faces, versions, usage, albums, chapters] = await Promise.all([
    db.select().from(StudioAssetTags).where(inArray(StudioAssetTags.assetId, ids)).orderBy(asc(StudioAssetTags.tag)),
    db.select().from(StudioFaceRegions).where(and(inArray(StudioFaceRegions.assetId, ids), isNull(StudioFaceRegions.versionId))).orderBy(asc(StudioFaceRegions.createdAt)),
    db.select().from(StudioAssetVersions).where(inArray(StudioAssetVersions.assetId, ids)).orderBy(asc(StudioAssetVersions.seq)),
    db.select().from(StudioAssetUsage).where(inArray(StudioAssetUsage.assetId, ids)),
    db.select({ assetId: StudioCollectionItems.assetId, name: StudioCollections.name }).from(StudioCollectionItems).innerJoin(StudioCollections, eq(StudioCollections.id, StudioCollectionItems.collectionId)).where(inArray(StudioCollectionItems.assetId, ids)),
    chapterNames([...new Set(rows.map((r) => r.chapterId).filter((x): x is string => !!x))]),
  ]);

  // Who sent a file in through an upload link (the photographer's contact only to people who manage consent).
  const dropIds = [...new Set(rows.map((r) => r.dropUploadId).filter((x): x is string => !!x))];
  const drops = new Map<string, string>();
  if (dropIds.length) {
    const showContact = hasGlobal(v, P.CONSENT_EDIT);
    for (const d of await db.select().from(StudioDropUploads).where(inArray(StudioDropUploads.id, dropIds))) {
      const contact = showContact && d.contactEncrypted ? await getFieldEncryptor().decrypt(d.contactEncrypted, CONTACT_CONTEXT).catch(() => "") : "";
      drops.set(d.id, contact ? `${d.uploaderName} · ${contact}` : d.uploaderName);
    }
  }

  const group = <T extends { assetId: string }>(list: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of list) m.set(x.assetId, [...(m.get(x.assetId) ?? []), x]);
    return m;
  };
  const tagsBy = group(tags);
  const facesBy = group(faces);
  const versionsBy = group(versions);
  const usageBy = group(usage);
  const albumsBy = group(albums);

  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    src: `/library/assets/${r.id}/file`,
    poster: r.kind === "video" && r.blobPoster ? `/library/assets/${r.id}/poster` : null,
    width: r.width ?? 0,
    height: r.height ?? 0,
    durationS: r.durationMs == null ? null : Math.round(r.durationMs / 100) / 10,
    takenAt: r.takenAt.toISOString(),
    place: r.placeText,
    credit: r.credit,
    eventId: r.umsEventId,
    chapter: (r.chapterId && chapters.get(r.chapterId)) || "",
    tags: (tagsBy.get(r.id) ?? []).map((t) => ({ tag: t.tag, source: t.source, confidence: t.confidence / 100 })),
    faces: (facesBy.get(r.id) ?? []).map((f) => ({ id: f.id, box: f.box, possibleMinor: f.possibleMinor, decision: f.decision, personId: f.consentPersonId, decidedBy: f.decidedBy, source: f.source })),
    groupConsentId: r.groupConsentPersonId,
    facesChecked: r.facesChecked,
    versions: (versionsBy.get(r.id) ?? []).map((x) => ({ id: x.id, label: x.label, ops: x.opStack, createdAt: x.createdAt.toISOString(), createdBy: x.createdBy ?? r.uploadedBy ?? "system", ai: x.ai, exported: !!x.blobId })),
    uploadedBy: r.uploadedBy ?? "system",
    uploadedAt: r.createdAt.toISOString(),
    archived: !!r.archivedAt,
    consentStatus: r.consentStatus,
    aiTouched: r.aiTouched,
    usedIn: (usageBy.get(r.id) ?? []).map((u) => ({ kind: u.usedInKind, id: u.usedInId, title: u.title })),
    collections: (albumsBy.get(r.id) ?? []).map((a) => a.name).sort(),
    droppedBy: r.dropUploadId ? (drops.get(r.dropUploadId) ?? null) : null,
  }));
}
