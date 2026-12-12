/**
 * Adding media to the library: signed-in uploads (with the consent the uploader collected) and
 * the shared insert used by the public upload link. The same bytes are one asset (duplicate
 * detection by SHA-256): uploading a file that's already there returns the existing one.
 */
import { eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { StudioAssetTags, StudioAssetVersions, StudioAssets, StudioConsentPeople } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { refreshAssetStatuses } from "../consent";
import { storeBlob } from "../blobs";
import { accessFor, inScope, type Viewer } from "./access";
import { assetDtos, type AssetDto } from "./assetDto";
import { auditLib } from "./audit";
import { claimEvidence } from "./evidence";
import { eventFor, eventRef, type EventRef } from "./events";
import { cleanTitle, isUniqueViolation, plausibleDate, prepareMedia, type MediaHints, type PreparedMedia } from "./media";
import { insertPersonWithConsent } from "./people";

export interface NewAsset {
  title: string;
  takenAt: Date;
  credit: string;
  uploadedBy: string | null;
  event: EventRef | null;
  chapterId: string | null;
  projectId: string | null;
  place?: string;
  dropUploadId?: string | null;
  unreviewed?: boolean;
  legacyNoForm?: boolean;
  tags?: string[];
}

/** Stores the blobs and the asset row (with its "Original" version). The caller runs this in a transaction. */
export async function insertAsset(tx: DbOrTx, m: PreparedMedia, n: NewAsset): Promise<typeof StudioAssets.$inferSelect> {
  const blob = await storeBlob(m.stored, n.uploadedBy, { allow: [m.kind === "photo" ? "image" : "video"], db: tx });
  const poster = m.poster ? await storeBlob(m.poster, n.uploadedBy, { allow: ["image"], db: tx }) : null;
  const [row] = await tx
    .insert(StudioAssets)
    .values({
      kind: m.kind,
      title: n.title,
      blobOriginal: blob.id,
      blobPoster: poster?.id ?? null,
      mime: blob.mime,
      bytes: blob.bytes,
      width: m.width,
      height: m.height,
      durationMs: m.durationMs,
      sha256: m.sha256,
      takenAt: n.takenAt,
      placeText: n.place ?? n.event?.place ?? "",
      credit: n.credit,
      creditPersonId: n.uploadedBy,
      umsEventId: n.event?.id ?? null,
      chapterId: n.chapterId,
      projectId: n.projectId,
      consentStatus: "needs_consent",
      legacyNoForm: n.legacyNoForm ?? false,
      unreviewed: n.unreviewed ?? false,
      dropUploadId: n.dropUploadId ?? null,
      uploadedBy: n.uploadedBy,
    })
    .returning();
  await tx.insert(StudioAssetVersions).values({ assetId: row.id, seq: 0, label: "Original", opStack: [], createdBy: n.uploadedBy });
  const tags = [...new Set((n.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))];
  if (tags.length) await tx.insert(StudioAssetTags).values(tags.map((tag) => ({ assetId: row.id, tag, source: "person" as const, confidence: 100 })));
  return row;
}

export async function existingBySha(sha256: string) {
  const [row] = await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.sha256, sha256)).limit(1);
  return row ?? null;
}

export interface UploadConsent {
  method: "signed_form" | "verbal_witnessed" | "none";
  evidenceId: string | null;
  witness: string | null;
  names: string;
  minors: boolean;
  guardian: string | null;
  scopes: string[];
}
export interface UploadInput {
  title: string;
  eventId: string | null;
  takenAtMs: number | null;
  hints: MediaHints;
  consent: UploadConsent | null;
  /** The person recorded by the first file of this batch, so a batch is one consent, not one per file. */
  consentPersonId: string | null;
  legacyNoForm: boolean;
}
export interface UploadResult {
  asset: AssetDto;
  duplicate: boolean;
  consentPersonId: string | null;
}

