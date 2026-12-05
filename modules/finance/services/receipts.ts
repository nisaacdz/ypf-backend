/**
 * Receipt upload: validate → normalise → fingerprint → store → read with AI.
 *
 *  - The file type is sniffed from the bytes (the browser's claim is ignored).
 *    JPEG, PNG, WebP and PDF only, up to 8 MB.
 *  - Images are re-encoded with sharp: auto-rotated, at most 2000 px, JPEG.
 *    This strips EXIF/GPS metadata and anything hidden in the file.
 *  - sha256 (exact copy) and dHash (same receipt photographed again) are
 *    stored for duplicate detection across every claim in the entity.
 *  - If the receipt-reading AI feature is on, the AI pre-fills merchant,
 *    date, total, currency and a suggested account. If AI is off or fails,
 *    the upload still succeeds and the person types the details.
 */
import { createHash } from "crypto";
import { and, desc, eq, gte, inArray, notInArray, sql } from "drizzle-orm";
import { fileTypeFromBuffer } from "file-type";
import sharp from "sharp";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import { generateSignedDocumentPreviewUrl, storeDocumentFile } from "@/shared/utils/files";
import { generate, isAiFeatureEnabled, recordAuditEvent, type Actor, type AttachmentMediaType } from "@/modules/core/public";
import { Accounts, ExpenseClaims, ExpenseLines, Receipts } from "../db/schema";
import { dHashFromPixels, hammingDistance, NEAR_DUPLICATE_DISTANCE, normaliseMerchant } from "../domain/claimPolicy";
import { isMoney, normalise } from "../domain/money";
import { FinanceAi, type ReceiptExtraction } from "../ai";

export type ReceiptRow = typeof Receipts.$inferSelect;

export const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;
const ALLOWED: Record<string, AttachmentMediaType> = {
  "image/jpeg": "image/jpeg",
  "image/png": "image/png",
  "image/webp": "image/webp",
  "application/pdf": "application/pdf",
};

// ─── Storage (pluggable so tests don't need Azure) ──────────────────────────

export type ReceiptStorage = (file: { buffer: Buffer; mimetype: string; originalname: string }) => Promise<{ externalId: string }>;

let storage: ReceiptStorage = async (file) => {
  const meta = await storeDocumentFile({ ...file, size: file.buffer.length } as Express.Multer.File);
  return { externalId: meta.externalId };
};

export function setReceiptStorage(s: ReceiptStorage): void {
  storage = s;
}

// ─── Normalisation & fingerprints ───────────────────────────────────────────

export interface NormalisedReceipt {
  buffer: Buffer;
  mimeType: AttachmentMediaType;
  sha256: string;
  dhash: string | null;
}

export async function normaliseReceipt(input: Buffer): Promise<NormalisedReceipt> {
  if (input.length === 0) throw new ApiError("The file is empty", 400);
  if (input.length > MAX_RECEIPT_BYTES) throw new ApiError("Receipts must be 8 MB or smaller", 400);
  const sniffed = await fileTypeFromBuffer(input);
  const mime = sniffed ? ALLOWED[sniffed.mime] : undefined;
  if (!mime) throw new ApiError("Upload a photo (JPG, PNG, WebP) or a PDF of the receipt", 400, "UNSUPPORTED_FILE");

  if (mime === "application/pdf") {
    return { buffer: input, mimeType: mime, sha256: createHash("sha256").update(input).digest("hex"), dhash: null };
  }
  let buffer: Buffer;
  try {
    buffer = await sharp(input, { failOn: "error" })
      .rotate()
      .resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
  } catch {
    throw new ApiError("That image couldn't be read. Try taking the photo again.", 400, "UNREADABLE_IMAGE");
  }
  const pixels = await sharp(buffer).grayscale().resize(9, 8, { fit: "fill" }).raw().toBuffer();
  return {
    buffer,
    mimeType: "image/jpeg",
    sha256: createHash("sha256").update(buffer).digest("hex"),
    dhash: dHashFromPixels(pixels),
  };
}

// ─── Upload ─────────────────────────────────────────────────────────────────

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function cleanExtraction(x: ReceiptExtraction) {
  return {
    merchant: x.merchant?.trim().slice(0, 200) || null,
    receiptDate: x.receiptDate && DATE.test(x.receiptDate) ? x.receiptDate : null,
    total: x.total && isMoney(x.total.replace(/,/g, "")) ? normalise(x.total.replace(/,/g, "")) : null,
    currency: x.currency && /^[A-Z]{3}$/.test(x.currency) ? x.currency : null,
    receiptNumber: x.receiptNumber?.trim().slice(0, 100) || null,
  };
}

