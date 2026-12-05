/**
 * YPF People (HR): Postgres schema `hr`.
 *
 * First slice: attendance. Every member of staff clocks in once a day from
 * whichever YPF app they're in, with a selfie and their location. HR sets the
 * work sites and rules. Timesheets and payroll build on these rows later.
 *
 * Relative imports on purpose (drizzle-kit loads this file directly). The
 * only cross-module reference is to core.constituents.
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  type AnyPgColumn,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { Constituents } from "../../../db/schema/core";

export const hr = pgSchema("hr");

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

export const ClockSiteKindEnum = hr.enum("clock_site_kind", ["OFFICE", "PARTNER"]);
export const ClockWorkplaceEnum = hr.enum("clock_workplace", ["OFFICE", "FIELD", "REMOTE"]);

/** Places staff can work from; clock-ins are matched to the nearest one. */
export const WorkSites = hr.table(
  "work_sites",
  {
    id: uuid().defaultRandom().primaryKey(),
    name: text().notNull(),
    kind: ClockSiteKindEnum().notNull(),
    lat: doublePrecision().notNull(),
    lng: doublePrecision().notNull(),
    radiusM: integer("radius_m").notNull(),
    active: boolean().notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check("work_sites_lat", sql`${t.lat} BETWEEN -90 AND 90`),
    check("work_sites_lng", sql`${t.lng} BETWEEN -180 AND 180`),
    check("work_sites_radius", sql`${t.radiusM} BETWEEN 10 AND 50000`),
  ],
);

