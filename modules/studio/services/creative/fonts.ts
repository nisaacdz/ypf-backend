/**
 * Brand fonts and the pictures and sounds that designs and videos embed.
 * Files live in studio.blobs; these rows say who may open them (see mediaAccess.ts).
 */
import { eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent } from "@/modules/core/public";
import { StudioCreativeMedia, StudioFonts } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { deleteBlob, readBlob, storeBlob } from "../blobs";
import type { Caller } from "./access";
import { canOpenFont, canOpenMedia } from "./mediaAccess";

export interface BrandFontDto { id: string; name: string; createdBy: string | null; createdAt: string }

const toFont = (r: typeof StudioFonts.$inferSelect): BrandFontDto => ({ id: r.id, name: r.name, createdBy: r.createdBy, createdAt: r.createdAt.toISOString() });

export async function listFonts(c: Caller): Promise<BrandFontDto[]> {
  c.need(P.LIBRARY_READ);
  return (await dbClient.db.select().from(StudioFonts).orderBy(StudioFonts.name)).map(toFont);
}

export async function addFont(c: Caller, name: string, file: { buffer: Buffer }): Promise<BrandFontDto> {
  c.need(P.EDIT);
  if (name.trim().length < 2) throw new ApiError("Name the font", 422);
  let blob;
  try {
    blob = await storeBlob(file.buffer, c.userId, { allow: ["font"] });
  } catch (err) {
    if (err instanceof ApiError && err.code === "UNSUPPORTED_FILE") throw new ApiError("That isn't a font file. Use a .ttf, .otf, .woff or .woff2 file.", 400, "UNSUPPORTED_FILE");
    throw err;
  }
  try {
    return await dbClient.db.transaction(async (tx) => {
      const [row] = await tx.insert(StudioFonts).values({ name: name.trim(), blobId: blob.id, createdBy: c.userId }).returning();
      await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "font.added", resource: { type: "font", id: row.id }, after: { name: row.name, bytes: blob.bytes }, request: c.request });
      return toFont(row);
    });
  } catch (err) {
    await deleteBlob(blob.id);
    if ((err as { code?: string; cause?: { code?: string } }).code === "23505" || (err as { cause?: { code?: string } }).cause?.code === "23505") throw new ApiError("A font with that name is already there", 409, "DUPLICATE");
    throw err;
  }
}

/** Only the person who added a font, or the comms lead, can remove it. */
export async function deleteFont(c: Caller, id: string): Promise<void> {
  c.need(P.EDIT);
  const [f] = await dbClient.db.select().from(StudioFonts).where(eq(StudioFonts.id, id));
  if (!f) return;
  if (f.createdBy !== c.userId && !c.isLead) throw new ApiError("Only the person who added it, or the comms lead, can remove it", 403);
  await dbClient.db.transaction(async (tx) => {
    await tx.delete(StudioFonts).where(eq(StudioFonts.id, id));
    await deleteBlob(f.blobId, tx);
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "font.removed", resource: { type: "font", id }, before: { name: f.name }, request: c.request });
  });
}

export async function openFont(c: Caller, id: string) {
  c.need(P.LIBRARY_READ);
  const [f] = await dbClient.db.select().from(StudioFonts).where(eq(StudioFonts.id, id));
  // The same 404 whether the font is missing or not theirs to open.
  const blob = f && (await canOpenFont(c, f.name)) ? await readBlob(f.blobId) : null;
  if (!blob) throw new ApiError("Not found", 404);
  return blob;
}

// ── Embedded pictures and sounds ────────────────────────────────────────────

export async function addMedia(c: Caller, file: { buffer: Buffer }): Promise<{ id: string; kind: "image" | "audio"; mime: string; bytes: number }> {
  c.need(P.EDIT);
  const blob = await storeBlob(file.buffer, c.userId, { allow: ["image", "audio"] });
  const kind = blob.kind === "audio" ? "audio" : "image";
  const [row] = await dbClient.db.insert(StudioCreativeMedia).values({ blobId: blob.id, kind, uploadedBy: c.userId }).returning();
  return { id: row.id, kind, mime: blob.mime, bytes: blob.bytes };
}

export async function openMedia(c: Caller, id: string) {
  c.need(P.LIBRARY_READ);
  const [m] = await dbClient.db.select().from(StudioCreativeMedia).where(eq(StudioCreativeMedia.id, id));
  const blob = m && (await canOpenMedia(c, m.id, m.uploadedBy)) ? await readBlob(m.blobId) : null;
  if (!blob) throw new ApiError("Not found", 404);
  return blob;
}