/** The uploader's file name, cleaned for display: no path, no control characters, at most 120 characters. */
export function displayName(original: string): string {
  const base = original.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
  return clean || "file";
}

export async function uploadReceipt(
  entityId: string,
  file: { buffer: Buffer; originalname: string },
  actor: Actor,
  purpose: "RECEIPT" | "ATTACHMENT" = "RECEIPT",
): Promise<{ receipt: ReceiptRow; duplicates: DuplicateMatch[]; suggestedAccountId: string | null }> {
  if (actor.type !== "USER") throw new ApiError("Receipts are uploaded by people", 400);
  const n = await normaliseReceipt(file.buffer);
  const ext = n.mimeType === "application/pdf" ? ".pdf" : ".jpg";
  const stored = await storage({ buffer: n.buffer, mimetype: n.mimeType, originalname: `receipt${ext}` });

  const [row] = await dbClient.db
    .insert(Receipts)
    .values({
      entityId,
      uploadedBy: actor.constituentId,
      documentExternalId: stored.externalId,
      mimeType: n.mimeType,
      size: n.buffer.length,
      sha256: n.sha256,
      dhash: n.dhash,
      fileName: displayName(file.originalname),
      purpose,
    })
    .returning();

  let receipt = row;
  let suggestedAccountId: string | null = null;
  if (purpose === "ATTACHMENT") {
    // Quotes and notes on a request aren't receipts: not read, not checked for duplicates.
    [receipt] = await dbClient.db.update(Receipts).set({ extractionStatus: "NONE" }).where(eq(Receipts.id, row.id)).returning();
  } else if (await isAiFeatureEnabled(FinanceAi.RECEIPT_EXTRACTION)) {
    const accounts = await dbClient.db
      .select({ id: Accounts.id, code: Accounts.code, name: Accounts.name })
      .from(Accounts)
      .where(and(eq(Accounts.entityId, entityId), eq(Accounts.type, "EXPENSE"), eq(Accounts.postable, true), eq(Accounts.active, true)));
    try {
      const r = await generate<ReceiptExtraction>({
        prompt: FinanceAi.RECEIPT_PROMPT,
        actor,
        input: `Read this receipt.\nExpense accounts to choose from:\n${accounts.map((a) => `${a.code} ${a.name}`).join("\n")}`,
        attachments: [{ label: "receipt", mediaType: n.mimeType, base64: n.buffer.toString("base64") }],
      });
      if (r.status === "OK" && r.data) {
        const c = cleanExtraction(r.data);
        suggestedAccountId = accounts.find((a) => a.code === r.data!.suggestedAccountCode)?.id ?? null;
        [receipt] = await dbClient.db
          .update(Receipts)
          .set({ extractionStatus: "DONE", extraction: r.data, aiInteractionId: r.interactionId === "unlogged" ? null : r.interactionId, ...c })
          .where(eq(Receipts.id, row.id))
          .returning();
      } else {
        [receipt] = await dbClient.db.update(Receipts).set({ extractionStatus: "FAILED", aiInteractionId: r.interactionId === "unlogged" ? null : r.interactionId }).where(eq(Receipts.id, row.id)).returning();
      }
    } catch (err) {
      const code = (err as ApiError).code;
      logger.warn({ err, receiptId: row.id }, "Receipt AI extraction did not run");
      [receipt] = await dbClient.db
        .update(Receipts)
        .set({ extractionStatus: code === "AI_UNAVAILABLE" || code === "AI_FEATURE_DISABLED" || code === "AI_QUOTA_EXCEEDED" ? "UNAVAILABLE" : "FAILED" })
        .where(eq(Receipts.id, row.id))
        .returning();
    }
  } else {
    [receipt] = await dbClient.db.update(Receipts).set({ extractionStatus: "UNAVAILABLE" }).where(eq(Receipts.id, row.id)).returning();
  }

  await recordAuditEvent(dbClient.db, {
    actor,
    module: "finance",
    action: "receipt.uploaded",
    resource: { type: "receipt", id: row.id },
    metadata: { size: n.buffer.length, mime: n.mimeType, purpose, extraction: receipt.extractionStatus },
  });
  return { receipt, duplicates: purpose === "ATTACHMENT" ? [] : await findDuplicates(receipt), suggestedAccountId };
}

// ─── Duplicates ─────────────────────────────────────────────────────────────

export interface DuplicateMatch {
  kind: "EXACT" | "NEAR";
  receiptId: string;
  claimId: string;
  claimNumber: string | null;
  reason: string;
}