/** Clock-in rules. Exactly one row (id = 1). */
export const AttendancePolicy = hr.table(
  "attendance_policy",
  {
    id: integer().primaryKey().default(1),
    requirePhoto: boolean("require_photo").notNull().default(true),
    requireLocation: boolean("require_location").notNull().default(true),
    officeRadiusM: integer("office_radius_m").notNull().default(150),
    maxAccuracyM: integer("max_accuracy_m").notNull().default(100),
    keepPhotosDays: integer("keep_photos_days").notNull().default(30),
    /** Local time after which a clock-in counts as late, "HH:MM". */
    lateAfter: text("late_after").notNull().default("09:15"),
    timezone: text().notNull().default("Africa/Accra"),
    updatedBy: uuid("updated_by").references(() => Constituents.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check("attendance_policy_single_row", sql`${t.id} = 1`),
    check("attendance_policy_late_after", sql`${t.lateAfter} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
    check("attendance_policy_keep_photos", sql`${t.keepPhotosDays} BETWEEN 1 AND 365`),
  ],
);

/** Where a clock-in or clock-out was made from, as checked by the server. */
export type ClockProofRecord = {
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  siteId: string | null;
  siteName: string | null;
  distanceM: number | null;
  device: string;
  hasPhoto: boolean;
};

/** One working day for one person: clock-in and (later) clock-out. */
export const ClockEntries = hr.table(
  "clock_entries",
  {
    id: uuid().defaultRandom().primaryKey(),
    constituentId: uuid("constituent_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "restrict" }),
    /** The YPF app used to clock in (UMS, FINANCE, PEOPLE, STUDIO, PULSE). */
    app: text().notNull(),
    /** Local working date in the policy's timezone. */
    workDate: date("work_date").notNull(),
    workplace: ClockWorkplaceEnum().notNull(),
    place: text().notNull(),
    clockInAt: timestamp("clock_in_at", { withTimezone: true }).notNull(),
    clockOutAt: timestamp("clock_out_at", { withTimezone: true }),
    late: boolean().notNull().default(false),
    flags: jsonb().$type<string[]>().notNull().default([]),
    proofIn: jsonb("proof_in").$type<ClockProofRecord>().notNull(),
    proofOut: jsonb("proof_out").$type<ClockProofRecord>(),
    /** Selfies, deleted after attendance_policy.keep_photos_days. */
    photoIn: bytea("photo_in"),
    photoInType: text("photo_in_type"),
    photoOut: bytea("photo_out"),
    photoOutType: text("photo_out_type"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_clock_entries_person_day").on(t.constituentId, t.workDate),
    index("idx_clock_entries_day").on(t.workDate),
    check("clock_entries_out_after_in", sql`${t.clockOutAt} IS NULL OR ${t.clockOutAt} >= ${t.clockInAt}`),
  ],
);

// ─── Staff records (People release 1) ──────────────────────────────────────
//
// Restricted data (date of birth, Ghana Card, SSNIT and TIN numbers, salary,
// allowances, bank and MoMo numbers) is never stored in plain text: each group
// is a JSON object encrypted with core field encryption (`*_enc` columns,
// contexts "hr.employees.personal" / ".pay" / ".bank"). Pay changes only through
// an approved job change; bank changes are checked by someone else and wait.

const pay = (name: string) => numeric(name, { precision: 14, scale: 2 });
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).defaultNow().notNull();
const by = (name: string) => uuid(name).references(() => Constituents.id, { onDelete: "set null" });

export const Departments = hr.table("departments", {
  id: uuid().defaultRandom().primaryKey(),
  name: text().notNull(),
  headEmployeeId: uuid("head_employee_id").references((): AnyPgColumn => Employees.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("uq_departments_name").on(sql`lower(${t.name})`)]);

/** Salary bands. Amounts are monthly GHS. */
export const Grades = hr.table("grades", {
  id: uuid().defaultRandom().primaryKey(),
  code: text().notNull(),
  name: text().notNull(),
  min: pay("min").notNull(),
  mid: pay("mid").notNull(),
  max: pay("max").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex("uq_grades_code").on(t.code),
  check("grades_band_order", sql`${t.min} >= 0 AND ${t.min} <= ${t.mid} AND ${t.mid} <= ${t.max}`),
]);

export type FundingSplit = { projectId: string | null; pct: number }[];

export const Positions = hr.table("positions", {
  id: uuid().defaultRandom().primaryKey(),
  title: text().notNull(),
  departmentId: uuid("department_id").notNull().references(() => Departments.id, { onDelete: "restrict" }),
  gradeId: uuid("grade_id").notNull().references(() => Grades.id, { onDelete: "restrict" }),
  reportsToPositionId: uuid("reports_to_position_id").references((): AnyPgColumn => Positions.id, { onDelete: "set null" }),
  status: text().notNull().default("VACANT"),
  /** Who pays for it: programme ids with percentages adding to 100. */
  funding: jsonb().$type<FundingSplit>().notNull().default([{ projectId: null, pct: 100 }]),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  check("positions_status", sql`${t.status} IN ('FILLED', 'VACANT', 'FROZEN')`),
  check("positions_not_own_manager", sql`${t.reportsToPositionId} IS NULL OR ${t.reportsToPositionId} <> ${t.id}`),
]);

export type EmergencyContact = { name: string; relation: string; phone: string };

export const Employees = hr.table("employees", {
  id: uuid().defaultRandom().primaryKey(),
  employeeNo: text("employee_no").notNull(),
  /** Their YPF login (shared with the UMS and Finance); null until they have one. */
  constituentId: uuid("constituent_id").references(() => Constituents.id, { onDelete: "restrict" }),
  name: text().notNull(),
  title: text().notNull(),
  positionId: uuid("position_id").references(() => Positions.id, { onDelete: "set null" }),
  departmentId: uuid("department_id").notNull().references(() => Departments.id, { onDelete: "restrict" }),
  managerId: uuid("manager_id").references((): AnyPgColumn => Employees.id, { onDelete: "set null" }),
  status: text().notNull().default("ACTIVE"),
  contractType: text("contract_type").notNull(),
  hireDate: date("hire_date").notNull(),
  contractEnd: date("contract_end"),
  probationEnd: date("probation_end"),
  terminationDate: date("termination_date"),
  email: text().notNull(),
  phone: text().notNull().default(""),
  location: text().notNull().default("Accra"),
  payGroup: text("pay_group").notNull().default("STAFF"),
  /** HR's standing split of this person's hours across programmes; falls back to the position's funding. */
  programmeSplit: jsonb("programme_split").$type<FundingSplit>(),
  emergencyContact: jsonb("emergency_contact").$type<EmergencyContact>().notNull().default({ name: "", relation: "", phone: "" }),
  /** Encrypted { dob, ghanaCard, ssnitNo, tin }. */
  personalEnc: text("personal_enc"),
  /** Encrypted { basic, allowances: [{ code, amount }] }. */
  payEnc: text("pay_enc"),
  /** Encrypted { kind, provider, accountName, number }; masked copy and active date in the clear. */
  bankEnc: text("bank_enc"),
  bankMasked: text("bank_masked"),
  bankActiveFrom: timestamp("bank_active_from", { withTimezone: true }),
  /** Blind index of the account number, to spot two people paid into one account. */
  bankBidx: text("bank_bidx"),
  createdBy: by("created_by"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex("uq_employees_no").on(t.employeeNo),
  uniqueIndex("uq_employees_login").on(t.constituentId),
  index("idx_employees_manager").on(t.managerId),
  index("idx_employees_bank_bidx").on(t.bankBidx),
  check("employees_status", sql`${t.status} IN ('PRE_HIRE', 'ACTIVE', 'ON_LEAVE', 'NOTICE', 'TERMINATED')`),
  check("employees_contract_type", sql`${t.contractType} IN ('PERMANENT', 'FIXED', 'INTERN', 'NSS', 'CONSULTANT')`),
  check("employees_pay_group", sql`${t.payGroup} IN ('STAFF', 'INTERN_NSS')`),
  check("employees_not_own_manager", sql`${t.managerId} IS NULL OR ${t.managerId} <> ${t.id}`),
]);

/** Promotions, pay changes, transfers and renewals: never edited directly, always approved. */
export const JobChanges = hr.table("job_changes", {
  id: uuid().defaultRandom().primaryKey(),
  employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
  type: text().notNull(),
  /** Title, grade and contract end before and after. Pay is never here: see pay_enc. */
  fromValues: jsonb("from_values").$type<Record<string, string>>().notNull(),
  toValues: jsonb("to_values").$type<Record<string, string>>().notNull(),
  /** Encrypted { from, to } basic salary, when the change touches pay. */
  payEnc: text("pay_enc"),
  effectiveDate: date("effective_date").notNull(),
  reason: text().notNull(),
  requestedBy: uuid("requested_by").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
  requestedAt: timestamp("requested_at", { withTimezone: true }).defaultNow().notNull(),
  status: text().notNull().default("PENDING"),
  decidedBy: by("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  comment: text(),
}, (t) => [
  index("idx_job_changes_employee").on(t.employeeId),
  check("job_changes_type", sql`${t.type} IN ('PROMOTION', 'PAY_CHANGE', 'TRANSFER', 'CONTRACT_RENEWAL')`),
  check("job_changes_status", sql`${t.status} IN ('PENDING', 'APPROVED', 'REJECTED')`),
  check("job_changes_no_self_decision", sql`${t.decidedBy} IS NULL OR ${t.decidedBy} <> ${t.requestedBy}`),
]);

/** Salary account changes: someone else checks them, then pay waits (default 48 hours). */
export const BankChanges = hr.table("bank_changes", {
  id: uuid().defaultRandom().primaryKey(),
  employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
  kind: text().notNull(),
  provider: text().notNull(),
  accountName: text("account_name").notNull(),
  numberEnc: text("number_enc").notNull(),
  numberMasked: text("number_masked").notNull(),
  numberBidx: text("number_bidx").notNull(),
  flags: jsonb().$type<string[]>().notNull().default([]),
  status: text().notNull().default("PENDING"),
  requestedBy: uuid("requested_by").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
  requestedAt: timestamp("requested_at", { withTimezone: true }).defaultNow().notNull(),
  decidedBy: by("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  note: text(),
}, (t) => [
  uniqueIndex("uq_bank_changes_one_pending").on(t.employeeId).where(sql`status = 'PENDING'`),
  check("bank_changes_kind", sql`${t.kind} IN ('BANK', 'MOMO')`),
  check("bank_changes_status", sql`${t.status} IN ('PENDING', 'APPROVED', 'REJECTED')`),
  check("bank_changes_no_self_decision", sql`${t.decidedBy} IS NULL OR ${t.decidedBy} <> ${t.requestedBy}`),
]);

/** People settings (organisation, approvals, security, assistant). Exactly one row (id = 1). */
export const PeopleSettings = hr.table("settings", {
  id: integer().primaryKey().default(1),
  value: jsonb().$type<Record<string, Record<string, unknown>>>().notNull().default({}),
  updatedBy: by("updated_by"),
  updatedAt: updatedAt(),
}, (t) => [check("settings_single_row", sql`${t.id} = 1`)]);

/** Which People notifications someone has read (the feed itself is worked out when asked). */
export const PeopleNotificationReads = hr.table(
  "notification_reads",
  {
    constituentId: uuid("constituent_id")
      .notNull()
      .references(() => Constituents.id, { onDelete: "cascade" }),
    key: text().notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.constituentId, t.key] })],
);

// ─── Release 1b: documents, probation, letters, compliance ──────────────────

/** A file someone uploaded to People (type checked from its bytes). Stored like Finance's receipts. */
export const PeopleFiles = hr.table("files", {
  id: uuid().defaultRandom().primaryKey(),
  uploadedBy: uuid("uploaded_by").notNull(),
  externalId: text("external_id").notNull(),
  mimeType: text("mime_type").notNull(),
  size: integer().notNull(),
  sha256: text().notNull(),
  /** The uploader's file name, for display only (never a path). */
  fileName: text("file_name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/** An employee's document: contract, ID, certificate... HR checks what staff upload (never their own). */
export const EmployeeDocuments = hr.table(
  "documents",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => Employees.id, { onDelete: "cascade" }),
    category: text().notNull(),
    name: text().notNull(),
    fileId: uuid("file_id").references(() => PeopleFiles.id, { onDelete: "restrict" }),
    uploadedBy: uuid("uploaded_by").notNull(),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: date("expires_at", { mode: "string" }),
    status: text().notNull().default("PENDING_CHECK"),
    checkedBy: uuid("checked_by"),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    note: text(),
    /** Medical documents: the person and HR only. */
    restricted: boolean().notNull().default(false),
  },
  (t) => [
    index("hr_documents_employee_idx").on(t.employeeId),
    check("hr_documents_category", sql`${t.category} IN ('CONTRACT', 'ID', 'CERTIFICATE', 'STATUTORY', 'MEDICAL', 'LETTER', 'OTHER')`),
    check("hr_documents_status", sql`${t.status} IN ('PENDING_CHECK', 'VERIFIED', 'REJECTED')`),
    check("hr_documents_checker", sql`${t.checkedBy} IS NULL OR ${t.status} = 'VERIFIED' OR ${t.checkedBy} <> ${t.uploadedBy}`),
  ],
);

export type ProbationCheckin = { day: 30 | 60 | 90; due: string; done: boolean; rating: number | null; notes: string | null; by: string | null; at: string | null };

/** A probation period: check-ins at 30, 60 and 90 days, then the HR Manager confirms, extends or ends it. */
export const Probations = hr.table(
  "probations",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => Employees.id, { onDelete: "cascade" }),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    checkins: jsonb().$type<ProbationCheckin[]>().notNull(),
    outcome: text(),
    outcomeNote: text("outcome_note"),
    decidedBy: uuid("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    extendedTo: date("extended_to", { mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    // One open probation per person.
    uniqueIndex("hr_probations_open_one").on(t.employeeId).where(sql`${t.outcome} IS NULL`),
    check("hr_probations_outcome", sql`${t.outcome} IS NULL OR ${t.outcome} IN ('CONFIRMED', 'ENDED')`),
  ],
);

/** HR letters (employment, salary, introduction...). The body is stored encrypted: a salary letter states pay. */
export const HrLetters = hr.table(
  "letters",
  {
    id: uuid().defaultRandom().primaryKey(),
    number: text().unique(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => Employees.id, { onDelete: "cascade" }),
    type: text().notNull(),
    addressee: text().notNull(),
    purpose: text().notNull(),
    bodyEnc: text("body_enc"),
    status: text().notNull().default("REQUESTED"),
    requestedBy: uuid("requested_by").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).defaultNow().notNull(),
    issuedBy: uuid("issued_by"),
    issuedAt: timestamp("issued_at", { withTimezone: true }),
    note: text(),
  },
  (t) => [
    index("hr_letters_employee_idx").on(t.employeeId),
    check("hr_letters_type", sql`${t.type} IN ('EMPLOYMENT', 'SALARY', 'INTRODUCTION', 'SERVICE', 'PROBATION', 'COMPLETION')`),
    check("hr_letters_status", sql`${t.status} IN ('REQUESTED', 'DRAFT', 'ISSUED', 'DECLINED')`),
  ],
);

/** Compliance calendar items marked done (the items themselves are worked out from records and dates). */
export const ComplianceDone = hr.table("compliance_done", {
  itemId: text("item_id").primaryKey(),
  doneBy: uuid("done_by").notNull(),
  doneAt: timestamp("done_at", { withTimezone: true }).defaultNow().notNull(),
});
