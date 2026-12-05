/**
 * YPF Finance: the general ledger (Postgres schema `fin`).
 *
 * The existing `finance` schema (donations, dues, shop payments…) stays as
 * it is and acts as a sub-ledger. Completed transactions are posted into
 * this ledger by the revenue sync (ADR-F-001).
 *
 * Integrity rules enforced by the database (migration
 * 0035_finance_ledger_guards.sql), not just the code:
 *  - posted entries and their lines can never be edited or deleted;
 *    corrections are made by reversal,
 *  - an entry can only become POSTED if it balances (Σ debit = Σ credit),
 *    has ≥ 2 lines, uses postable active accounts, and its date falls in a
 *    period of its entity that isn't hard-closed,
 *  - every line has exactly one positive side,
 *  - a hard-closed period can't be reopened.
 *
 * Relative imports on purpose (drizzle-kit loads this file directly). The
 * only cross-module references are to shared-kernel tables.
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  primaryKey,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { Chapters, Committees, Constituents } from "../../../db/schema/core";
import { Events, Projects } from "../../../db/schema/activities";
import { LegalEntities } from "../../core/db/schema";

export const fin = pgSchema("fin");

const money = (name: string) => numeric(name, { precision: 19, scale: 4 });

// ─── Fiscal calendar ────────────────────────────────────────────────────────
export const FiscalYears = fin.table(
  "fiscal_years",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    year: integer().notNull(), // fiscal year label, e.g. 2027
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("fiscal_years_entity_year_unique").on(t.entityId, t.year)],
);

export const FiscalPeriods = fin.table(
  "fiscal_periods",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    fiscalYearId: uuid("fiscal_year_id")
      .notNull()
      .references(() => FiscalYears.id, { onDelete: "restrict" }),
    periodNo: integer("period_no").notNull(), // 1..12
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    status: text().notNull().default("OPEN"), // OPEN | SOFT_CLOSED | HARD_CLOSED
    closedBy: uuid("closed_by").references(() => Constituents.id, { onDelete: "set null" }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("fiscal_periods_year_no_unique").on(t.fiscalYearId, t.periodNo),
    index("fiscal_periods_lookup_idx").on(t.entityId, t.startDate, t.endDate),
  ],
);

// ─── Chart of accounts ──────────────────────────────────────────────────────
export const Accounts = fin.table(
  "accounts",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    code: text().notNull(),
    name: text().notNull(),
    // ASSET | LIABILITY | NET_ASSETS | REVENUE | EXPENSE
    type: text().notNull(),
    normalBalance: text("normal_balance").notNull(), // DEBIT | CREDIT
    parentId: uuid("parent_id"),
    // Headers group accounts in reports; only postable accounts take entries.
    postable: boolean().notNull().default(true),
    // Control accounts (AP, AR, payroll liabilities) are fed only by sub-ledgers.
    isControl: boolean("is_control").notNull().default(false),
    isCash: boolean("is_cash").notNull().default(false),
    // NET_ASSETS: WITHOUT_DONOR_RESTRICTIONS | WITH_DONOR_RESTRICTIONS
    restriction: text(),
    // EXPENSE: PROGRAMME | MANAGEMENT | FUNDRAISING (functional expense report)
    functionalClass: text("functional_class"),
    // Dimensions every line on this account must carry, e.g. {fund,project}
    requiredDims: text("required_dims").array().notNull().default(sql`'{}'::text[]`),
    active: boolean().notNull().default(true),
    description: text(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("accounts_entity_code_unique").on(t.entityId, t.code)],
);

// ─── Funds (donor restrictions) ─────────────────────────────────────────────
export const Funds = fin.table(
  "funds",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    code: text().notNull(),
    name: text().notNull(),
    // UNRESTRICTED | TEMP_PURPOSE | TEMP_TIME | PERMANENT
    restriction: text().notNull(),
    purpose: text(),
    // Donor grants: who gave it, the programme it pays for, what was promised.
    donor: text(),
    projectId: uuid("project_id").references(() => Projects.id, { onDelete: "restrict" }),
    pledged: money("pledged"),
    startDate: date("start_date", { mode: "string" }),
    endDate: date("end_date", { mode: "string" }),
    active: boolean().notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("funds_entity_code_unique").on(t.entityId, t.code)],
);

// ─── Journal ────────────────────────────────────────────────────────────────
export const JournalEntries = fin.table(
  "journal_entries",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    // Gap-free, assigned at posting: JE-GH-2027-000001
    number: text().unique(),
    // MANUAL | SYSTEM | REVERSAL | OPENING
    journalType: text("journal_type").notNull(),
    postingDate: date("posting_date", { mode: "string" }).notNull(),
    periodId: uuid("period_id").references(() => FiscalPeriods.id, { onDelete: "restrict" }),
    memo: text().notNull(),
    currency: text().notNull(),
    // DRAFT | PENDING_APPROVAL | POSTED | CANCELLED
    status: text().notNull().default("DRAFT"),
    // What produced it: e.g. finance.financial_transaction / <uuid>
    sourceType: text("source_type"),
    sourceId: text("source_id"),
    reversalOfId: uuid("reversal_of_id"),
    reversedById: uuid("reversed_by_id"),
    reversedAt: timestamp("reversed_at", { withTimezone: true }),
    workflowInstanceId: uuid("workflow_instance_id"),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    postedBy: uuid("posted_by"),
    postedAt: timestamp("posted_at", { withTimezone: true }),
  },
  (t) => [
    // A source document is posted at most once per journal type (idempotent sync).
    uniqueIndex("journal_entries_source_unique")
      .on(t.sourceType, t.sourceId, t.journalType)
      .where(sql`source_type IS NOT NULL AND status <> 'CANCELLED'`),
    uniqueIndex("journal_entries_one_reversal")
      .on(t.reversalOfId)
      .where(sql`reversal_of_id IS NOT NULL`),
    index("journal_entries_entity_date_idx").on(t.entityId, t.postingDate),
    index("journal_entries_status_idx").on(t.status),
  ],
);

export const JournalLines = fin.table(
  "journal_lines",
  {
    id: uuid().defaultRandom().primaryKey(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => JournalEntries.id, { onDelete: "restrict" }),
    lineNo: integer("line_no").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => Accounts.id, { onDelete: "restrict" }),
    debit: money("debit").notNull().default("0"),
    credit: money("credit").notNull().default("0"),
    description: text(),
    // Dimensions
    fundId: uuid("fund_id").references(() => Funds.id, { onDelete: "restrict" }),
    projectId: uuid("project_id").references(() => Projects.id, { onDelete: "restrict" }),
    eventId: uuid("event_id").references(() => Events.id, { onDelete: "restrict" }),
    chapterId: uuid("chapter_id").references(() => Chapters.id, { onDelete: "restrict" }),
    committeeId: uuid("committee_id").references(() => Committees.id, { onDelete: "restrict" }),
    // HR departments and grants arrive in later slices; kept as plain ids for now.
    departmentId: uuid("department_id"),
    grantId: uuid("grant_id"),
    dims: jsonb().$type<Record<string, string>>(),
  },
  (t) => [
    uniqueIndex("journal_lines_entry_line_unique").on(t.entryId, t.lineNo),
    index("journal_lines_account_idx").on(t.accountId),
    index("journal_lines_fund_idx").on(t.fundId),
    index("journal_lines_project_idx").on(t.projectId),
  ],
);

// ─── Settings & sync log ────────────────────────────────────────────────────
export const LedgerSettings = fin.table(
  "ledger_settings",
  {
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    key: text().notNull(),
    value: jsonb().notNull(),
    updatedBy: uuid("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("ledger_settings_key_unique").on(t.entityId, t.key)],
);

/** Sub-ledger items the revenue sync could not post, for an accountant to fix. */
export const PostingExceptions = fin.table(
  "posting_exceptions",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id").notNull(),
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id").notNull(),
    reason: text().notNull(),
    details: jsonb(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("posting_exceptions_source_unique").on(t.sourceType, t.sourceId)],
);

