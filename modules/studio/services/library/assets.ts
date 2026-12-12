/**
 * Reading and organising the library: list and search, one asset with the people in it,
 * titles, tags, event, archive, albums, bulk changes and deletion. Volunteers only reach
 * media of their own chapter or project.
 */
import { and, desc, eq, exists, ilike, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { DbOrTx } from "@/modules/core/public";
import { StudioAssetTags, StudioAssetUsage, StudioAssetVersions, StudioAssets, StudioCollectionItems, StudioCollections } from "../../db/schema";
import { SCOPES, computeAssetStatus, type ConsentScope, type ConsentStatus } from "../../domain/consent";
import { StudioPermissions as P } from "../../policies";
import { loadConsentFacts } from "../consent";
import { deleteBlob } from "../blobs";
import { accessFor, andScope, hasGlobal, inScope, type Access, type Viewer } from "./access";
import { assetDtos, type AssetDto } from "./assetDto";
import { auditLib } from "./audit";
import { eventFor } from "./events";
import { peopleDtos, type ConsentPersonDto } from "./peopleDto";

export interface AssetFilter {
  q?: string;
  eventId?: string;
  kind?: "photo" | "video" | "graphic";
  consent?: ConsentStatus;
  collection?: string;
  archived?: boolean;
  limit: number;
}

const normaliseTag = (t: string) => t.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 40);

export async function listAssets(v: Viewer, f: AssetFilter): Promise<AssetDto[]> {
  const access = accessFor(v, P.LIBRARY_READ);
  const conds: (SQL | undefined)[] = [f.archived ? isNotNull(StudioAssets.archivedAt) : isNull(StudioAssets.archivedAt)];
  if (f.eventId) conds.push(eq(StudioAssets.umsEventId, f.eventId));
  if (f.kind) conds.push(eq(StudioAssets.kind, f.kind));
  if (f.consent) conds.push(eq(StudioAssets.consentStatus, f.consent));
  if (f.collection) {
    conds.push(exists(dbClient.db.select({ x: sql`1` }).from(StudioCollectionItems).innerJoin(StudioCollections, eq(StudioCollections.id, StudioCollectionItems.collectionId)).where(and(eq(StudioCollectionItems.assetId, StudioAssets.id), sql`lower(${StudioCollections.name}) = lower(${f.collection})`))));
  }
  if (f.q?.trim()) {
    const like = `%${f.q.trim().replace(/[%_\\]/g, "\\$&")}%`;
    conds.push(or(ilike(StudioAssets.title, like), ilike(StudioAssets.credit, like), ilike(StudioAssets.placeText, like), exists(dbClient.db.select({ x: sql`1` }).from(StudioAssetTags).where(and(eq(StudioAssetTags.assetId, StudioAssets.id), ilike(StudioAssetTags.tag, like))))));
  }
  const rows = await dbClient.db.select().from(StudioAssets).where(andScope(access, ...conds)).orderBy(desc(StudioAssets.createdAt)).limit(f.limit);
  return assetDtos(v, rows);
}

/** The asset row, or 404 when it doesn't exist or is outside what this person reaches (we don't say which). */
export async function visibleAsset(v: Viewer, id: string, permission: string = P.LIBRARY_READ, db: DbOrTx = dbClient.db): Promise<{ row: typeof StudioAssets.$inferSelect; access: Access }> {
  const access = accessFor(v, permission);
  const [row] = await db.select().from(StudioAssets).where(eq(StudioAssets.id, id)).limit(1);
  if (!row || !inScope(access, row)) throw new ApiError("Not found", 404);
  return { row, access };
}

export async function getAsset(v: Viewer, id: string): Promise<AssetDto & { people: ConsentPersonDto[]; statusByScope: Record<ConsentScope, ConsentStatus> }> {
  const { row } = await visibleAsset(v, id);
  const [dto] = await assetDtos(v, [row]);
  const personIds = [...new Set([...dto.faces.map((f) => f.personId).filter((x): x is string => !!x), ...(dto.groupConsentId ? [dto.groupConsentId] : [])])];
  const { assets, people } = await loadConsentFacts([id]);
  const fact = assets.get(id)!;
  const statusByScope = Object.fromEntries(SCOPES.map((s) => [s, computeAssetStatus(fact, people, s).status])) as Record<ConsentScope, ConsentStatus>;
  return { ...dto, people: await peopleDtos(v, personIds), statusByScope };
}