/**
 * Other receipts in the entity that are already on an active claim and are
 * the same file (EXACT), the same photo (perceptual hash within 6 bits), or
 * the same merchant + date + total (NEAR).
 */
export async function findDuplicates(receipt: ReceiptRow, excludeClaimId?: string): Promise<DuplicateMatch[]> {
  const since = new Date(Date.now() - 400 * 86_400_000);
  const rows = await dbClient.db
    .select({ r: Receipts, claimId: ExpenseClaims.id, claimNumber: ExpenseClaims.number })
    .from(Receipts)
    .innerJoin(ExpenseLines, eq(ExpenseLines.receiptId, Receipts.id))
    .innerJoin(ExpenseClaims, eq(ExpenseLines.claimId, ExpenseClaims.id))
    .where(
      and(
        eq(Receipts.entityId, receipt.entityId),
        sql`${Receipts.id} <> ${receipt.id}`,
        gte(Receipts.createdAt, since),
        notInArray(ExpenseClaims.status, ["CANCELLED", "REJECTED"]),
        excludeClaimId ? sql`${ExpenseClaims.id} <> ${excludeClaimId}` : sql`true`,
      ),
    )
    .orderBy(desc(Receipts.createdAt))
    .limit(5000);

  const out: DuplicateMatch[] = [];
  for (const { r, claimId, claimNumber } of rows) {
    if (r.sha256 === receipt.sha256) {
      out.push({ kind: "EXACT", receiptId: r.id, claimId, claimNumber, reason: "identical file" });
    } else if (r.dhash && receipt.dhash && hammingDistance(r.dhash, receipt.dhash) <= NEAR_DUPLICATE_DISTANCE) {
      out.push({ kind: "NEAR", receiptId: r.id, claimId, claimNumber, reason: "the same photo" });
    } else if (
      receipt.total && r.total && receipt.receiptDate && r.receiptDate &&
      normalise(receipt.total) === normalise(r.total) &&
      receipt.receiptDate === r.receiptDate &&
      normaliseMerchant(receipt.merchant) !== "" &&
      normaliseMerchant(receipt.merchant) === normaliseMerchant(r.merchant)
    ) {
      out.push({ kind: "NEAR", receiptId: r.id, claimId, claimNumber, reason: "same merchant, date and total" });
    }
  }
  return out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "EXACT" ? -1 : 1));
}

export async function getReceipts(ids: string[]): Promise<Map<string, ReceiptRow>> {
  if (ids.length === 0) return new Map();
  const rows = await dbClient.db.select().from(Receipts).where(inArray(Receipts.id, ids));
  return new Map(rows.map((r) => [r.id, r]));
}

/** What screens show for a receipt: the AI reading (if any) and a short-lived link to the file. */
export interface ReceiptView {
  id: string;
  fileName: string;
  mimeType: string;
  previewUrl: string | null;
  extractionStatus: string;
  extraction: {
    merchant: string | null;
    date: string | null;
    total: string | null;
    currency: string | null;
    receiptNumber: string | null;
    suggestedAccountCode: string | null;
    confidence: Record<string, number>;
    notes: string[];
  } | null;
}

const PREVIEW_SECONDS = 10 * 60;

/** Callers must have checked the person may see the document the receipt belongs to. */
export async function receiptView(r: ReceiptRow): Promise<ReceiptView> {
  const x = r.extractionStatus === "DONE" ? (r.extraction as ReceiptExtraction | null) : null;
  let previewUrl: string | null = null;
  try {
    previewUrl = await generateSignedDocumentPreviewUrl(r.documentExternalId, { expireSeconds: PREVIEW_SECONDS });
  } catch (err) {
    logger.warn({ err, receiptId: r.id }, "Couldn't sign a receipt preview link");
  }
  return {
    id: r.id,
    fileName: r.fileName ?? (r.mimeType === "application/pdf" ? "receipt.pdf" : "receipt.jpg"),
    mimeType: r.mimeType,
    previewUrl,
    extractionStatus: r.extractionStatus,
    extraction: x
      ? {
          merchant: r.merchant ?? x.merchant,
          date: r.receiptDate ?? x.receiptDate,
          total: r.total ? normalise(r.total) : x.total,
          currency: r.currency ?? x.currency,
          receiptNumber: r.receiptNumber ?? x.receiptNumber,
          suggestedAccountCode: x.suggestedAccountCode,
          confidence: { merchant: x.confidence.merchant, date: x.confidence.receiptDate, total: x.confidence.total },
          notes: x.notes ? [x.notes] : [],
        }
      : null,
  };
}
