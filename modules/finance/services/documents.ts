/**
 * What every Finance document has in common, for the screens:
 *
 *  - **Withdraw**: the author takes back a draft or a document still waiting
 *    for approval. The approval request and the document are cancelled in one
 *    transaction (core's generic cancel refuses Finance documents, so the two
 *    can't drift apart). Nothing is deleted; the reason is audited.
 *  - **Notes**: why it was last sent back (the approver's comment) or
 *    withdrawn (the author's reason), so the author knows what to change.
 *  - **Attachments**: quotes, pro-forma invoices and programme notes on spend
 *    requests and cash advances. Files are uploaded as receipts with purpose
 *    ATTACHMENT; only the uploader can attach them, and only to a draft.
 */
import { and, eq, inArray, notInArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import {
  cancelApproval,
  latestAuditEvents,
  latestInstanceFor,
  recordAuditEvent,
  type Actor,
  type DbOrTx,
  type RequestContext,
  type Tx,
} from "@/modules/core/public";
import {
  Budgets,
  CashAdvances,
  DocumentAttachments,
  ExpenseClaims,
  JournalEntries,
  Bills,
  PaymentVouchers,
  Receipts,
  SpendRequests,
} from "../db/schema";
import { FinanceWorkflows } from "../policies";

export type FinanceDocType = (typeof FinanceWorkflows)[keyof typeof FinanceWorkflows];
export const FINANCE_DOC_TYPES = Object.values(FinanceWorkflows) as FinanceDocType[];

/** Audit resource type and label of each document type. */
const DOC: Record<FinanceDocType, { resourceType: string; label: string }> = {
  "finance.manual_journal": { resourceType: "journal_entry", label: "journal" },
  "finance.budget": { resourceType: "budget", label: "budget" },
  "finance.spend_request": { resourceType: "spend_request", label: "spend request" },
  "finance.expense_claim": { resourceType: "expense_claim", label: "expense claim" },
  "finance.cash_advance": { resourceType: "cash_advance", label: "cash advance" },
  "finance.bill": { resourceType: "bill", label: "supplier bill" },
  "finance.payment_voucher": { resourceType: "payment_voucher", label: "payment voucher" },
};

type DocState = { entityId: string; status: string; author: string | null; workflowInstanceId: string | null };

/** Locks the document row and returns what withdrawing needs to know. */
async function lockDoc(tx: Tx, docType: FinanceDocType, id: string): Promise<DocState | null> {
  switch (docType) {
    case "finance.manual_journal": {
      const [r] = await tx.select().from(JournalEntries).where(eq(JournalEntries.id, id)).for("update");
      return r && { entityId: r.entityId, status: r.status, author: r.createdBy, workflowInstanceId: r.workflowInstanceId };
    }
    case "finance.budget": {
      const [r] = await tx.select().from(Budgets).where(eq(Budgets.id, id)).for("update");
      return r && { entityId: r.entityId, status: r.status, author: r.createdBy, workflowInstanceId: r.workflowInstanceId };
    }
    case "finance.spend_request": {
      const [r] = await tx.select().from(SpendRequests).where(eq(SpendRequests.id, id)).for("update");
      return r && { entityId: r.entityId, status: r.status, author: r.requestedBy, workflowInstanceId: r.workflowInstanceId };
    }
    case "finance.expense_claim": {
      const [r] = await tx.select().from(ExpenseClaims).where(eq(ExpenseClaims.id, id)).for("update");
      return r && { entityId: r.entityId, status: r.status, author: r.claimantId, workflowInstanceId: r.workflowInstanceId };
    }
    case "finance.cash_advance": {
      const [r] = await tx.select().from(CashAdvances).where(eq(CashAdvances.id, id)).for("update");
      return r && { entityId: r.entityId, status: r.status, author: r.holderId, workflowInstanceId: r.workflowInstanceId };
    }
    case "finance.bill": {
      const [r] = await tx.select().from(Bills).where(eq(Bills.id, id)).for("update");
      return r && { entityId: r.entityId, status: r.status, author: r.createdBy, workflowInstanceId: r.workflowInstanceId };
    }
    case "finance.payment_voucher": {
      const [r] = await tx.select().from(PaymentVouchers).where(eq(PaymentVouchers.id, id)).for("update");
      return r && { entityId: r.entityId, status: r.status, author: r.createdBy, workflowInstanceId: r.workflowInstanceId };
    }
  }
}

async function markCancelled(tx: Tx, docType: FinanceDocType, id: string): Promise<void> {
  const now = new Date();
  switch (docType) {
    case "finance.manual_journal":
      await tx.update(JournalEntries).set({ status: "CANCELLED", updatedAt: now }).where(eq(JournalEntries.id, id));
      return;
    case "finance.budget":
      await tx.update(Budgets).set({ status: "CANCELLED" }).where(eq(Budgets.id, id));
      return;
    case "finance.spend_request":
      await tx.update(SpendRequests).set({ status: "CANCELLED", updatedAt: now }).where(eq(SpendRequests.id, id));
      return;
    case "finance.expense_claim":
      await tx.update(ExpenseClaims).set({ status: "CANCELLED", updatedAt: now }).where(eq(ExpenseClaims.id, id));
      return;
    case "finance.cash_advance":
      await tx.update(CashAdvances).set({ status: "CANCELLED", updatedAt: now }).where(eq(CashAdvances.id, id));
      return;
    case "finance.bill":
      await tx.update(Bills).set({ status: "CANCELLED", updatedAt: now }).where(eq(Bills.id, id));
      return;
    case "finance.payment_voucher":
      await tx.update(PaymentVouchers).set({ status: "CANCELLED", updatedAt: now }).where(eq(PaymentVouchers.id, id));
      return;
  }
}

/**
 * Withdraws a draft or a document waiting for approval. Only its author can.
 * Approved documents aren't withdrawn here: they have their own cancel
 * (bills, payment vouchers) or are closed (spend requests).
 */
export async function withdrawDocument(
  docType: FinanceDocType,
  id: string,
  entityId: string,
  reason: string,
  actor: Actor,
  request?: RequestContext,
): Promise<{ status: "CANCELLED" }> {
  if (actor.type !== "USER") throw new ApiError("Documents are withdrawn by people", 400);
  const { resourceType, label } = DOC[docType];
  return dbClient.db.transaction(async (tx) => {
    const doc = await lockDoc(tx, docType, id);
    if (!doc || doc.entityId !== entityId) throw new ApiError(`That ${label} wasn't found`, 404);
    if (doc.author !== actor.constituentId) throw new ApiError(`Only the person who raised this ${label} can withdraw it`, 403);
    if (doc.status === "PENDING_APPROVAL") {
      if (!doc.workflowInstanceId) throw new ApiError(`This ${label} has no approval request to withdraw`, 409);
      await cancelApproval(doc.workflowInstanceId, reason, actor, request, tx);
    } else if (doc.status !== "DRAFT") {
      throw new ApiError(`A ${doc.status.toLowerCase().replace(/_/g, " ")} ${label} can't be withdrawn`, 409, "NOT_WITHDRAWABLE");
    }
    await markCancelled(tx, docType, id);
    await recordAuditEvent(tx, {
      actor,
      module: "finance",
      action: `${resourceType}.withdrawn`,
      resource: { type: resourceType, id },
      metadata: { from: doc.status },
      reason,
      request,
    });
    return { status: "CANCELLED" as const };
  });
}

// ─── Notes ──────────────────────────────────────────────────────────────────

export type DocNote = { by: string; at: string; comment: string | null };
export type DocNotes = { returned: DocNote | null; cancelled: DocNote | null };

/**
 * Why a document was last sent back or withdrawn. `returned` is only set
 * while the document is a draft again (after a return); `cancelled` only
 * once it's cancelled.
 */
export async function documentNotes(docType: FinanceDocType, id: string, status: string, db: DbOrTx = dbClient.db): Promise<DocNotes> {
  const out: DocNotes = { returned: null, cancelled: null };
  if (status === "DRAFT") {
    const last = await latestInstanceFor(docType, id, db);
    if (last?.instance.status === "RETURNED") {
      const d = [...last.decisions].reverse().find((x) => x.decision === "RETURN");
      if (d) out.returned = { by: d.decidedBy, at: d.decidedAt.toISOString(), comment: d.comment };
    }
  } else if (status === "CANCELLED") {
    const { resourceType } = DOC[docType];
    const [e] = await latestAuditEvents({ module: "finance", resourceType, resourceIds: [id], actions: [`${resourceType}.withdrawn`, `${resourceType}.cancelled`] }, db);
    if (e?.actorId) out.cancelled = { by: e.actorId, at: e.occurredAt.toISOString(), comment: e.reason };
  }
  return out;
}

// ─── Attachments ────────────────────────────────────────────────────────────

export type AttachableDocType = "finance.spend_request" | "finance.cash_advance";
export const MAX_ATTACHMENTS = 8;
export type AttachmentRef = { id: string; fileName: string };

/**
 * Makes the document's attachments exactly `receiptIds` (call inside the
 * transaction that creates or edits the draft). New files must be
 * attachments the actor uploaded in this entity; files already attached stay
 * valid whoever uploaded them.
 */
export async function setAttachments(tx: Tx, docType: AttachableDocType, docId: string, entityId: string, receiptIds: string[], actor: Actor): Promise<void> {
  if (actor.type !== "USER") throw new ApiError("Attachments are added by people", 400);
  const ids = [...new Set(receiptIds)];
  if (ids.length > MAX_ATTACHMENTS) throw new ApiError(`Attach at most ${MAX_ATTACHMENTS} files`, 422, "TOO_MANY_ATTACHMENTS");
  const current = await tx.select({ receiptId: DocumentAttachments.receiptId }).from(DocumentAttachments).where(and(eq(DocumentAttachments.docType, docType), eq(DocumentAttachments.docId, docId)));
  const have = new Set(current.map((c) => c.receiptId));
  const added = ids.filter((x) => !have.has(x));
  if (added.length) {
    const files = await tx.select().from(Receipts).where(inArray(Receipts.id, added));
    for (const rid of added) {
      const f = files.find((x) => x.id === rid);
      if (!f || f.entityId !== entityId || f.uploadedBy !== actor.constituentId || f.purpose !== "ATTACHMENT") {
        throw new ApiError("Attach files you uploaded yourself", 422, "INVALID_ATTACHMENT");
      }
    }
    await tx.insert(DocumentAttachments).values(added.map((receiptId) => ({ docType, docId, receiptId, addedBy: actor.constituentId })));
  }
  await tx
    .delete(DocumentAttachments)
    .where(and(eq(DocumentAttachments.docType, docType), eq(DocumentAttachments.docId, docId), ids.length ? notInArray(DocumentAttachments.receiptId, ids) : undefined));
}

/** Attachments of several documents of one type, keyed by document id. */
export async function attachmentsOf(docType: AttachableDocType, docIds: string[], db: DbOrTx = dbClient.db): Promise<Map<string, AttachmentRef[]>> {
  const out = new Map<string, AttachmentRef[]>();
  if (docIds.length === 0) return out;
  const rows = await db
    .select({ docId: DocumentAttachments.docId, id: Receipts.id, fileName: Receipts.fileName })
    .from(DocumentAttachments)
    .innerJoin(Receipts, eq(DocumentAttachments.receiptId, Receipts.id))
    .where(and(eq(DocumentAttachments.docType, docType), inArray(DocumentAttachments.docId, docIds)))
    .orderBy(DocumentAttachments.createdAt);
  for (const r of rows) out.set(r.docId, [...(out.get(r.docId) ?? []), { id: r.id, fileName: r.fileName ?? "file" }]);
  return out;
}
