import {
  pgSchema,
  uuid,
  decimal,
  varchar,
  timestamp,
  text,
  date,
  boolean,
  index,
  jsonb,
  check,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import {
  Chapters,
  Committees,
  Constituents,
  Documents,
  Members,
  Organizations,
} from "./core";
import { Events, Projects } from "./activities";
import { OrderPayments } from "./shop";

export const finance = pgSchema("finance");

// === TABLES ===

export const ExternalProviderEnum = finance.enum("external_provider", [
  "PAYSTACK",
  // Used for admin-recorded offline payments (cash, transfer, mobile money)
  // and any future internal-system payments that don't flow through a
  // third-party gateway.
  "MANUAL",
]);
export const PaymentMethodEnum = finance.enum("payment_method", [
  "CREDIT_CARD",
  "BANK_TRANSFER",
  "MOBILE_MONEY",
  "CASH", // for in-person donations
]);
export const TransactionStatusEnum = finance.enum("transaction_status", [
  "PENDING",
  "COMPLETED",
  "FAILED",
  "REFUNDED",
]);
export const BudgetRequestStatusEnum = finance.enum("budget_request_status", [
  "SUBMITTED",
  "APPROVED",
  "REJECTED",
]);

export const PartnershipTypeEnum = finance.enum("partnership_type", [
  "SPONSOR",
  "IN_KIND",
  "TECHNICAL",
  "VENUE",
  "OTHER",
]);

export const FinancialTransactions = finance.table("financial_transactions", {
  id: uuid().defaultRandom().primaryKey(),
  amount: decimal({ precision: 10, scale: 2 }).notNull(),
  currency: varchar({ length: 3 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  paymentMethod: PaymentMethodEnum("payment_method"),
  status: TransactionStatusEnum().default("PENDING").notNull(),
  externalProvider: ExternalProviderEnum("external_provider").notNull(),
  externalRef: text("external_ref").unique(),
});

// Null constituentId means anonymous donation
export const Donations = finance.table(
  "donations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    transactionId: uuid("transaction_id")
      .notNull()
      .unique()
      .references(() => FinancialTransactions.id, { onDelete: "restrict" }),
    constituentId: uuid("constituent_id").references(() => Constituents.id, {
      onDelete: "restrict",
    }),
    projectId: uuid("project_id").references(() => Projects.id, {
      onDelete: "set null",
    }),
    eventId: uuid("event_id").references(() => Events.id, {
      onDelete: "set null",
    }),
    guestName: text("guest_name"),
    guestEmail: text("guest_email"),
    guestPhone: text("guest_phone"),
    note: text("note"),
    // What a gift is for when it isn't tied to a project: a cause code such
    // as "EDUCATION" (see DONATION_PURPOSES). Null = where it's needed most.
    purpose: text("purpose"),
  },
  (table) => [
    index("donations_constituent_id_idx").on(table.constituentId),
    index("donations_project_id_idx").on(table.projectId),
    index("donations_event_id_idx").on(table.eventId),
  ],
);

export const Dues = finance.table("dues", {
  id: uuid("id").defaultRandom().primaryKey(),
  chapterId: uuid("chapter_id").references(() => Chapters.id, {
    onDelete: "set null",
  }),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  currency: varchar("currency", { length: 3 }).notNull(),
  periodStart: date("period_start", { mode: "date" }).notNull(),
  periodEnd: date("period_end", { mode: "date" }).notNull(),
});

export const DuesPayments = finance.table("dues_payments", {
  id: uuid().defaultRandom().primaryKey(),
  transactionId: uuid("transaction_id")
    .notNull()
    .unique()
    .references(() => FinancialTransactions.id, { onDelete: "restrict" }),
  duesId: uuid("dues_id")
    .notNull()
    .references(() => Dues.id, { onDelete: "restrict" }),
  memberId: uuid("member_id")
    .notNull()
    .references(() => Members.id, { onDelete: "restrict" }),
});

/**
 * Recurring monthly dues policy set by a super admin. The active row defines
 * the amount every member is billed for the current month. Setting a new
 * policy ends the previous one (endedAt = now) — `effectiveFrom <= now AND
 * (endedAt IS NULL OR endedAt > now)` identifies the active row.
 *
 * The scheduler / on-demand `ensureCurrentMonthDues()` reads this policy to
 * create a `Dues` row for each month with the right amount.
 */
export const DuesPolicies = finance.table("dues_policies", {
  id: uuid("id").defaultRandom().primaryKey(),
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  currency: varchar("currency", { length: 3 }).notNull(),
  effectiveFrom: timestamp("effective_from", { withTimezone: true })
    .defaultNow()
    .notNull(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  createdBy: uuid("created_by").references(() => Constituents.id, {
    onDelete: "set null",
  }),
});

/**
 * A change to the monthly dues amount waiting for the UMS super admin.
 * Finance proposes (with a reason); the super admin approves, which ends the
 * active policy and starts the new one, or declines. At most one is waiting
 * at a time, and nobody decides their own request.
 */
export const DuesPolicyRequests = finance.table(
  "dues_policy_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull(),
    /** The amount in force when this was asked, for the approver's comparison. */
    previousAmount: decimal("previous_amount", { precision: 10, scale: 2 }),
    previousCurrency: varchar("previous_currency", { length: 3 }),
    reason: text("reason").notNull(),
    /** PENDING → APPROVED | DECLINED | CANCELLED */
    status: text("status").notNull().default("PENDING"),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => Constituents.id, { onDelete: "restrict" }),
    requestedAt: timestamp("requested_at", { withTimezone: true }).defaultNow().notNull(),
    decidedBy: uuid("decided_by").references(() => Constituents.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionComment: text("decision_comment"),
    /** For an approved request: the policy it started. */
    resultPolicyId: uuid("result_policy_id").references(() => DuesPolicies.id, { onDelete: "set null" }),
  },
  (t) => [
    check("dues_policy_requests_status_check", sql`${t.status} IN ('PENDING', 'APPROVED', 'DECLINED', 'CANCELLED')`),
    check("dues_policy_requests_no_self_decision", sql`${t.decidedBy} IS NULL OR ${t.decidedBy} <> ${t.requestedBy}`),
    uniqueIndex("dues_policy_requests_one_pending").on(t.status).where(sql`status = 'PENDING'`),
    index("dues_policy_requests_requested_idx").on(t.requestedAt),
  ],
);

/**
 * Dues reminders generated when a month is about to end and a user hasn't
 * fully paid. One row per (constituent, dues period). Dismissed by the user
 * or auto-dismissed when they complete payment.
 */
export const DuesReminders = finance.table(
  "dues_reminders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    constituentId: uuid("constituent_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    duesId: uuid("dues_id")
      .notNull()
      .references(() => Dues.id, { onDelete: "cascade" }),
    dismissed: boolean("dismissed").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("idx_dues_reminders_constituent").on(table.constituentId),
    index("idx_dues_reminders_dues").on(table.duesId),
  ],
);

export const Expenditures = finance.table("expenditures", {
  id: uuid().defaultRandom().primaryKey(),
  timestamp: timestamp({ withTimezone: true }).notNull(),
  amount: decimal({ precision: 12, scale: 2 }).notNull(),
  currency: varchar({ length: 3 }).notNull(),
  description: text().notNull(),
  category: text(),
  projectId: uuid("project_id").references(() => Projects.id, {
    onDelete: "restrict",
  }),
  eventId: uuid("event_id").references(() => Events.id, {
    onDelete: "restrict",
  }),
  vendorId: uuid("vendor_id").references(() => Organizations.id, {
    onDelete: "restrict",
  }),
});

export type BudgetRequestLine = {
  description: string;
  category?: string;
  amount: string;
  notes?: string;
};

export const BudgetRequests = finance.table(
  "budget_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    committeeId: uuid("committee_id")
      .notNull()
      .references(() => Committees.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    month: date("month", { mode: "date" }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull(),
    totalAmount: decimal("total_amount", { precision: 12, scale: 2 }).notNull(),
    rationale: text("rationale").notNull(),
    lines: jsonb("lines").$type<BudgetRequestLine[]>().notNull(),
    status: BudgetRequestStatusEnum("status").default("SUBMITTED").notNull(),
    submittedBy: uuid("submitted_by")
      .notNull()
      .references(() => Constituents.id, { onDelete: "restrict" }),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    reviewedBy: uuid("reviewed_by").references(() => Constituents.id, {
      onDelete: "set null",
    }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewNote: text("review_note"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("budget_requests_committee_month_idx").on(
      table.committeeId,
      table.month,
    ),
    index("budget_requests_status_idx").on(table.status),
  ],
);

export const Partnerships = finance.table("partnerships", {
  id: uuid().defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => Organizations.id, { onDelete: "restrict" }),
  partnershipType: PartnershipTypeEnum("partnership_type").notNull(),
  projectId: uuid("project_id").references(() => Projects.id, {
    onDelete: "set null",
  }),
  eventId: uuid("event_id").references(() => Events.id, {
    onDelete: "set null",
  }),
  startedAt: date("started_at", { mode: "date" }).notNull(),
  endedAt: date("ended_at", { mode: "date" }),
  value: decimal({ precision: 12, scale: 2 }), // monetary value if applicable
  metadata: text(),
  contractDocumentId: uuid("contract_document_id").references(
    () => Documents.id,
    {
      onDelete: "set null",
    },
  ),
});

// === RELATIONS ===
// === RELATIONS (Corrected and Completed) ===

export const financialTransactionsRelations = relations(
  FinancialTransactions,
  ({ one }) => ({
    // A financial transaction can be one donation (or null)
    donation: one(Donations, {
      fields: [FinancialTransactions.id],
      references: [Donations.transactionId],
    }),
    // A financial transaction can be one dues payment (or null)
    duesPayment: one(DuesPayments, {
      fields: [FinancialTransactions.id],
      references: [DuesPayments.transactionId],
    }),
    // A financial transaction can be one orders payment (or null)
    ordersPayment: one(OrderPayments, {
      fields: [FinancialTransactions.id],
      references: [OrderPayments.transactionId],
    }),
  }),
);

export const donationsRelations = relations(Donations, ({ one }) => ({
  // A donation is a type of financial transaction
  transaction: one(FinancialTransactions, {
    fields: [Donations.transactionId],
    references: [FinancialTransactions.id],
  }),
  // A donation comes from one constituent
  constituent: one(Constituents, {
    fields: [Donations.constituentId],
    references: [Constituents.id],
  }),
  // A donation can be associated with a project
  project: one(Projects, {
    fields: [Donations.projectId],
    references: [Projects.id],
  }),
  // A donation can be associated with an event
  event: one(Events, { fields: [Donations.eventId], references: [Events.id] }),
}));

export const duesRelations = relations(Dues, ({ one, many }) => ({
  // A due can be specific to a chapter
  chapter: one(Chapters, {
    fields: [Dues.chapterId],
    references: [Chapters.id],
  }),
  // A single due (e.g., "2024 Annual Dues") can have many payments against it
  payments: many(DuesPayments),
}));

export const duesPaymentsRelations = relations(DuesPayments, ({ one }) => ({
  // A dues payment is a type of financial transaction
  transaction: one(FinancialTransactions, {
    fields: [DuesPayments.transactionId],
    references: [FinancialTransactions.id],
  }),
  // A payment is for a specific due
  dues: one(Dues, { fields: [DuesPayments.duesId], references: [Dues.id] }),
  // A payment is made by a specific member
  member: one(Members, {
    fields: [DuesPayments.memberId],
    references: [Members.id],
  }),
}));

export const expendituresRelations = relations(Expenditures, ({ one }) => ({
  // An expenditure can be tied to a project
  project: one(Projects, {
    fields: [Expenditures.projectId],
    references: [Projects.id],
  }),
  // An expenditure can be tied to an event
  event: one(Events, {
    fields: [Expenditures.eventId],
    references: [Events.id],
  }),
  // An expenditure can be paid to a vendor (an organization)
  vendor: one(Organizations, {
    fields: [Expenditures.vendorId],
    references: [Organizations.id],
  }),
}));

export const partnershipsRelations = relations(Partnerships, ({ one }) => ({
  // ADDED: Missing relations block for Partnerships
  organization: one(Organizations, {
    fields: [Partnerships.organizationId],
    references: [Organizations.id],
  }),
  project: one(Projects, {
    fields: [Partnerships.projectId],
    references: [Projects.id],
  }),
  event: one(Events, {
    fields: [Partnerships.eventId],
    references: [Events.id],
  }),
}));