export interface AssetPatch {
  title?: string;
  tags?: string[];
  eventId?: string | null;
  archived?: boolean;
  collections?: string[];
}

async function albumIds(tx: DbOrTx, names: string[], ownerId: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of [...new Set(names.map((n) => n.trim()).filter(Boolean))]) {
    const [found] = await tx.select({ id: StudioCollections.id }).from(StudioCollections).where(sql`lower(${StudioCollections.name}) = lower(${name})`).limit(1);
    if (found) out.push(found.id);
    else out.push((await tx.insert(StudioCollections).values({ name, ownerId }).returning({ id: StudioCollections.id }))[0].id);
  }
  return out;
}

async function applyPatch(tx: DbOrTx, v: Viewer, access: Access, row: typeof StudioAssets.$inferSelect, p: AssetPatch): Promise<string[]> {
  const changed: string[] = [];
  const set: Partial<typeof StudioAssets.$inferInsert> = { updatedAt: new Date() };
  if (p.title !== undefined && p.title.trim()) { set.title = p.title.trim().slice(0, 200); changed.push("title"); }
  if (p.eventId !== undefined) {
    if (p.eventId === null) set.umsEventId = null;
    else {
      const ev = await eventFor(access, p.eventId);
      Object.assign(set, { umsEventId: ev.id, chapterId: ev.chapterId ?? row.chapterId, projectId: ev.projectId ?? row.projectId, placeText: ev.place || row.placeText });
    }
    changed.push("event");
  }
  if (p.archived !== undefined) { set.archivedAt = p.archived ? (row.archivedAt ?? new Date()) : null; changed.push(p.archived ? "archived" : "restored"); }
  await tx.update(StudioAssets).set(set).where(eq(StudioAssets.id, row.id));

  if (p.tags) {
    const wanted = [...new Set(p.tags.map(normaliseTag).filter(Boolean))].slice(0, 40);
    const existing = await tx.select().from(StudioAssetTags).where(eq(StudioAssetTags.assetId, row.id));
    const drop = existing.filter((t) => !wanted.includes(t.tag)).map((t) => t.id);
    if (drop.length) await tx.delete(StudioAssetTags).where(inArray(StudioAssetTags.id, drop));
    const fresh = wanted.filter((t) => !existing.some((e) => e.tag === t));
    if (fresh.length) await tx.insert(StudioAssetTags).values(fresh.map((tag) => ({ assetId: row.id, tag, source: "person" as const, confidence: 100 })));
    changed.push("tags");
  }
  if (p.collections) {
    const ids = await albumIds(tx, p.collections, v.constituentId);
    await tx.delete(StudioCollectionItems).where(eq(StudioCollectionItems.assetId, row.id));
    if (ids.length) await tx.insert(StudioCollectionItems).values(ids.map((collectionId) => ({ collectionId, assetId: row.id })));
    changed.push("albums");
  }
  return changed;
}

export async function updateAsset(v: Viewer, id: string, patch: AssetPatch): Promise<void> {
  const { row, access } = await visibleAsset(v, id, P.EDIT);
  await dbClient.db.transaction(async (tx) => {
    const changed = await applyPatch(tx, v, access, row, patch);
    await auditLib(tx, v, "asset.updated", { type: "studio_asset", id }, { changed });
  });
}

export interface BulkOp {
  addTags?: string[];
  removeTags?: string[];
  collection?: string;
  eventId?: string | null;
  archived?: boolean;
}

