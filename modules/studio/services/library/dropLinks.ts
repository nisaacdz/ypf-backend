/**
 * Event upload links: a volunteer photographer opens one on a phone and sends photos without
 * a Studio account. What arrives is flagged unreviewed with no consent recorded (what the
 * photographer says about consent is kept as a claim, never as consent), is filed under the
 * event's chapter, and can't be published until someone decides the faces.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { getFieldEncryptor } from "@/modules/core/public";
import { StudioDropLinks, StudioDropUploads } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { refreshAssetStatuses } from "../consent";
import { accessFor, hasGlobal, isOversightViewer, readAccessFor, type Viewer } from "./access";
import { CONTACT_CONTEXT } from "./assetDto";
import { auditLib, publicCtx } from "./audit";
import { eventFor, eventNames, eventRef } from "./events";
import { insertAsset, existingBySha } from "./ingest";
import { cleanTitle, isUniqueViolation, plausibleDate, prepareMedia, type MediaHints } from "./media";
import { DEAD_LINK, clampDays, hashToken, newToken, openToken } from "./tokens";
import type { RequestContext } from "@/modules/core/public";

const CONTEXT = "studio.drop_link_token";
export const MAX_PER_BATCH = 30;
export const MAX_PER_LINK = 500;

export interface DropLinkDto {
  token: string;
  eventId: string | null;
  label: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  uploads: number;
  uploaders: string[];
}

export async function createDropLink(v: Viewer, eventId: string | null, label: string, days: number): Promise<DropLinkDto> {
  const access = accessFor(v, P.CONSENT_EDIT);
  const ev = eventId ? await eventFor(access, eventId) : null;
  const t = await newToken("dl", CONTEXT);
  const [row] = await dbClient.db.transaction(async (tx) => {
    const r = await tx
      .insert(StudioDropLinks)
      .values({ tokenHash: t.hash, tokenEncrypted: t.encrypted, eventId: ev?.id ?? null, label: label.trim().slice(0, 120) || ev?.name || "Event photos", createdBy: v.constituentId, expiresAt: new Date(Date.now() + clampDays(days) * 86_400_000) })
      .returning();
    await auditLib(tx, v, "drop_link.created", { type: "studio_drop_link", id: r[0].id }, { eventId: ev?.id ?? null, expiresAt: r[0].expiresAt.toISOString() });
    return r;
  });
  return { token: t.token, eventId: row.eventId, label: row.label, createdBy: v.constituentId, createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(), revokedAt: null, uploads: 0, uploaders: [] };
}

export async function listDropLinks(v: Viewer): Promise<DropLinkDto[]> {
  const access = readAccessFor(v, P.CONSENT_EDIT);
  const own = access.global ? undefined : eq(StudioDropLinks.createdBy, v.constituentId);
  // Oversight sees the links but never the live address: that is what lets someone upload.
  const seeToken = hasGlobal(v, P.CONSENT_EDIT) || !isOversightViewer(v);
  const links = await dbClient.db.select().from(StudioDropLinks).where(own).orderBy(desc(StudioDropLinks.createdAt)).limit(200);
  if (!links.length) return [];
  const uploads = await dbClient.db.select().from(StudioDropUploads).where(inArray(StudioDropUploads.linkId, links.map((l) => l.id)));
  const now = Date.now();
  return Promise.all(
    links.map(async (l) => {
      const mine = uploads.filter((u) => u.linkId === l.id);
      const live = !l.revokedAt && l.expiresAt.getTime() > now;
      return {
        token: live && !seeToken ? `hidden-${l.id}` : live ? await openToken(l.tokenEncrypted, CONTEXT) : `ended-${l.id}`,
        eventId: l.eventId,
        label: l.label,
        createdBy: l.createdBy ?? "system",
        createdAt: l.createdAt.toISOString(),
        expiresAt: l.expiresAt.toISOString(),
        revokedAt: l.revokedAt?.toISOString() ?? null,
        uploads: mine.reduce((n, u) => n + u.files, 0),
        uploaders: [...new Set(mine.map((u) => u.uploaderName))],
      };
    }),
  );
}

export async function revokeDropLink(v: Viewer, token: string): Promise<void> {
  accessFor(v, P.CONSENT_EDIT);
  const [l] = await dbClient.db.select().from(StudioDropLinks).where(eq(StudioDropLinks.tokenHash, hashToken(token))).limit(1);
  if (!l || (!hasGlobal(v, P.CONSENT_EDIT) && l.createdBy !== v.constituentId)) return;
  if (l.revokedAt) return;
  await dbClient.db.transaction(async (tx) => {
    await tx.update(StudioDropLinks).set({ revokedAt: new Date() }).where(eq(StudioDropLinks.id, l.id));
    await auditLib(tx, v, "drop_link.revoked", { type: "studio_drop_link", id: l.id });
  });
}

// ─── Public side ────────────────────────────────────────────────────────────

async function liveLink(token: string) {
  const [l] = await dbClient.db.select().from(StudioDropLinks).where(eq(StudioDropLinks.tokenHash, hashToken(token))).limit(1);
  if (!l || l.revokedAt || l.expiresAt.getTime() <= Date.now()) throw new ApiError(DEAD_LINK, 410, "LINK_DEAD");
  return l;
}

/** Refuses a dead link before the request body is read, so a guess can't make the server buffer a large upload. */
export async function assertDropLive(token: string): Promise<void> {
  await liveLink(token);
}

