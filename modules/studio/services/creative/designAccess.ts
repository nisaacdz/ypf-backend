/** Loading a design and deciding who may see it (shared by designs, comments, templates and the brand check). */
import { eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { StudioDesigns, type SceneJson, type VariantJson } from "../../db/schema";
import type { Caller } from "./access";
import { assetsInScope } from "./hooks";

export type DesignRow = typeof StudioDesigns.$inferSelect;

export async function loadDesign(id: string): Promise<DesignRow> {
  const [row] = await dbClient.db.select().from(StudioDesigns).where(eq(StudioDesigns.id, id));
  if (!row) throw new ApiError("Design not found", 404);
  return row;
}

/** Every library photo a set of variants uses (first page and later pages). */
export function assetIdsOf(variants: VariantJson[]): string[] {
  const ids = new Set<string>();
  for (const v of variants) for (const el of [v.scene, ...(v.pages ?? [])].flat() as SceneJson[]) if (typeof el.assetId === "string" && el.assetId) ids.add(el.assetId);
  return [...ids];
}

/** Everyone on the team sees every design. A volunteer sees their own, and others whose photos are all in their chapter or project. */
export async function visibleTo(c: Caller, d: DesignRow): Promise<boolean> {
  if (!c.scoped || d.ownerId === c.userId) return true;
  const ids = assetIdsOf(d.variants);
  return ids.length > 0 && (await assetsInScope(c.userId, ids));
}