// ─── Budgets ────────────────────────────────────────────────────────────────
//
// One APPROVED budget per entity and fiscal year at a time. A revision is a
// new version; approving it supersedes the previous one. Lines are annual
// amounts per account × dimensions. For a given account, every line splits by
// the same set of dimensions, so lines never overlap.
export const Budgets = fin.table(
  "budgets",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    fiscalYearId: uuid("fiscal_year_id")
      .notNull()
      .references(() => FiscalYears.id, { onDelete: "restrict" }),
    name: text().notNull(),
    version: integer().notNull(),
    // DRAFT | PENDING_APPROVAL | APPROVED | SUPERSEDED | CANCELLED
    status: text().notNull().default("DRAFT"),
    // HARD: requests over budget are blocked. SOFT: allowed, with an extra approval step.
    controlLevel: text("control_level").notNull().default("HARD"),
    notes: text(),
    workflowInstanceId: uuid("workflow_instance_id"),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("budgets_version_unique").on(t.entityId, t.fiscalYearId, t.version),
    uniqueIndex("budgets_one_approved")
      .on(t.entityId, t.fiscalYearId)
      .where(sql`status = 'APPROVED'`),
  ],
);

export const BudgetLines = fin.table(
  "budget_lines",
  {
    id: uuid().defaultRandom().primaryKey(),
    budgetId: uuid("budget_id")
      .notNull()
      .references(() => Budgets.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => Accounts.id, { onDelete: "restrict" }),
    amount: money("amount").notNull(),
    fundId: uuid("fund_id").references(() => Funds.id, { onDelete: "restrict" }),
    projectId: uuid("project_id").references(() => Projects.id, { onDelete: "restrict" }),
    eventId: uuid("event_id").references(() => Events.id, { onDelete: "restrict" }),
    chapterId: uuid("chapter_id").references(() => Chapters.id, { onDelete: "restrict" }),
    committeeId: uuid("committee_id").references(() => Committees.id, { onDelete: "restrict" }),
    departmentId: uuid("department_id"),
    note: text(),
    // Planned spending per month, Jan–Dec (12 decimal strings summing to
    // amount). Null = spread evenly. Informational: control is annual.
    phasing: jsonb().$type<string[]>(),
  },
  (t) => [
    uniqueIndex("budget_lines_key_unique").on(
      t.budgetId,
      t.accountId,
      sql`coalesce(fund_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`coalesce(event_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`coalesce(chapter_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`coalesce(committee_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`coalesce(department_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
  ],
);

// ─── Spend requests ─────────────────────────────────────────────────────────
//
// "May I spend this?" before money is committed. Approval turns each line
// into a commitment that reduces the budget available to everyone else.
export const SpendRequests = fin.table(
  "spend_requests",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    number: text().unique(), // SR-GH-2026-000001, assigned at submission
    title: text().notNull(),
    purpose: text().notNull(),
    neededBy: date("needed_by", { mode: "string" }),
    requestDate: date("request_date", { mode: "string" }).notNull(),
    currency: text().notNull(),
    total: money("total").notNull(),
    // DRAFT | PENDING_APPROVAL | APPROVED | REJECTED | CANCELLED | CLOSED
    status: text().notNull().default("DRAFT"),
    overBudget: boolean("over_budget").notNull().default(false),
    workflowInstanceId: uuid("workflow_instance_id"),
    requestedBy: uuid("requested_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => [
    index("spend_requests_requester_idx").on(t.requestedBy, t.createdAt),
    index("spend_requests_status_idx").on(t.entityId, t.status),
  ],
);

export const SpendRequestLines = fin.table(
  "spend_request_lines",
  {
    id: uuid().defaultRandom().primaryKey(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => SpendRequests.id, { onDelete: "cascade" }),
    lineNo: integer("line_no").notNull(),
    description: text().notNull(),
    quantity: numeric("quantity", { precision: 12, scale: 2 }).notNull().default("1"),
    unitCost: money("unit_cost").notNull(),
    amount: money("amount").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => Accounts.id, { onDelete: "restrict" }),
    fundId: uuid("fund_id").references(() => Funds.id, { onDelete: "restrict" }),
    projectId: uuid("project_id").references(() => Projects.id, { onDelete: "restrict" }),
    eventId: uuid("event_id").references(() => Events.id, { onDelete: "restrict" }),
    chapterId: uuid("chapter_id").references(() => Chapters.id, { onDelete: "restrict" }),
    committeeId: uuid("committee_id").references(() => Committees.id, { onDelete: "restrict" }),
    departmentId: uuid("department_id"),
  },
  (t) => [uniqueIndex("spend_request_lines_order_unique").on(t.requestId, t.lineNo)],
);

/**
 * Money promised but not yet spent. Created when a spend request is
 * approved; consumed by the claims/bills that settle it (Finance slice 3);
 * released when the request is closed.
 */
export const Commitments = fin.table(
  "commitments",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id").notNull(),
    fiscalYearId: uuid("fiscal_year_id")
      .notNull()
      .references(() => FiscalYears.id, { onDelete: "restrict" }),
    sourceType: text("source_type").notNull(), // finance.spend_request_line
    sourceId: uuid("source_id").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => Accounts.id, { onDelete: "restrict" }),
    fundId: uuid("fund_id"),
    projectId: uuid("project_id"),
    eventId: uuid("event_id"),
    chapterId: uuid("chapter_id"),
    committeeId: uuid("committee_id"),
    departmentId: uuid("department_id"),
    amount: money("amount").notNull(),
    consumed: money("consumed").notNull().default("0"),
    status: text().notNull().default("OPEN"), // OPEN | CLOSED
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("commitments_source_unique").on(t.sourceType, t.sourceId),
    index("commitments_open_idx")
      .on(t.entityId, t.fiscalYearId, t.accountId)
      .where(sql`status = 'OPEN'`),
  ],
);

// ─── Receipts ───────────────────────────────────────────────────────────────
//
// Every uploaded receipt image/PDF, re-encoded (EXIF stripped) and
// fingerprinted: sha256 catches the same file twice; dHash (64-bit
// perceptual hash, hex) catches the same receipt photographed twice.
export const Receipts = fin.table(
  "receipts",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    uploadedBy: uuid("uploaded_by").notNull(),
    documentExternalId: text("document_external_id").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer().notNull(),
    sha256: text().notNull(),
    dhash: text(),
    // NONE | DONE | FAILED | UNAVAILABLE
    extractionStatus: text("extraction_status").notNull().default("NONE"),
    extraction: jsonb(),
    aiInteractionId: uuid("ai_interaction_id"),
    merchant: text(),
    receiptDate: date("receipt_date", { mode: "string" }),
    total: money("total"),
    currency: text(),
    receiptNumber: text("receipt_number"),
    // The uploader's file name (display only; never used as a path).
    fileName: text("file_name"),
    // RECEIPT (read by AI, backs a claim line or bill) | ATTACHMENT (a quote
    // or note on a request; not read, never a receipt)
    purpose: text().notNull().default("RECEIPT"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("receipts_sha_idx").on(t.entityId, t.sha256),
    index("receipts_entity_created_idx").on(t.entityId, t.createdAt),
  ],
);

/**
 * Supporting files on a document (quotes, pro-forma invoices, programme
 * notes) on spend requests and cash advances. Files are stored as receipts
 * with purpose ATTACHMENT; this links them. Links are only added or removed
 * while the document is a draft (enforced in the services).
 */
export const DocumentAttachments = fin.table(
  "document_attachments",
  {
    id: uuid().defaultRandom().primaryKey(),
    docType: text("doc_type").notNull(), // finance.spend_request | finance.cash_advance
    docId: uuid("doc_id").notNull(),
    receiptId: uuid("receipt_id")
      .notNull()
      .references(() => Receipts.id, { onDelete: "restrict" }),
    addedBy: uuid("added_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("document_attachments_unique").on(t.docType, t.docId, t.receiptId),
    index("document_attachments_doc_idx").on(t.docType, t.docId),
  ],
);

// ─── Money received by hand ─────────────────────────────────────────────────
// Dues, donations and shop sales paid in cash, by cheque, bank transfer or
// MoMo outside the website, recorded by finance with an official receipt
// number. Dues and donations are also written to the website's sub-ledger
// (finance.financial_transactions, provider MANUAL; subledger_tx_id) so the
// member's and donor's history shows them. Voiding reverses the posting.
export const IncomeReceipts = fin.table(
  "income_receipts",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    kind: text().notNull(), // DUES | DONATION | SALE
    receiptNo: text("receipt_no").notNull().unique(), // RC-GH-2026-000001
    subledgerTxId: uuid("subledger_tx_id"),
    payerName: text("payer_name").notNull(),
    payerEmail: text("payer_email"),
    payerPhone: text("payer_phone"),
    donorType: text("donor_type"), // INDIVIDUAL | ORGANISATION | ANONYMOUS
    memberId: uuid("member_id"),
    projectId: uuid("project_id").references(() => Projects.id, { onDelete: "restrict" }),
    purpose: text(),
    items: jsonb().$type<{ productId: string; sku: string; name: string; variant: string | null; qty: number; unitPrice: string; amount: string }[]>(),
    amount: money("amount").notNull(),
    channel: text().notNull(), // CASH | CHEQUE | BANK | MOMO
    reference: text().notNull(),
    receivedOn: date("received_on", { mode: "string" }).notNull(),
    note: text(),
    status: text().notNull().default("RECEIVED"), // RECEIVED | VOIDED
    recordedBy: uuid("recorded_by").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
    journalEntryId: uuid("journal_entry_id"),
    voidedBy: uuid("voided_by"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidReason: text("void_reason"),
  },
  (t) => [
    index("income_receipts_entity_kind_idx").on(t.entityId, t.kind, t.receivedOn),
    // The same bank, MoMo or cheque reference can't be recorded twice.
    uniqueIndex("income_receipts_reference_unique")
      .on(t.entityId, t.channel, sql`upper(${t.reference})`)
      .where(sql`channel <> 'CASH' AND status <> 'VOIDED'`),
  ],
);

// ─── Notifications ──────────────────────────────────────────────────────────
// Notifications are worked out when asked for (approvals waiting, decisions
// on your documents, approvals handed to you, voided receipts); this keeps
// which ones each person has read, by their stable key.
export const NotificationReads = fin.table(
  "notification_reads",
  {
    constituentId: uuid("constituent_id").notNull(),
    key: text().notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.constituentId, t.key] })],
);

// A nudge to the approvers of a request that's waiting (at most once a day).
export const ApprovalReminders = fin.table(
  "approval_reminders",
  {
    id: uuid().defaultRandom().primaryKey(),
    instanceId: uuid("instance_id").notNull(),
    sentBy: uuid("sent_by").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("approval_reminders_instance_idx").on(t.instanceId, t.sentAt)],
);

// ─── Oversight notes ────────────────────────────────────────────────────────
// The board and the UMS super admin look over what Finance did (the audit
// trail): they mark items reviewed or ask about them, and Finance answers.
// Append-only; an item's status is its latest note.
export const OversightNotes = fin.table(
  "oversight_notes",
  {
    id: uuid().defaultRandom().primaryKey(),
    auditEventId: uuid("audit_event_id").notNull(),
    kind: text().notNull(), // QUERY | ANSWER | REVIEWED
    text: text().notNull().default(""),
    by: uuid().notNull(),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("oversight_notes_event_idx").on(t.auditEventId, t.at)],
);

// ─── Budget moves (virements) ───────────────────────────────────────────────
// Moving money from one line of the approved budget to another. Someone asks,
// the Finance Director (not the asker) approves with step-up; then both line
// amounts change in one transaction.
export const BudgetVirements = fin.table(
  "budget_virements",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    budgetId: uuid("budget_id")
      .notNull()
      .references(() => Budgets.id, { onDelete: "restrict" }),
    fromLineId: uuid("from_line_id").notNull(),
    toLineId: uuid("to_line_id").notNull(),
    amount: money("amount").notNull(),
    reason: text().notNull(),
    status: text().notNull().default("PENDING"), // PENDING | APPROVED | REJECTED
    requestedBy: uuid("requested_by").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).defaultNow().notNull(),
    decidedBy: uuid("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    comment: text(),
  },
  (t) => [index("budget_virements_budget_idx").on(t.budgetId, t.requestedAt)],
);

// ─── Bank reconciliation ────────────────────────────────────────────────────
// A bank, MoMo or Paystack statement checked against the books up to a date:
// prepared by one person, signed off by another. Each journal line can be
// matched to a statement once (reconciled_lines).
export const BankReconciliations = fin.table(
  "bank_reconciliations",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => Accounts.id, { onDelete: "restrict" }),
    statementDate: date("statement_date", { mode: "string" }).notNull(),
    statementBalance: money("statement_balance").notNull(),
    bookBalance: money("book_balance").notNull(),
    difference: money("difference").notNull(),
    matchedCount: integer("matched_count").notNull().default(0),
    // Statement lines with no entry in the books yet: [{ date, description, amount }]
    unexplained: jsonb().$type<{ date: string; description: string; amount: string }[]>().notNull().default([]),
    notOnStatement: integer("not_on_statement").notNull().default(0),
    status: text().notNull().default("PREPARED"), // PREPARED | REVIEWED
    note: text(),
    preparedBy: uuid("prepared_by").notNull(),
    preparedAt: timestamp("prepared_at", { withTimezone: true }).defaultNow().notNull(),
    reviewedBy: uuid("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  },
  (t) => [index("bank_reconciliations_account_idx").on(t.entityId, t.accountId, t.statementDate)],
);

export const ReconciledLines = fin.table("reconciled_lines", {
  // No foreign key: journal lines are immutable (triggers), and a key here
  // would change how the ledger's protections report a refused TRUNCATE.
  journalLineId: uuid("journal_line_id").primaryKey(),
  reconciliationId: uuid("reconciliation_id")
    .notNull()
    .references(() => BankReconciliations.id, { onDelete: "cascade" }),
});

// ─── Expense claims ─────────────────────────────────────────────────────────
export const ExpenseClaims = fin.table(
  "expense_claims",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    number: text().unique(), // EC-GH-2026-000001, at submission
    title: text().notNull(),
    claimantId: uuid("claimant_id").notNull(),
    spendRequestId: uuid("spend_request_id").references(() => SpendRequests.id, { onDelete: "restrict" }),
    // A claim against a cash advance retires it (instead of a reimbursement).
    advanceId: uuid("advance_id"),
    currency: text().notNull(),
    total: money("total").notNull(),
    // What YPF owes the claimant once approved: the total, or only the part
    // above the advance when retiring one.
    payableAmount: money("payable_amount"),
    // DRAFT | PENDING_APPROVAL | APPROVED | PAID | REJECTED | CANCELLED
    status: text().notNull().default("DRAFT"),
    overBudget: boolean("over_budget").notNull().default(false),
    policyFlags: jsonb("policy_flags"),
    workflowInstanceId: uuid("workflow_instance_id"),
    accrualJournalId: uuid("accrual_journal_id"),
    paymentJournalId: uuid("payment_journal_id"),
    paidBy: uuid("paid_by"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    paymentReference: text("payment_reference"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [
    index("expense_claims_claimant_idx").on(t.claimantId, t.createdAt),
    index("expense_claims_status_idx").on(t.entityId, t.status),
  ],
);

export const ExpenseLines = fin.table(
  "expense_lines",
  {
    id: uuid().defaultRandom().primaryKey(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => ExpenseClaims.id, { onDelete: "cascade" }),
    lineNo: integer("line_no").notNull(),
    expenseDate: date("expense_date", { mode: "string" }).notNull(),
    merchant: text().notNull(),
    description: text().notNull(),
    amount: money("amount").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => Accounts.id, { onDelete: "restrict" }),
    fundId: uuid("fund_id").references(() => Funds.id, { onDelete: "restrict" }),
    projectId: uuid("project_id").references(() => Projects.id, { onDelete: "restrict" }),
    eventId: uuid("event_id").references(() => Events.id, { onDelete: "restrict" }),
    chapterId: uuid("chapter_id").references(() => Chapters.id, { onDelete: "restrict" }),
    committeeId: uuid("committee_id").references(() => Committees.id, { onDelete: "restrict" }),
    departmentId: uuid("department_id"),
    receiptId: uuid("receipt_id").references(() => Receipts.id, { onDelete: "restrict" }),
    // Why a policy flag is acceptable (required for JUSTIFY flags)
    justification: text(),
    flags: jsonb(),
  },
  (t) => [
    uniqueIndex("expense_lines_order_unique").on(t.claimId, t.lineNo),
    // One receipt can back only one claim line.
    uniqueIndex("expense_lines_receipt_unique").on(t.receiptId).where(sql`receipt_id IS NOT NULL`),
  ],
);

// ─── Cash advances (imprest) ────────────────────────────────────────────────
//
// Money given before spending, later "retired" with receipts (an expense
// claim linked to the advance) and any unused cash refunded.
//   outstanding = disbursed − retired − refunded
export const CashAdvances = fin.table(
  "cash_advances",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    number: text().unique(), // CA-GH-2026-000001, at submission
    holderId: uuid("holder_id").notNull(),
    purpose: text().notNull(),
    amount: money("amount").notNull(),
    currency: text().notNull(),
    requestDate: date("request_date", { mode: "string" }).notNull(),
    dueDate: date("due_date", { mode: "string" }).notNull(), // retirement due
    // What the money is for (budget check + commitment)
    accountId: uuid("account_id")
      .notNull()
      .references(() => Accounts.id, { onDelete: "restrict" }),
    fundId: uuid("fund_id").references(() => Funds.id, { onDelete: "restrict" }),
    projectId: uuid("project_id").references(() => Projects.id, { onDelete: "restrict" }),
    eventId: uuid("event_id").references(() => Events.id, { onDelete: "restrict" }),
    chapterId: uuid("chapter_id").references(() => Chapters.id, { onDelete: "restrict" }),
    committeeId: uuid("committee_id").references(() => Committees.id, { onDelete: "restrict" }),
    departmentId: uuid("department_id"),
    // DRAFT | PENDING_APPROVAL | APPROVED | DISBURSED | RETIRED | REJECTED | CANCELLED
    status: text().notNull().default("DRAFT"),
    overBudget: boolean("over_budget").notNull().default(false),
    workflowInstanceId: uuid("workflow_instance_id"),
    disbursedAmount: money("disbursed_amount").notNull().default("0"),
    retiredAmount: money("retired_amount").notNull().default("0"),
    refundedAmount: money("refunded_amount").notNull().default("0"),
    disbursedAt: timestamp("disbursed_at", { withTimezone: true }),
    disbursedBy: uuid("disbursed_by"),
    disbursementJournalId: uuid("disbursement_journal_id"),
    overdueNotifiedAt: timestamp("overdue_notified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (t) => [
    index("cash_advances_holder_idx").on(t.holderId, t.status),
    index("cash_advances_due_idx").on(t.dueDate).where(sql`status = 'DISBURSED'`),
  ],
);

// ─── Petty cash ─────────────────────────────────────────────────────────────
//
// Each fund is a float held by a custodian, kept on the petty cash account
// (1101) and tagged in journal-line dims as { pettyCashFund: <id> }, so its
// balance always comes from the ledger.
export const PettyCashFunds = fin.table(
  "petty_cash_funds",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    name: text().notNull(),
    location: text(),
    custodianId: uuid("custodian_id").notNull(),
    floatAmount: money("float_amount").notNull(),
    maxVoucher: money("max_voucher").notNull(),
    fundId: uuid("fund_id").references(() => Funds.id, { onDelete: "restrict" }),
    active: boolean().notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("petty_cash_funds_name_unique").on(t.entityId, t.name)],
);

export const PettyCashVouchers = fin.table(
  "petty_cash_vouchers",
  {
    id: uuid().defaultRandom().primaryKey(),
    pettyCashFundId: uuid("petty_cash_fund_id")
      .notNull()
      .references(() => PettyCashFunds.id, { onDelete: "restrict" }),
    number: text().unique(), // PC-GH-2026-000001
    voucherDate: date("voucher_date", { mode: "string" }).notNull(),
    payee: text().notNull(),
    description: text().notNull(),
    amount: money("amount").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => Accounts.id, { onDelete: "restrict" }),
    fundId: uuid("fund_id").references(() => Funds.id, { onDelete: "restrict" }),
    projectId: uuid("project_id").references(() => Projects.id, { onDelete: "restrict" }),
    eventId: uuid("event_id").references(() => Events.id, { onDelete: "restrict" }),
    chapterId: uuid("chapter_id").references(() => Chapters.id, { onDelete: "restrict" }),
    committeeId: uuid("committee_id").references(() => Committees.id, { onDelete: "restrict" }),
    departmentId: uuid("department_id"),
    receiptId: uuid("receipt_id").references(() => Receipts.id, { onDelete: "restrict" }),
    // The custodian kept the paper receipt in the cash box (checked at counts
    // and audits) instead of uploading a photo.
    receiptKept: boolean("receipt_kept").notNull().default(false),
    justification: text(),
    flags: jsonb(),
    journalEntryId: uuid("journal_entry_id"),
    recordedBy: uuid("recorded_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("petty_cash_vouchers_fund_idx").on(t.pettyCashFundId, t.voucherDate),
    uniqueIndex("petty_cash_vouchers_receipt_unique").on(t.receiptId).where(sql`receipt_id IS NOT NULL`),
  ],
);

export const PettyCashCounts = fin.table("petty_cash_counts", {
  id: uuid().defaultRandom().primaryKey(),
  pettyCashFundId: uuid("petty_cash_fund_id")
    .notNull()
    .references(() => PettyCashFunds.id, { onDelete: "restrict" }),
  countedAt: timestamp("counted_at", { withTimezone: true }).defaultNow().notNull(),
  countedBy: uuid("counted_by").notNull(),
  witnessId: uuid("witness_id"),
  denominations: jsonb(),
  countedAmount: money("counted_amount").notNull(),
  bookBalance: money("book_balance").notNull(),
  variance: money("variance").notNull(),
  // MATCHED | PENDING_REVIEW | ACCEPTED
  status: text().notNull(),
  reviewedBy: uuid("reviewed_by"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  reviewNote: text("review_note"),
  journalEntryId: uuid("journal_entry_id"),
});

// ─── Vendors (suppliers) ────────────────────────────────────────────────────
//
// Payment details are the #1 fraud target, so they live in their own table:
// encrypted (number_enc), searchable only by keyed hash (number_bidx), shown
// as last-4, and every change is a request that a second person approves,
// followed by a cooling-off period before any payment can use it.
export const Vendors = fin.table(
  "vendors",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    legalName: text("legal_name").notNull(),
    tradingName: text("trading_name"),
    kind: text().notNull(), // COMPANY | INDIVIDUAL | NGO | GOVERNMENT
    tinEnc: text("tin_enc"),
    tinBidx: text("tin_bidx"),
    registrationNo: text("registration_no"),
    email: text(),
    phone: text(),
    address: text(),
    // GOODS | SERVICES | WORKS | RENT | EXEMPT (selects the withholding tax code)
    whtCategory: text("wht_category").notNull().default("SERVICES"),
    // PENDING_VERIFICATION | ACTIVE | BLOCKED
    status: text().notNull().default("PENDING_VERIFICATION"),
    createdBy: uuid("created_by").notNull(),
    verifiedBy: uuid("verified_by"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    blockedReason: text("blocked_reason"),
    notes: text(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("vendors_entity_name_idx").on(t.entityId, t.legalName),
    uniqueIndex("vendors_tin_unique").on(t.entityId, t.tinBidx).where(sql`tin_bidx IS NOT NULL`),
  ],
);

export const VendorPaymentMethods = fin.table(
  "vendor_payment_methods",
  {
    id: uuid().defaultRandom().primaryKey(),
    vendorId: uuid("vendor_id")
      .notNull()
      .references(() => Vendors.id, { onDelete: "restrict" }),
    kind: text().notNull(), // BANK | MOMO
    provider: text().notNull(), // bank name, or MTN / TELECEL / AIRTELTIGO
    providerCode: text("provider_code"), // Paystack bank code
    branch: text(),
    accountName: text("account_name").notNull(),
    numberEnc: text("number_enc").notNull(),
    numberBidx: text("number_bidx").notNull(),
    numberLast4: text("number_last4").notNull(),
    // PENDING_APPROVAL | ACTIVE | REJECTED | RETIRED
    status: text().notNull().default("PENDING_APPROVAL"),
    requestedBy: uuid("requested_by").notNull(),
    evidence: text(), // what the vendor sent (letter, email) — description only
    resolvedName: text("resolved_name"), // from the payment provider's name check
    nameMatchScore: numeric("name_match_score", { precision: 4, scale: 3 }),
    riskFlags: jsonb("risk_flags"),
    approvedBy: uuid("approved_by"),
    verificationMethod: text("verification_method"), // CALLBACK | BANK_LETTER | IN_PERSON
    verificationNote: text("verification_note"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    activeFrom: timestamp("active_from", { withTimezone: true }), // end of cooling-off
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("vendor_payment_methods_bidx_idx").on(t.numberBidx),
    uniqueIndex("vendor_payment_methods_one_active").on(t.vendorId).where(sql`status = 'ACTIVE'`),
    uniqueIndex("vendor_payment_methods_one_pending").on(t.vendorId).where(sql`status = 'PENDING_APPROVAL'`),
  ],
);

// ─── Tax codes ──────────────────────────────────────────────────────────────
// Rates are configuration (never hard-coded) and effective-dated. Seeded
// codes start INACTIVE until the Finance Director confirms current GRA rates.
export const TaxCodes = fin.table(
  "tax_codes",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    code: text().notNull(),
    name: text().notNull(),
    type: text().notNull(), // WHT | VAT
    category: text(), // for WHT: GOODS | SERVICES | WORKS | RENT
    ratePercent: numeric("rate_percent", { precision: 7, scale: 4 }).notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => Accounts.id, { onDelete: "restrict" }),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    effectiveTo: date("effective_to", { mode: "string" }),
    active: boolean().notNull().default(false),
    confirmedBy: uuid("confirmed_by"),
    note: text(),
  },
  (t) => [uniqueIndex("tax_codes_code_unique").on(t.entityId, t.code, t.effectiveFrom)],
);

// ─── Bills (supplier invoices) ──────────────────────────────────────────────
export const Bills = fin.table(
  "bills",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    number: text().unique(), // BL-GH-2026-000001, at submission
    vendorId: uuid("vendor_id")
      .notNull()
      .references(() => Vendors.id, { onDelete: "restrict" }),
    vendorInvoiceNo: text("vendor_invoice_no").notNull(),
    invoiceDate: date("invoice_date", { mode: "string" }).notNull(),
    dueDate: date("due_date", { mode: "string" }).notNull(),
    currency: text().notNull(),
    total: money("total").notNull(),
    whtTaxCodeId: uuid("wht_tax_code_id").references(() => TaxCodes.id, { onDelete: "restrict" }),
    whtAmount: money("wht_amount").notNull().default("0"),
    amountPaid: money("amount_paid").notNull().default("0"),
    spendRequestId: uuid("spend_request_id").references(() => SpendRequests.id, { onDelete: "restrict" }),
    documentReceiptId: uuid("document_receipt_id").references(() => Receipts.id, { onDelete: "restrict" }),
    // DRAFT | PENDING_APPROVAL | APPROVED | PARTIALLY_PAID | PAID | REJECTED | CANCELLED
    status: text().notNull().default("DRAFT"),
    overBudget: boolean("over_budget").notNull().default(false),
    flags: jsonb(),
    justification: text(),
    workflowInstanceId: uuid("workflow_instance_id"),
    journalEntryId: uuid("journal_entry_id"),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
  },
  (t) => [
    // The same supplier invoice can only be entered once.
    uniqueIndex("bills_vendor_invoice_unique")
      .on(t.vendorId, sql`lower(vendor_invoice_no)`)
      .where(sql`status NOT IN ('CANCELLED', 'REJECTED')`),
    index("bills_due_idx").on(t.entityId, t.status, t.dueDate),
  ],
);

export const BillLines = fin.table(
  "bill_lines",
  {
    id: uuid().defaultRandom().primaryKey(),
    billId: uuid("bill_id")
      .notNull()
      .references(() => Bills.id, { onDelete: "cascade" }),
    lineNo: integer("line_no").notNull(),
    description: text().notNull(),
    amount: money("amount").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => Accounts.id, { onDelete: "restrict" }),
    fundId: uuid("fund_id").references(() => Funds.id, { onDelete: "restrict" }),
    projectId: uuid("project_id").references(() => Projects.id, { onDelete: "restrict" }),
    eventId: uuid("event_id").references(() => Events.id, { onDelete: "restrict" }),
    chapterId: uuid("chapter_id").references(() => Chapters.id, { onDelete: "restrict" }),
    committeeId: uuid("committee_id").references(() => Committees.id, { onDelete: "restrict" }),
    departmentId: uuid("department_id"),
  },
  (t) => [uniqueIndex("bill_lines_order_unique").on(t.billId, t.lineNo)],
);

// ─── Payments ───────────────────────────────────────────────────────────────
//
// Payment voucher (what to pay, approved through the DoA chain)
//   → batch (what leaves which account together; released with step-up,
//     two releasers above a threshold, frozen by the kill switch)
//   → one payment per voucher, sent through a rail (Paystack Transfers, or
//     a manual bank transfer confirmed with its reference)
//   → on success: Dr 2100 AP (gross), Cr bank (net), Cr 2400 WHT payable.
export const PaymentVouchers = fin.table(
  "payment_vouchers",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    number: text().unique(), // PV-GH-2026-000001
    vendorId: uuid("vendor_id")
      .notNull()
      .references(() => Vendors.id, { onDelete: "restrict" }),
    currency: text().notNull(),
    gross: money("gross").notNull(),
    wht: money("wht").notNull().default("0"),
    net: money("net").notNull(),
    purpose: text().notNull(),
    // DRAFT | PENDING_APPROVAL | APPROVED | IN_BATCH | PAID | REJECTED | CANCELLED
    status: text().notNull().default("DRAFT"),
    workflowInstanceId: uuid("workflow_instance_id"),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
  },
  (t) => [index("payment_vouchers_status_idx").on(t.entityId, t.status)],
);

export const PaymentVoucherItems = fin.table(
  "payment_voucher_items",
  {
    id: uuid().defaultRandom().primaryKey(),
    voucherId: uuid("voucher_id")
      .notNull()
      .references(() => PaymentVouchers.id, { onDelete: "cascade" }),
    billId: uuid("bill_id")
      .notNull()
      .references(() => Bills.id, { onDelete: "restrict" }),
    gross: money("gross").notNull(),
    wht: money("wht").notNull().default("0"),
  },
  (t) => [uniqueIndex("payment_voucher_items_unique").on(t.voucherId, t.billId)],
);

export const PaymentBatches = fin.table(
  "payment_batches",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => LegalEntities.id, { onDelete: "restrict" }),
    number: text().unique(), // PB-GH-2026-000001
    rail: text().notNull(), // PAYSTACK | MANUAL
    sourceAccount: text("source_account").notNull(), // PAYSTACK_BALANCE | BANK | MOMO
    total: money("total").notNull(),
    count: integer().notNull(),
    // Fingerprint of (voucher, payee details, amount) at creation; release re-checks it.
    batchHash: text("batch_hash").notNull(),
    // OPEN | RELEASING | RELEASED | CANCELLED
    status: text().notNull().default("OPEN"),
    createdBy: uuid("created_by").notNull(),
    releasedBy: uuid("released_by").array().notNull().default(sql`'{}'::uuid[]`),
    requiredReleasers: integer("required_releasers").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
  },
);

export const Payments = fin.table(
  "payments",
  {
    id: uuid().defaultRandom().primaryKey(),
    entityId: uuid("entity_id").notNull(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => PaymentBatches.id, { onDelete: "restrict" }),
    voucherId: uuid("voucher_id")
      .notNull()
      .references(() => PaymentVouchers.id, { onDelete: "restrict" }),
    vendorId: uuid("vendor_id").notNull(),
    paymentMethodId: uuid("payment_method_id").references(() => VendorPaymentMethods.id, { onDelete: "restrict" }),
    amount: money("amount").notNull(), // net paid to the supplier
    currency: text().notNull(),
    rail: text().notNull(),
    // Our idempotent reference at the provider: ypf_pay_<id>
    providerReference: text("provider_reference").notNull().unique(),
    providerTransferCode: text("provider_transfer_code"),
    // QUEUED → SENT → SUCCESS (→ REVERSED); or HELD (pre-release check
    // failed), FAILED, CANCELLED. Only QUEUED/SENT/SUCCESS hold the voucher.
    status: text().notNull().default("QUEUED"),
    holdReason: text("hold_reason"),
    attempts: integer().notNull().default(0),
    lastError: text("last_error"),
    manualReference: text("manual_reference"),
    journalEntryId: uuid("journal_entry_id"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("payments_status_idx").on(t.status, t.sentAt),
    // A voucher can only be in one live payment at a time.
    uniqueIndex("payments_one_live_per_voucher").on(t.voucherId).where(sql`status IN ('QUEUED', 'SENT', 'SUCCESS')`),
  ],
);

/** Paystack transfer recipients, cached per approved payment method. */
export const PayoutRecipients = fin.table("payout_recipients", {
  paymentMethodId: uuid("payment_method_id")
    .primaryKey()
    .references(() => VendorPaymentMethods.id, { onDelete: "restrict" }),
  recipientCode: text("recipient_code").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