export async function dropInfo(token: string) {
  const l = await liveLink(token);
  const ev = l.eventId ? (await eventNames([l.eventId])).get(l.eventId) : undefined;
  return { label: l.label, event: ev ? { name: ev.name, date: ev.date, place: ev.place } : null, expiresAt: l.expiresAt.toISOString() };
}

export interface DropMeta {
  name: string;
  phone: string;
  title: string;
  consent: "signed_forms" | "verbal" | "none";
  minors: boolean;
  note: string;
  batchId: string | null;
  hints: MediaHints;
  takenAtMs: number | null;
}

/** One file from a photographer. A batch is one `drop_uploads` row; the first file opens it. */
export async function dropUpload(token: string, file: Buffer, poster: Buffer | null, m: DropMeta, request?: RequestContext): Promise<{ batchId: string; received: number }> {
  const link = await liveLink(token);
  const media = await prepareMedia(file, poster, m.hints);

  let batch = m.batchId ? (await dbClient.db.select().from(StudioDropUploads).where(and(eq(StudioDropUploads.id, m.batchId), eq(StudioDropUploads.linkId, link.id))).limit(1))[0] : undefined;
  if (m.batchId && (!batch || Date.now() - batch.createdAt.getTime() > 6 * 3_600_000)) throw new ApiError("That upload session ended. Start again.", 410, "BATCH_ENDED");
  if (batch && batch.files >= MAX_PER_BATCH) throw new ApiError(`Up to ${MAX_PER_BATCH} at a time, please. Send the rest in a new batch.`, 422);
  const total = await dbClient.db.select({ n: sql<number>`coalesce(sum(${StudioDropUploads.files}), 0)::int` }).from(StudioDropUploads).where(eq(StudioDropUploads.linkId, link.id));
  if (total[0].n >= MAX_PER_LINK) throw new ApiError("This link has received as many files as it can take. Ask the media team for a new one.", 422, "LINK_FULL");

  const event = link.eventId ? await eventRef(link.eventId) : null;
  const dup = await existingBySha(media.sha256);
  if (dup) return ackDuplicate(link.id, batch?.id ?? null, m, dup.id, request);

  try {
    return await dbClient.db.transaction(async (tx) => {
      batch ??= (await tx.insert(StudioDropUploads).values(await batchValues(link.id, m)).returning())[0];
      const tags = ["upload link", ...(m.minors ? ["children"] : [])];
      const row = await insertAsset(tx, media, { title: cleanTitle(m.title), takenAt: plausibleDate(m.takenAtMs), credit: m.name.trim(), uploadedBy: null, event, chapterId: event?.chapterId ?? null, projectId: event?.projectId ?? null, dropUploadId: batch.id, unreviewed: true, tags });
      await tx.update(StudioDropUploads).set({ files: sql`${StudioDropUploads.files} + 1` }).where(eq(StudioDropUploads.id, batch.id));
      await refreshAssetStatuses([row.id], tx);
      await auditLib(tx, publicCtx("studio.drop_link", request), "drop.uploaded", { type: "studio_asset", id: row.id }, { linkId: link.id, batchId: batch.id, kind: row.kind, bytes: row.bytes, consentClaim: m.consent, children: m.minors });
      return { batchId: batch.id, received: 1 };
    });
  } catch (e) {
    if (isUniqueViolation(e, "uq_studio_assets_sha")) {
      const again = await existingBySha(media.sha256);
      if (again) return ackDuplicate(link.id, batch?.id ?? null, m, again.id, request);
    }
    throw e;
  }
}

/**
 * A file the library already holds. The photographer gets exactly the answer a new file gets (so the reply can't be
 * used to test whether a particular picture is in the library), the team's file counts stay true (nothing new was
 * stored), and the audit trail records which asset it matched. Nothing about the existing asset is returned or linked.
 */
async function ackDuplicate(linkId: string, batchId: string | null, m: DropMeta, assetId: string, request?: RequestContext): Promise<{ batchId: string; received: number }> {
  return dbClient.db.transaction(async (tx) => {
    const id = batchId ?? (await tx.insert(StudioDropUploads).values(await batchValues(linkId, m)).returning())[0].id;
    await auditLib(tx, publicCtx("studio.drop_link", request), "drop.duplicate_skipped", { type: "studio_asset", id: assetId }, { linkId, batchId: id });
    return { batchId: id, received: 1 };
  });
}

async function batchValues(linkId: string, m: DropMeta) {
  return { linkId, uploaderName: m.name.trim().slice(0, 80), contactEncrypted: m.phone.trim() ? await getFieldEncryptor().encrypt(m.phone.trim().slice(0, 30), CONTACT_CONTEXT) : null, consentClaim: m.consent, minors: m.minors, note: m.note.trim().slice(0, 500) };
}
