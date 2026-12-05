/**
 * Employee documents in YPF People: contracts, IDs, certificates, tax and
 * SSNIT papers, medical notes.
 *
 *  · Files are checked from their bytes (PDF or a photo, up to 8 MB) and
 *    stored like Finance's receipts; links to open them expire after minutes.
 *  · Staff add their own; HR adds anyone's. What staff add, HR checks (never
 *    something they uploaded themselves); what HR adds counts as checked.
 *  · Who sees them: the person and HR; auditors too, except medical ones.
 */
import { createHash } from "crypto";
import { desc, eq } from "drizzle-orm";
import { fileTypeFromBuffer } from "file-type";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { generateSignedDocumentPreviewUrl, storeDocumentFile } from "@/shared/utils/files";
import { recordAuditEvent, type Actor, type RequestContext } from "@/modules/core/public";
import { EmployeeDocuments, Employees, PeopleFiles } from "../db/schema";
import { needManage, needStaff, type Viewer } from "./records";

export const MAX_FILE_BYTES = 8 * 1024 * 1024;
const ALLOWED: Record<string, string> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "application/pdf": ".pdf" };
const CATEGORIES = ["CONTRACT", "ID", "CERTIFICATE", "STATUTORY", "MEDICAL", "LETTER", "OTHER"] as const;
export type DocumentCategory = (typeof CATEGORIES)[number];

// ─── Storage (pluggable so tests don't need Azure) ──────────────────────────

export type PeopleStorage = (file: { buffer: Buffer; mimetype: string; originalname: string }) => Promise<{ externalId: string }>;
let storage: PeopleStorage = async (file) => {
  const meta = await storeDocumentFile({ ...file, size: file.buffer.length } as Express.Multer.File);
  return { externalId: meta.externalId };
};
let linkFor = (externalId: string) => generateSignedDocumentPreviewUrl(externalId, { expireSeconds: 300 });
export function setPeopleStorage(s: PeopleStorage, link?: (externalId: string) => Promise<string>) {
  storage = s;
  if (link) linkFor = link;
}

/** Any staff member uploads a file (then attaches it to a document). */
export async function uploadPeopleFile(v: Viewer, file: { buffer: Buffer; originalname: string }, actor: Actor, request?: RequestContext) {
  needStaff(v);
  if (file.buffer.length > MAX_FILE_BYTES) throw new ApiError("Files can be up to 8 MB", 413);
  const sniffed = await fileTypeFromBuffer(file.buffer);
  const ext = sniffed ? ALLOWED[sniffed.mime] : undefined;
  if (!sniffed || !ext) throw new ApiError("Upload a PDF or a photo (JPG, PNG, WebP)", 400, "UNSUPPORTED_FILE");
  const stored = await storage({ buffer: file.buffer, mimetype: sniffed.mime, originalname: `document${ext}` });
  const fileName = (file.originalname || `document${ext}`).replace(/[\\/\r\n]/g, "_").slice(0, 160);
  const [row] = await dbClient.db
    .insert(PeopleFiles)
    .values({ uploadedBy: v.constituentId, externalId: stored.externalId, mimeType: sniffed.mime, size: file.buffer.length, sha256: createHash("sha256").update(file.buffer).digest("hex"), fileName })
    .returning();
  await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "file.uploaded", resource: { type: "hr_file", id: row.id }, metadata: { size: row.size, mime: row.mimeType }, request });
  return { id: row.id, fileName: row.fileName };
}

// ─── Documents ──────────────────────────────────────────────────────────────

type DocRow = typeof EmployeeDocuments.$inferSelect;

function canSee(v: Viewer, d: Pick<DocRow, "employeeId" | "restricted">) {
  return d.employeeId === v.employeeId || v.manage || (v.audit && !d.restricted);
}

async function views(rows: DocRow[]) {
  const [staff, files] = await Promise.all([
    dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees),
    dbClient.db.select({ id: PeopleFiles.id, fileName: PeopleFiles.fileName }).from(PeopleFiles),
  ]);
  const name = new Map(staff.map((e) => [e.id, e.name]));
  const file = new Map(files.map((f) => [f.id, f.fileName]));
  return rows.map((d) => ({
    id: d.id,
    employeeId: d.employeeId,
    employeeName: name.get(d.employeeId) ?? "",
    category: d.category as DocumentCategory,
    name: d.name,
    fileName: d.fileId ? (file.get(d.fileId) ?? "") : "",
    hasFile: Boolean(d.fileId),
    uploadedAt: d.uploadedAt.toISOString(),
    uploadedBy: d.uploadedBy,
    expiresAt: d.expiresAt,
    status: d.status as "PENDING_CHECK" | "VERIFIED" | "REJECTED",
    checkedBy: d.checkedBy,
    note: d.note,
    restricted: d.restricted,
  }));
}

/** Someone's documents, or (HR, no employee given) everyone's. */
export async function listDocuments(v: Viewer, employeeId?: string) {
  needStaff(v);
  if (!employeeId && v.manage) return views(await dbClient.db.select().from(EmployeeDocuments).orderBy(desc(EmployeeDocuments.uploadedAt)).limit(1000));
  const target = employeeId ?? v.employeeId;
  if (!target) return [];
  if (target !== v.employeeId && !v.manage && !v.audit) throw new ApiError("Only HR and the person can see their documents", 403, "FORBIDDEN");
  const rows = await dbClient.db.select().from(EmployeeDocuments).where(eq(EmployeeDocuments.employeeId, target)).orderBy(desc(EmployeeDocuments.uploadedAt));
  return views(rows.filter((d) => canSee(v, d)));
}

