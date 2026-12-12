/**
 * Consent sign sheets: a link for the people at an event to sign consent on their own phone.
 * The drawn signature is the evidence. Children sign through a parent or guardian. The sheet
 * expires and can be switched off; everything it records goes in the register like any consent.
 */
import { desc, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { RequestContext } from "@/modules/core/public";
import { StudioSignSheets } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { storeBlob } from "../blobs";
import { accessFor, hasGlobal, isOversightViewer, readAccessFor, type Viewer } from "./access";
import { auditLib, publicCtx } from "./audit";
import { looksSigned } from "./evidence";
import { eventFor, eventNames } from "./events";
import { recordSigned, type SignInput } from "./people";
import { DEAD_LINK, clampDays, hashToken, newToken, openToken } from "./tokens";

const CONTEXT = "studio.sign_sheet_token";
const MAX_SIGNED = 1000;
/** A drawn signature is a small picture; anything with more pixels than this is not one. */
const MAX_SIGNATURE_PIXELS = 4_000_000;

/** Decodes and re-encodes the drawn signature, so what is stored is a real picture of bounded size and nothing else. */
async function cleanSignature(raw: Buffer): Promise<Buffer> {
  try {
    return await sharp(raw, { limitInputPixels: MAX_SIGNATURE_PIXELS, failOn: "error" }).png().toBuffer();
  } catch {
    throw new ApiError("That signature couldn't be read. Please sign again.", 422, "BAD_SIGNATURE");
  }
}

export interface SignSheetDto {
  token: string;
  eventId: string | null;
  label: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  signed: number;
}

export async function createSignSheet(v: Viewer, eventId: string | null, label: string, days: number): Promise<SignSheetDto> {
  const access = accessFor(v, P.CONSENT_EDIT);
  const ev = eventId ? await eventFor(access, eventId) : null;
  const t = await newToken("cs", CONTEXT);
  return dbClient.db.transaction(async (tx) => {
    const [r] = await tx
      .insert(StudioSignSheets)
      .values({ tokenHash: t.hash, tokenEncrypted: t.encrypted, eventId: ev?.id ?? null, label: label.trim().slice(0, 120) || ev?.name || "Consent sign sheet", createdBy: v.constituentId, expiresAt: new Date(Date.now() + clampDays(days) * 86_400_000) })
      .returning();
    await auditLib(tx, v, "sign_sheet.created", { type: "studio_sign_sheet", id: r.id }, { eventId: ev?.id ?? null, expiresAt: r.expiresAt.toISOString() });
    return { token: t.token, eventId: r.eventId, label: r.label, createdBy: v.constituentId, createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString(), revokedAt: null, signed: 0 };
  });
}

export async function listSignSheets(v: Viewer): Promise<SignSheetDto[]> {
  const access = readAccessFor(v, P.CONSENT_EDIT);
  const own = access.global ? undefined : eq(StudioSignSheets.createdBy, v.constituentId);
  // Oversight sees the sheets but never the live address: that is what lets someone sign.
  const seeToken = hasGlobal(v, P.CONSENT_EDIT) || !isOversightViewer(v);
  const rows = await dbClient.db.select().from(StudioSignSheets).where(own).orderBy(desc(StudioSignSheets.createdAt)).limit(200);
  return Promise.all(
    rows.map(async (r) => ({
      token: !r.revokedAt && r.expiresAt.getTime() > Date.now() ? (seeToken ? await openToken(r.tokenEncrypted, CONTEXT) : `hidden-${r.id}`) : `ended-${r.id}`,
      eventId: r.eventId,
      label: r.label,
      createdBy: r.createdBy ?? "system",
      createdAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      revokedAt: r.revokedAt?.toISOString() ?? null,
      signed: r.signed,
    })),
  );
}

export async function revokeSignSheet(v: Viewer, token: string): Promise<void> {
  accessFor(v, P.CONSENT_EDIT);
  const [r] = await dbClient.db.select().from(StudioSignSheets).where(eq(StudioSignSheets.tokenHash, hashToken(token))).limit(1);
  if (!r || r.revokedAt || (!hasGlobal(v, P.CONSENT_EDIT) && r.createdBy !== v.constituentId)) return;
  await dbClient.db.transaction(async (tx) => {
    await tx.update(StudioSignSheets).set({ revokedAt: new Date() }).where(eq(StudioSignSheets.id, r.id));
    await auditLib(tx, v, "sign_sheet.revoked", { type: "studio_sign_sheet", id: r.id });
  });
}

async function liveSheet(token: string) {
  const [r] = await dbClient.db.select().from(StudioSignSheets).where(eq(StudioSignSheets.tokenHash, hashToken(token))).limit(1);
  if (!r || r.revokedAt || r.expiresAt.getTime() <= Date.now()) throw new ApiError(DEAD_LINK, 410, "LINK_DEAD");
  return r;
}

/** Refuses a dead link before the request body is read, so a guess can't make the server buffer an upload. */
export async function assertSheetLive(token: string): Promise<void> {
  await liveSheet(token);
}

export async function signSheetInfo(token: string) {
  const r = await liveSheet(token);
  const ev = r.eventId ? (await eventNames([r.eventId])).get(r.eventId) : undefined;
  return { label: r.label, event: ev ? { name: ev.name, date: ev.date, place: ev.place } : null, expiresAt: r.expiresAt.toISOString() };
}

/** Someone signs on their own phone. Returns nothing about the register. */
export async function submitSignature(token: string, signature: Buffer, i: Omit<SignInput, "eventId">, request?: RequestContext): Promise<void> {
  const sheet = await liveSheet(token);
  if (sheet.signed >= MAX_SIGNED) throw new ApiError("This sheet is full. Ask the media team for a new one.", 422, "LINK_FULL");
  if (!looksSigned(signature)) throw new ApiError("Please sign in the box.", 422);
  const picture = await cleanSignature(signature);
  await dbClient.db.transaction(async (tx) => {
    const blob = await storeBlob(picture, null, { allow: ["image"], db: tx });
    const id = await recordSigned(tx, null, { ...i, eventId: sheet.eventId }, blob.id, `Signed on own device via event link${sheet.label ? ` (${sheet.label})` : ""} · ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`, "Signed by the person on their own device", sheet.id);
    await tx.update(StudioSignSheets).set({ signed: sql`${StudioSignSheets.signed} + 1` }).where(eq(StudioSignSheets.id, sheet.id));
    await auditLib(tx, publicCtx("studio.sign_sheet", request), "consent.signed", { type: "studio_consent_person", id }, { sheetId: sheet.id, scopes: i.scopes, isMinor: i.isMinor });
  });
}