/** One change across many assets; assets outside the person's scope are skipped, and the count says how many changed. */
export async function bulkAssets(v: Viewer, ids: string[], op: BulkOp): Promise<number> {
  const access = accessFor(v, P.EDIT);
  const unique = [...new Set(ids)];
  const rows = (await dbClient.db.select().from(StudioAssets).where(inArray(StudioAssets.id, unique))).filter((r) => inScope(access, r));
  const ev = op.eventId ? await eventFor(access, op.eventId) : null;
  await dbClient.db.transaction(async (tx) => {
    for (const row of rows) {
      const set: Partial<typeof StudioAssets.$inferInsert> = { updatedAt: new Date() };
      if (op.eventId !== undefined) {
        set.umsEventId = ev?.id ?? null;
        if (ev) Object.assign(set, { chapterId: ev.chapterId ?? row.chapterId, projectId: ev.projectId ?? row.projectId, placeText: ev.place || row.placeText });
      }
      if (op.archived !== undefined) set.archivedAt = op.archived ? (row.archivedAt ?? new Date()) : null;
      await tx.update(StudioAssets).set(set).where(eq(StudioAssets.id, row.id));
      const add = [...new Set((op.addTags ?? []).map(normaliseTag).filter(Boolean))];
      if (add.length) await tx.insert(StudioAssetTags).values(add.map((tag) => ({ assetId: row.id, tag, source: "person" as const, confidence: 100 }))).onConflictDoNothing();
      const remove = (op.removeTags ?? []).map(normaliseTag).filter(Boolean);
      if (remove.length) await tx.delete(StudioAssetTags).where(and(eq(StudioAssetTags.assetId, row.id), inArray(StudioAssetTags.tag, remove)));
      if (op.collection?.trim()) {
        const [cid] = await albumIds(tx, [op.collection], v.constituentId);
        await tx.insert(StudioCollectionItems).values({ collectionId: cid, assetId: row.id }).onConflictDoNothing();
      }
    }
    await auditLib(tx, v, "asset.bulk_updated", { type: "studio_library", id: rows[0]?.id ?? "none" }, { count: rows.length, assetIds: rows.map((r) => r.id).slice(0, 100), op: { ...op, eventId: op.eventId === undefined ? undefined : (op.eventId ?? null) } });
  });
  return rows.length;
}

/** Deletes media that isn't used anywhere. Used media is archived instead, so designs and posts keep working. */
export async function deleteAsset(v: Viewer, id: string): Promise<void> {
  if (!hasGlobal(v, P.LIBRARY_DELETE)) throw new ApiError("The comms team deletes media; you can archive it instead.", 403, "NO_GRANT");
  const [row] = await dbClient.db.select().from(StudioAssets).where(eq(StudioAssets.id, id)).limit(1);
  if (!row) return;
  const used = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(StudioAssetUsage).where(eq(StudioAssetUsage.assetId, id));
  if (used[0].n > 0) throw new ApiError(`It's used in ${used[0].n} design(s), video(s) or post(s). Archive it instead, so those keep working.`, 409, "ASSET_IN_USE");
  await dbClient.db.transaction(async (tx) => {
    const versionBlobs = (await tx.select({ b: StudioAssetVersions.blobId }).from(StudioAssetVersions).where(eq(StudioAssetVersions.assetId, id))).map((x) => x.b).filter((b): b is string => !!b);
    await tx.delete(StudioAssets).where(eq(StudioAssets.id, id));
    for (const blob of [row.blobOriginal, row.blobPoster, ...versionBlobs]) if (blob) await deleteBlob(blob, tx);
    await auditLib(tx, v, "asset.deleted", { type: "studio_asset", id }, { kind: row.kind, bytes: row.bytes });
  });
}

/** Names of albums that hold something this person can see. */
export async function listCollections(v: Viewer): Promise<string[]> {
  const access = accessFor(v, P.LIBRARY_READ);
  const rows = await dbClient.db
    .selectDistinct({ name: StudioCollections.name })
    .from(StudioCollections)
    .innerJoin(StudioCollectionItems, eq(StudioCollectionItems.collectionId, StudioCollections.id))
    .innerJoin(StudioAssets, eq(StudioAssets.id, StudioCollectionItems.assetId))
    .where(andScope(access));
  return rows.map((r) => r.name).sort((a, b) => a.localeCompare(b));
}