export async function addDocument(
  v: Viewer,
  input: { employeeId?: string; category: DocumentCategory; name: string; fileId: string; expiresAt: string | null },
  actor: Actor,
  request?: RequestContext,
) {
  needStaff(v);
  const target = input.employeeId ?? v.employeeId;
  if (!target) throw new ApiError("You don't have an employee record", 404);
  if (target !== v.employeeId) needManage(v);
  if (!CATEGORIES.includes(input.category)) throw new ApiError("Choose what kind of document it is", 422);
  if (input.name.trim().length < 2) throw new ApiError("Name the document", 422);
  if (input.expiresAt && !/^\d{4}-\d{2}-\d{2}$/.test(input.expiresAt)) throw new ApiError("Expiry date is YYYY-MM-DD", 422);
  const [file] = await dbClient.db.select().from(PeopleFiles).where(eq(PeopleFiles.id, input.fileId));
  if (!file || file.uploadedBy !== v.constituentId) throw new ApiError("Upload the file first", 422);
  const [taken] = await dbClient.db.select({ id: EmployeeDocuments.id }).from(EmployeeDocuments).where(eq(EmployeeDocuments.fileId, file.id));
  if (taken) throw new ApiError("That file is already on a document", 409);
  const [e] = await dbClient.db.select({ id: Employees.id, name: Employees.name }).from(Employees).where(eq(Employees.id, target));
  if (!e) throw new ApiError("Employee not found", 404);
  const byHr = v.manage && target !== v.employeeId;
  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(EmployeeDocuments)
      .values({
        employeeId: target,
        category: input.category,
        name: input.name.trim(),
        fileId: file.id,
        uploadedBy: v.constituentId,
        expiresAt: input.expiresAt || null,
        status: byHr ? "VERIFIED" : "PENDING_CHECK",
        checkedBy: byHr ? v.constituentId : null,
        checkedAt: byHr ? new Date() : null,
        restricted: input.category === "MEDICAL",
      })
      .returning();
    await recordAuditEvent(tx, { actor, module: "hr", action: "document.uploaded", resource: { type: "hr_document", id: row.id }, metadata: { employeeId: target, category: row.category, name: row.name }, request });
    return (await views([row]))[0];
  });
}

/** HR checks a document staff uploaded: fine, or ask for another copy (with a note). */
export async function checkDocument(v: Viewer, id: string, ok: boolean, note: string, actor: Actor, request?: RequestContext) {
  needManage(v);
  if (!ok && note.trim().length < 3) throw new ApiError("Say what's wrong so they can fix it", 422);
  return dbClient.db.transaction(async (tx) => {
    const [d] = await tx.select().from(EmployeeDocuments).where(eq(EmployeeDocuments.id, id)).for("update");
    if (!d) throw new ApiError("Document not found", 404);
    if (d.status !== "PENDING_CHECK") throw new ApiError("This has already been checked", 409);
    if (d.uploadedBy === v.constituentId || d.employeeId === v.employeeId) throw new ApiError("Someone else checks documents you uploaded", 403, "SOD_SELF");
    await tx
      .update(EmployeeDocuments)
      .set({ status: ok ? "VERIFIED" : "REJECTED", checkedBy: v.constituentId, checkedAt: new Date(), note: note.trim() || null })
      .where(eq(EmployeeDocuments.id, id));
    await recordAuditEvent(tx, { actor, module: "hr", action: ok ? "document.verified" : "document.rejected", resource: { type: "hr_document", id }, metadata: { employeeId: d.employeeId, name: d.name }, reason: note.trim() || undefined, request });
  });
}

/** A short-lived link to open the file (for whoever may see the document). */
export async function documentLink(v: Viewer, id: string, actor: Actor, request?: RequestContext) {
  needStaff(v);
  const [d] = await dbClient.db.select().from(EmployeeDocuments).where(eq(EmployeeDocuments.id, id));
  if (!d || !canSee(v, d)) throw new ApiError("Document not found", 404);
  if (!d.fileId) throw new ApiError("This document has no file", 404);
  const [f] = await dbClient.db.select().from(PeopleFiles).where(eq(PeopleFiles.id, d.fileId));
  if (d.employeeId !== v.employeeId) {
    await recordAuditEvent(dbClient.db, { actor, module: "hr", action: "document.opened", resource: { type: "hr_document", id }, metadata: { employeeId: d.employeeId }, request });
  }
  return { url: await linkFor(f.externalId), fileName: f.fileName, mimeType: f.mimeType };
}

/** Documents waiting for HR, for the inbox. */
export async function documentsToCheck(v: Viewer) {
  if (!v.manage) return [];
  const rows = await dbClient.db.select().from(EmployeeDocuments).where(eq(EmployeeDocuments.status, "PENDING_CHECK"));
  return views(rows.filter((d) => d.uploadedBy !== v.constituentId && d.employeeId !== v.employeeId));
}

