/**
 * Where media is used. The creative and publishing areas call these as designs, videos and posts
 * start or stop using an asset; the library shows the list on the asset, and refuses to delete anything used.
 */
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import type { DbOrTx } from "@/modules/core/public";
import { StudioAssetUsage } from "../../db/schema";

export type UsageKind = "design" | "video" | "post";

/** Replaces the assets a design, video or post uses. */
export async function setAssetUsage(kind: UsageKind, refId: string, title: string, assetIds: string[], db: DbOrTx = dbClient.db): Promise<void> {
  await db.delete(StudioAssetUsage).where(and(eq(StudioAssetUsage.usedInKind, kind), eq(StudioAssetUsage.usedInId, refId)));
  const ids = [...new Set(assetIds)];
  if (ids.length) await db.insert(StudioAssetUsage).values(ids.map((assetId) => ({ assetId, usedInKind: kind, usedInId: refId, title }))).onConflictDoNothing();
}

/** A design, video or post was deleted. */
export async function clearAssetUsage(kind: UsageKind, refId: string, db: DbOrTx = dbClient.db): Promise<void> {
  await db.delete(StudioAssetUsage).where(and(eq(StudioAssetUsage.usedInKind, kind), eq(StudioAssetUsage.usedInId, refId)));
}