export async function uploadAsset(v: Viewer, file: Buffer, poster: Buffer | null, input: UploadInput): Promise<UploadResult> {
  const access = accessFor(v, P.UPLOAD);
  const media = await prepareMedia(file, poster, input.hints);
  const event = input.eventId ? await eventFor(access, input.eventId) : null;

  const dup = await existingBySha(media.sha256);
  if (dup) {
    if (!inScope(access, dup)) throw new ApiError("That file is already in the library.", 409, "DUPLICATE");
    return { asset: (await assetDtos(v, [dup]))[0], duplicate: true, consentPersonId: null };
  }

  const c = input.consent && input.consent.method !== "none" ? input.consent : null;
  if (c) {
    if (c.method === "verbal_witnessed" && !c.witness?.trim()) throw new ApiError("Name a witness for verbal consent.", 422);
    if (c.method === "signed_form" && !c.evidenceId && !input.consentPersonId) throw new ApiError("Attach a photo of the signed form or sheet.", 422);
    if (c.minors && !c.guardian?.trim()) throw new ApiError("Children need a parent or guardian's consent: add their name.", 422);
    if (c.minors && !c.names.trim()) throw new ApiError("Name the children: an event sheet covers adults only.", 422);
    if (!c.scopes.length) throw new ApiError("Choose what they agreed to.", 422);
  }

  const chapterId = event?.chapterId ?? (access.global ? null : (access.chapters[0] ?? null));
  const projectId = event?.projectId ?? (access.global || chapterId ? null : (access.projects[0] ?? null));
  try {
    const created = await dbClient.db.transaction(async (tx) => {
      const row = await insertAsset(tx, media, {
        title: cleanTitle(input.title),
        takenAt: plausibleDate(input.takenAtMs),
        credit: v.actor.type === "USER" ? await displayName(tx, v.constituentId) : "",
        uploadedBy: v.constituentId,
        event,
        chapterId,
        projectId,
        legacyNoForm: input.legacyNoForm,
      });
      let personId: string | null = null;
      if (c) {
        personId = await consentForUpload(tx, v, c, input, event);
        const [p] = await tx.select({ sheet: StudioConsentPeople.isGroupSheet }).from(StudioConsentPeople).where(eq(StudioConsentPeople.id, personId)).limit(1);
        if (p?.sheet) await tx.update(StudioAssets).set({ groupConsentPersonId: personId, facesChecked: true }).where(eq(StudioAssets.id, row.id));
      }
      await refreshAssetStatuses([row.id], tx);
      await auditLib(tx, v, "asset.uploaded", { type: "studio_asset", id: row.id }, { kind: row.kind, bytes: row.bytes, eventId: event?.id ?? null, consent: c ? c.method : "none" });
      return { id: row.id, consentPersonId: personId };
    });
    const [fresh] = await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.id, created.id));
    return { asset: (await assetDtos(v, [fresh]))[0], duplicate: false, consentPersonId: created.consentPersonId };
  } catch (e) {
    if (isUniqueViolation(e, "uq_studio_assets_sha")) {
      const again = await existingBySha(media.sha256);
      if (again && inScope(access, again)) return { asset: (await assetDtos(v, [again]))[0], duplicate: true, consentPersonId: null };
      throw new ApiError("That file is already in the library.", 409, "DUPLICATE");
    }
    throw e;
  }
}

async function displayName(tx: DbOrTx, id: string): Promise<string> {
  const [c] = await tx.select({ f: Constituents.firstName, l: Constituents.lastName }).from(Constituents).where(eq(Constituents.id, id)).limit(1);
  return c ? `${c.f} ${c.l}`.trim() : "";
}

/** Records (or reuses, within one batch) the consent the uploader says they collected. */
async function consentForUpload(tx: DbOrTx, v: Viewer, c: UploadConsent, input: UploadInput, event: EventRef | null): Promise<string> {
  if (input.consentPersonId) {
    const [p] = await tx.select().from(StudioConsentPeople).where(eq(StudioConsentPeople.id, input.consentPersonId)).limit(1);
    if (!p || p.createdBy !== v.constituentId || Date.now() - p.createdAt.getTime() > 12 * 3_600_000) throw new ApiError("That batch's consent record wasn't found. Upload again.", 422);
    return p.id;
  }
  const sheet = !c.names.trim();
  const evidenceBlobId = c.method === "signed_form" ? await claimEvidence(tx, v.constituentId, c.evidenceId!) : null;
  const validTo = new Date(Date.now() + 730 * 86_400_000).toISOString().slice(0, 10);
  const ev = event ?? (input.eventId ? await eventRef(input.eventId) : null);
  const scopes = c.scopes as ("internal" | "social" | "website" | "print" | "press")[];
  const id = await insertPersonWithConsent(
    tx,
    v.constituentId,
    { name: sheet ? `${ev?.name ?? "Event"} participants` : c.names, isMinor: c.minors, guardian: c.minors ? c.guardian : null, isGroupSheet: sheet },
    { scopes, validTo, method: c.method as "signed_form" | "verbal_witnessed", evidenceBlobId, witness: c.witness },
  );
  await auditLib(tx, v, "consent.recorded", { type: "studio_consent_person", id }, { scopes, method: c.method, isMinor: c.minors, groupSheet: sheet, viaUpload: true });
  return id;
}
