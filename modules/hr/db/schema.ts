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
export type ClockReview = { status: "ACCEPTED" | "QUERIED"; by: string; note: string; at: string };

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
    /** A flagged clock-in looked at by their manager or HR: accepted, or queried with a note. */
    review: jsonb().$type<ClockReview>(),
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

// ─── Leave and time (People release 2) ─────────────────────────────────────

/** Leave requests. The line manager decides (no manager: the HR Manager); never your own. */
export const LeaveRequests = hr.table(
  "leave_requests",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    type: text().notNull(),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    days: integer().notNull(),
    reason: text().notNull().default(""),
    reliefId: uuid("relief_id").references(() => Employees.id, { onDelete: "set null" }),
    status: text().notNull().default("PENDING"),
    /** The employee who decides (their line manager, or the HR Manager). */
    approverId: uuid("approver_id").references(() => Employees.id, { onDelete: "set null" }),
    decidedBy: uuid("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    comment: text(),
    hasDocument: boolean("has_document").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("hr_leave_employee_idx").on(t.employeeId, t.startDate),
    index("hr_leave_approver_idx").on(t.approverId, t.status),
    check("hr_leave_status", sql`${t.status} IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')`),
    check("hr_leave_dates", sql`${t.endDate} >= ${t.startDate}`),
    check("hr_leave_days", sql`${t.days} > 0`),
  ],
);

/** Days carried into a leave year (annual leave, up to the type's limit), set at year end. */
export const LeaveCarryOver = hr.table(
  "leave_carry_over",
  {
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    year: integer().notNull(),
    type: text().notNull(),
    days: integer().notNull(),
    expired: integer().notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.employeeId, t.year, t.type] })],
);

export type TimesheetLine = { projectId: string | null; projectName: string; hours: number[] };
export type TimesheetAdjustment = { day: number; hours: number; reason: string; by: string; at: string };

/**
 * Weekly timesheets, filled from clock-ins in any YPF app (in to out, less an
 * hour's lunch over 5 hours, to the half hour); leave days and public holidays
 * are 0; hours split by HR's standing split (or the position's funding). HR
 * adjusts days with a reason and approves; approved weeks never change.
 */
export const Timesheets = hr.table(
  "timesheets",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    weekStart: date("week_start").notNull(),
    status: text().notNull().default("DRAFT"),
    lines: jsonb().$type<TimesheetLine[]>().notNull().default([]),
    total: numeric({ precision: 6, scale: 1 }).notNull().default("0"),
    notes: jsonb().$type<string[]>().notNull().default([]),
    apps: jsonb().$type<string[]>().notNull().default([]),
    adjustments: jsonb().$type<TimesheetAdjustment[]>().notNull().default([]),
    approvedBy: uuid("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    comment: text(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("hr_timesheets_week_unique").on(t.employeeId, t.weekStart),
    check("hr_timesheets_status", sql`${t.status} IN ('DRAFT', 'SUBMITTED', 'APPROVED', 'RETURNED')`),
  ],
);

// ─── Recruitment, onboarding, offboarding, policies (People release 3) ─────

export type ApprovalStep = { name: string; role: string; decidedBy?: string; decision?: "APPROVE" | "REJECT"; at?: string; comment?: string };
export type Criterion = { id: string; text: string; type: "MUST" | "NICE" };
export type JobQuestion = { id: string; text: string; kind: "YESNO" | "TEXT"; knockout?: "YES" | "NO" };
export type KitSection = { competency: string; questions: string[]; goodAnswer: string };
export type Candidate = { name: string; email: string; phone: string; location: string; headline: string; experienceYears: number; education: string };
export type AppEvent = { at: string; by: string; text: string };
export type AiEvaluation = { score: number; criteria: { id: string; verdict: "MET" | "PARTLY" | "NOT_SHOWN"; evidence: string | null }[]; summary: string; version: string };
export type Assessment = { task: string; due: string; sentAt: string; submittedAt: string | null; answer: string | null; score: number | null; scoredBy: string | null };
export type Reference = { name: string; email: string; relation: string; status: "REQUESTED" | "RECEIVED"; response: string | null; at: string };
export type Check = { item: string; done: boolean; by: string | null };
export type ChecklistTask = { id: string; title: string; owner: "HR" | "MANAGER" | "IT" | "EMPLOYEE" | "FINANCE"; due: string; done: boolean; doneBy: string | null; doneAt: string | null; note?: string };

/** Requests to hire: HR Manager, then Finance (budget), then the Executive Director. */
export const Requisitions = hr.table(
  "requisitions",
  {
    id: uuid().defaultRandom().primaryKey(),
    number: text().notNull(),
    title: text().notNull(),
    departmentId: uuid("department_id").notNull().references(() => Departments.id, { onDelete: "restrict" }),
    gradeId: uuid("grade_id").notNull().references(() => Grades.id, { onDelete: "restrict" }),
    reason: text().notNull(),
    justification: text().notNull(),
    startDate: date("start_date").notNull(),
    contractType: text("contract_type").notNull(),
    monthlyCost: pay("monthly_cost").notNull(),
    funding: text().notNull().default("General fund"),
    budgetCheck: jsonb("budget_check").$type<{ ok: boolean; message: string }>().notNull(),
    status: text().notNull().default("PENDING"),
    steps: jsonb().$type<ApprovalStep[]>().notNull(),
    requestedBy: uuid("requested_by").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    jobId: uuid("job_id"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("hr_requisitions_number").on(t.number),
    check("hr_requisitions_status", sql`${t.status} IN ('PENDING', 'APPROVED', 'REJECTED', 'OPEN', 'FILLED')`),
    check("hr_requisitions_reason", sql`${t.reason} IN ('NEW', 'REPLACEMENT')`),
  ],
);

/** Advertised jobs. Internal jobs never show on the public careers page. */
export const Jobs = hr.table(
  "jobs",
  {
    id: uuid().defaultRandom().primaryKey(),
    requisitionId: uuid("requisition_id").notNull().references(() => Requisitions.id, { onDelete: "restrict" }),
    title: text().notNull(),
    location: text().notNull(),
    contractType: text("contract_type").notNull(),
    summary: text().notNull(),
    description: text().notNull(),
    criteria: jsonb().$type<Criterion[]>().notNull(),
    status: text().notNull().default("OPEN"),
    openAt: date("open_at").notNull(),
    closeAt: date("close_at").notNull(),
    internal: boolean().notNull().default(false),
    questions: jsonb().$type<JobQuestion[]>().notNull().default([]),
    kit: jsonb().$type<KitSection[]>(),
    createdBy: by("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("hr_jobs_requisition").on(t.requisitionId),
    check("hr_jobs_status", sql`${t.status} IN ('DRAFT', 'OPEN', 'CLOSED')`),
  ],
);

/** JobApplications. The screening score is advice only: a person reads every application. */
export const JobApplications = hr.table(
  "applications",
  {
    id: uuid().defaultRandom().primaryKey(),
    jobId: uuid("job_id").notNull().references(() => Jobs.id, { onDelete: "cascade" }),
    candidate: jsonb().$type<Candidate>().notNull(),
    email: text().notNull(),
    alias: text().notNull(),
    stage: text().notNull().default("APPLIED"),
    source: text().notNull().default("Careers page"),
    appliedAt: timestamp("applied_at", { withTimezone: true }).defaultNow().notNull(),
    cv: text().notNull().default(""),
    answers: jsonb().$type<{ q: string; a: string }[]>().notNull().default([]),
    ai: jsonb().$type<AiEvaluation>(),
    rejectionReason: text("rejection_reason"),
    events: jsonb().$type<AppEvent[]>().notNull().default([]),
    flags: jsonb().$type<string[]>().notNull().default([]),
    assessment: jsonb().$type<Assessment>(),
    references: jsonb().$type<Reference[]>(),
    checks: jsonb().$type<Check[]>(),
    tags: jsonb().$type<string[]>().notNull().default([]),
  },
  (t) => [
    uniqueIndex("hr_applications_once").on(t.jobId, t.email),
    index("hr_applications_email").on(t.email),
    check("hr_applications_stage", sql`${t.stage} IN ('APPLIED', 'SCREEN', 'INTERVIEW', 'REFERENCE', 'OFFER', 'HIRED', 'REJECTED')`),
  ],
);

export const Interviews = hr.table(
  "interviews",
  {
    id: uuid().defaultRandom().primaryKey(),
    applicationId: uuid("application_id").notNull().references(() => JobApplications.id, { onDelete: "cascade" }),
    stage: text().notNull(),
    at: timestamp({ withTimezone: true }).notNull(),
    minutes: integer().notNull(),
    mode: text().notNull(),
    location: text().notNull(),
    /** Constituent ids of the panel. */
    panel: jsonb().$type<string[]>().notNull(),
    status: text().notNull().default("SCHEDULED"),
    createdBy: by("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    index("hr_interviews_application").on(t.applicationId),
    check("hr_interviews_stage", sql`${t.stage} IN ('SCREEN', 'INTERVIEW')`),
    check("hr_interviews_status", sql`${t.status} IN ('SCHEDULED', 'DONE', 'CANCELLED')`),
  ],
);

export const Scorecards = hr.table(
  "scorecards",
  {
    id: uuid().defaultRandom().primaryKey(),
    interviewId: uuid("interview_id").notNull().references(() => Interviews.id, { onDelete: "cascade" }),
    interviewer: uuid().notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    ratings: jsonb().$type<{ competency: string; score: number; note: string }[]>().notNull(),
    recommendation: text().notNull(),
    notes: text().notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("hr_scorecards_once").on(t.interviewId, t.interviewer),
    check("hr_scorecards_recommendation", sql`${t.recommendation} IN ('STRONG_YES', 'YES', 'NO', 'STRONG_NO')`),
  ],
);

/**
 * Job offers. Pay and the letter are encrypted; the candidate's signing link
 * is a random token kept encrypted (HR can copy it) and found by a blind index.
 */
export const Offers = hr.table(
  "offers",
  {
    id: uuid().defaultRandom().primaryKey(),
    applicationId: uuid("application_id").notNull().references(() => JobApplications.id, { onDelete: "cascade" }),
    /** Encrypted { basic, allowances, letter }. */
    contentEnc: text("content_enc").notNull(),
    startDate: date("start_date").notNull(),
    contractType: text("contract_type").notNull(),
    probationMonths: integer("probation_months").notNull(),
    inBand: boolean("in_band").notNull(),
    status: text().notNull().default("PENDING_APPROVAL"),
    steps: jsonb().$type<ApprovalStep[]>().notNull(),
    tokenEnc: text("token_enc"),
    tokenBidx: text("token_bidx"),
    signedAt: timestamp("signed_at", { withTimezone: true }),
    signatureName: text("signature_name"),
    createdBy: uuid("created_by").notNull().references(() => Constituents.id, { onDelete: "restrict" }),
    employeeId: uuid("employee_id").references(() => Employees.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("hr_offers_application").on(t.applicationId),
    uniqueIndex("hr_offers_token").on(t.tokenBidx),
    uniqueIndex("hr_offers_one_live").on(t.applicationId).where(sql`status NOT IN ('DECLINED', 'WITHDRAWN')`),
    check("hr_offers_status", sql`${t.status} IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT', 'SIGNED', 'DECLINED', 'WITHDRAWN')`),
  ],
);

/** Public job-alert sign-ups (one row per email). */
export const JobAlerts = hr.table("job_alerts", {
  email: text().primaryKey(),
  interests: jsonb().$type<string[]>().notNull().default([]),
  createdAt: createdAt(),
});

export const Onboardings = hr.table(
  "onboardings",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    startDate: date("start_date").notNull(),
    probationEnd: date("probation_end"),
    status: text().notNull().default("IN_PROGRESS"),
    tasks: jsonb().$type<ChecklistTask[]>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("hr_onboardings_employee").on(t.employeeId),
    check("hr_onboardings_status", sql`${t.status} IN ('IN_PROGRESS', 'DONE')`),
  ],
);

export const Offboardings = hr.table(
  "offboardings",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    type: text().notNull(),
    noticeDate: date("notice_date").notNull(),
    lastDay: date("last_day").notNull(),
    reason: text().notNull().default(""),
    tasks: jsonb().$type<ChecklistTask[]>().notNull(),
    financeClearance: jsonb("finance_clearance").$type<{ advancesOutstanding: string; claimsOwed: string; checkedAt: string }>(),
    accessRevoked: boolean("access_revoked").notNull().default(false),
    /** Encrypted { leaveDays, leavePay, advanceRecovery, note }. */
    finalPayEnc: text("final_pay_enc"),
    status: text().notNull().default("IN_PROGRESS"),
    createdBy: by("created_by"),
    pulseNotifiedAt: timestamp("pulse_notified_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("hr_offboardings_one_open").on(t.employeeId).where(sql`status = 'IN_PROGRESS'`),
    check("hr_offboardings_type", sql`${t.type} IN ('RESIGNATION', 'END_OF_CONTRACT', 'TERMINATION')`),
    check("hr_offboardings_status", sql`${t.status} IN ('IN_PROGRESS', 'DONE')`),
    check("hr_offboardings_dates", sql`${t.lastDay} >= ${t.noticeDate}`),
  ],
);

/** Staff policies. A new version asks everyone to acknowledge again. */
export const Policies = hr.table("policies", {
  id: uuid().defaultRandom().primaryKey(),
  title: text().notNull(),
  version: text().notNull(),
  summary: text().notNull(),
  body: text().notNull(),
  mandatory: boolean().notNull().default(true),
  publishedAt: date("published_at").notNull(),
  updatedBy: by("updated_by"),
  updatedAt: updatedAt(),
});

export const PolicyAcks = hr.table(
  "policy_acks",
  {
    policyId: uuid("policy_id").notNull().references(() => Policies.id, { onDelete: "cascade" }),
    version: text().notNull(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.policyId, t.version, t.employeeId] })],
);

// ─── Payroll, pay items, staff loans (People release 4) ────────────────────

export type PayrollFinding = {
  id: string;
  employeeId: string;
  employeeName: string;
  detector: "NEW_JOINER" | "LEAVER" | "PAY_CHANGE_UNAPPROVED" | "SHARED_BANK" | "NET_SWING" | "NO_ACTIVITY" | "BANK_COOLING_OFF" | "NO_PAY";
  severity: "INFO" | "WARN" | "HIGH";
  message: string;
  status: "OPEN" | "ACCEPTED" | "FIXED";
  resolvedBy: string | null;
  note: string | null;
};

/**
 * One pay run a month: calculated only from records (never typed in), then
 * signed off by three different people: the payroll officer prepares, the HR
 * Manager approves, the payroll approver (Finance Director) approves. YPF
 * Finance pays it; the payroll team records Finance's payment reference.
 * Totals are kept in the clear (payroll team only); payslips are encrypted.
 */
export const PayRuns = hr.table(
  "pay_runs",
  {
    id: uuid().defaultRandom().primaryKey(),
    period: text().notNull(),
    status: text().notNull().default("DRAFT"),
    headcount: integer().notNull().default(0),
    gross: pay("gross").notNull().default("0"),
    deductions: pay("deductions").notNull().default("0"),
    net: pay("net").notNull().default("0"),
    paye: pay("paye").notNull().default("0"),
    ssnitEmployee: pay("ssnit_employee").notNull().default("0"),
    ssnitEmployer: pay("ssnit_employer").notNull().default("0"),
    employerCost: pay("employer_cost").notNull().default("0"),
    previous: jsonb().$type<{ gross: string; net: string; headcount: number } | null>(),
    findings: jsonb().$type<PayrollFinding[]>().notNull().default([]),
    packVersion: text("pack_version").notNull(),
    preparedBy: by("prepared_by"),
    calculatedAt: timestamp("calculated_at", { withTimezone: true }),
    hrApprovedBy: by("hr_approved_by"),
    hrApprovedAt: timestamp("hr_approved_at", { withTimezone: true }),
    approvedBy: by("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    /** The run's reference in YPF Finance. */
    financeRef: text("finance_ref"),
    /** Who recorded the payment, and Finance's payment reference (voucher or transfer batch). */
    paidBy: by("paid_by"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    paymentRef: text("payment_ref"),
    /** The cost journal posted to YPF Finance. */
    journalId: uuid("journal_id"),
    journalRef: text("journal_ref"),
    postedBy: by("posted_by"),
    postedAt: timestamp("posted_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("hr_pay_runs_period").on(t.period),
    check("hr_pay_runs_status", sql`${t.status} IN ('DRAFT', 'CALCULATED', 'HR_APPROVED', 'APPROVED', 'PAID')`),
    check("hr_pay_runs_period_format", sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  ],
);

export const Payslips = hr.table(
  "payslips",
  {
    id: uuid().defaultRandom().primaryKey(),
    runId: uuid("run_id").notNull().references(() => PayRuns.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "restrict" }),
    period: text().notNull(),
    employeeName: text("employee_name").notNull(),
    employeeNo: text("employee_no").notNull(),
    title: text().notNull(),
    department: text().notNull(),
    /** Encrypted { lines, gross, deductions, net, employerCost, paidTo, previousNet }. */
    contentEnc: text("content_enc").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("hr_payslips_run_employee").on(t.runId, t.employeeId), index("hr_payslips_employee").on(t.employeeId, t.period)],
);

/** Bonuses, overtime, arrears, one-off allowances, deductions and final pay: approved by someone other than who added them. */
export const PayItems = hr.table(
  "pay_items",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    description: text().notNull(),
    /** Encrypted amount (GHS). */
    amountEnc: text("amount_enc").notNull(),
    hours: numeric({ precision: 6, scale: 2 }),
    period: text().notNull(),
    until: text(),
    taxable: boolean().notNull(),
    status: text().notNull().default("PENDING"),
    source: text().notNull().default("MANUAL"),
    sourceId: uuid("source_id"),
    requestedBy: uuid("requested_by").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).defaultNow().notNull(),
    decidedBy: uuid("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    note: text(),
  },
  (t) => [
    index("hr_pay_items_period").on(t.period, t.status),
    uniqueIndex("hr_pay_items_one_per_source").on(t.source, t.sourceId, t.kind).where(sql`source_id IS NOT NULL`),
    check("hr_pay_items_kind", sql`${t.kind} IN ('BONUS', 'OVERTIME', 'ARREARS', 'ONE_OFF_ALLOWANCE', 'DEDUCTION', 'LOAN_REPAYMENT', 'ADVANCE_RECOVERY', 'FINAL_PAY')`),
    check("hr_pay_items_status", sql`${t.status} IN ('PENDING', 'APPROVED', 'REJECTED')`),
    check("hr_pay_items_source", sql`${t.source} IN ('MANUAL', 'LOAN', 'OFFBOARDING')`),
    check("hr_pay_items_until", sql`${t.until} IS NULL OR ${t.until} >= ${t.period}`),
  ],
);

export type LoanRepayment = { period: string; amount: string; paid: boolean };

/** Salary advances and staff loans: HR Manager then payroll approver; YPF Finance pays out; repaid through payroll. */
export const StaffLoans = hr.table(
  "staff_loans",
  {
    id: uuid().defaultRandom().primaryKey(),
    number: text().notNull(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "restrict" }),
    type: text().notNull(),
    amount: pay("amount").notNull(),
    months: integer().notNull(),
    monthly: pay("monthly").notNull(),
    reason: text().notNull(),
    status: text().notNull().default("PENDING"),
    steps: jsonb().$type<ApprovalStep[]>().notNull(),
    schedule: jsonb().$type<LoanRepayment[]>().notNull(),
    requestedBy: uuid("requested_by").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).defaultNow().notNull(),
    paidOutAt: timestamp("paid_out_at", { withTimezone: true }),
    paidOutBy: by("paid_out_by"),
    /** YPF Finance's payment reference for the payout. */
    financeRef: text("finance_ref"),
  },
  (t) => [
    uniqueIndex("hr_staff_loans_number").on(t.number),
    uniqueIndex("hr_staff_loans_one_open").on(t.employeeId).where(sql`status IN ('PENDING', 'APPROVED', 'PAID_OUT', 'REPAYING')`),
    check("hr_staff_loans_type", sql`${t.type} IN ('SALARY_ADVANCE', 'STAFF_LOAN')`),
    check("hr_staff_loans_status", sql`${t.status} IN ('PENDING', 'APPROVED', 'PAID_OUT', 'REPAYING', 'CLEARED', 'REJECTED')`),
    check("hr_staff_loans_months", sql`${t.months} BETWEEN 1 AND 12`),
    check("hr_staff_loans_amount", sql`${t.amount} > 0`),
  ],
);

// ─── Grow and engage (People release 5) ────────────────────────────────────

export type GoalUpdate = { at: string; by: string; progress: number; note: string };

/** Goals set by the person or their manager; updated by either. */
export const Goals = hr.table(
  "goals",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    title: text().notNull(),
    measure: text().notNull(),
    due: date().notNull(),
    progress: integer().notNull().default(0),
    status: text().notNull().default("ON_TRACK"),
    supports: text(),
    updates: jsonb().$type<GoalUpdate[]>().notNull().default([]),
    createdBy: by("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    index("hr_goals_employee").on(t.employeeId),
    check("hr_goals_status", sql`${t.status} IN ('ON_TRACK', 'AT_RISK', 'DONE')`),
    check("hr_goals_progress", sql`${t.progress} BETWEEN 0 AND 100`),
  ],
);

export const ReviewCycles = hr.table(
  "review_cycles",
  {
    id: uuid().defaultRandom().primaryKey(),
    name: text().notNull(),
    kind: text().notNull(),
    opens: date().notNull(),
    selfDue: date("self_due").notNull(),
    managerDue: date("manager_due").notNull(),
    status: text().notNull().default("OPEN"),
    createdBy: by("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    check("hr_review_cycles_kind", sql`${t.kind} IN ('ANNUAL', 'MID_YEAR', 'PROBATION')`),
    check("hr_review_cycles_status", sql`${t.status} IN ('OPEN', 'CALIBRATION', 'CLOSED')`),
  ],
);

/** One review per person per cycle. Written words are encrypted ({ self, manager, peers }); ratings and stage in the clear. */
export const Reviews = hr.table(
  "reviews",
  {
    id: uuid().defaultRandom().primaryKey(),
    cycleId: uuid("cycle_id").notNull().references(() => ReviewCycles.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    managerId: uuid("manager_id").references(() => Employees.id, { onDelete: "set null" }),
    contentEnc: text("content_enc"),
    selfRating: integer("self_rating"),
    managerRating: integer("manager_rating"),
    calibrated: integer(),
    status: text().notNull().default("SELF"),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("hr_reviews_cycle_employee").on(t.cycleId, t.employeeId),
    index("hr_reviews_manager").on(t.managerId),
    check("hr_reviews_status", sql`${t.status} IN ('SELF', 'MANAGER', 'CALIBRATION', 'DONE')`),
  ],
);

export const Kudos = hr.table(
  "kudos",
  {
    id: uuid().defaultRandom().primaryKey(),
    fromId: uuid("from_id").notNull().references(() => Constituents.id, { onDelete: "cascade" }),
    toId: uuid("to_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    value: text().notNull(),
    message: text().notNull(),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("hr_kudos_at").on(t.at)],
);

export type PipMilestone = { text: string; due: string; done: boolean };

/** Performance improvement plans: started by HR or the manager; HR records the outcome. Reason encrypted. */
export const Pips = hr.table(
  "pips",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    managerId: uuid("manager_id").references(() => Employees.id, { onDelete: "set null" }),
    reasonEnc: text("reason_enc").notNull(),
    start: date().notNull(),
    end: date().notNull(),
    milestones: jsonb().$type<PipMilestone[]>().notNull(),
    status: text().notNull().default("ACTIVE"),
    outcomeEnc: text("outcome_enc"),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("hr_pips_one_active").on(t.employeeId).where(sql`status = 'ACTIVE'`),
    check("hr_pips_status", sql`${t.status} IN ('ACTIVE', 'PASSED', 'NOT_MET')`),
    check("hr_pips_dates", sql`${t.end} > ${t.start}`),
  ],
);

export const Courses = hr.table("courses", {
  id: uuid().defaultRandom().primaryKey(),
  title: text().notNull(),
  provider: text().notNull(),
  kind: text().notNull(),
  hours: numeric({ precision: 6, scale: 1 }).notNull(),
  mandatory: boolean().notNull().default(false),
  validMonths: integer("valid_months"),
  description: text().notNull().default(""),
  /** Where to take it: the online course, booking page or reading (https). */
  link: text(),
  /** Reading material staff read right in YPF People (plain text, paragraphs). */
  content: text().notNull().default(""),
  active: boolean().notNull().default(true),
  updatedBy: by("updated_by"),
  updatedAt: updatedAt(),
}, (t) => [check("hr_courses_kind", sql`${t.kind} IN ('ONLINE', 'IN_PERSON')`)]);

export const TrainingRecords = hr.table(
  "training_records",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    courseId: uuid("course_id").notNull().references(() => Courses.id, { onDelete: "cascade" }),
    status: text().notNull().default("ASSIGNED"),
    due: date(),
    completedAt: date("completed_at"),
    expiresAt: date("expires_at"),
    certificate: text(),
    assignedBy: by("assigned_by"),
    createdAt: createdAt(),
  },
  (t) => [
    index("hr_training_employee").on(t.employeeId),
    uniqueIndex("hr_training_one_open").on(t.employeeId, t.courseId).where(sql`status <> 'COMPLETED'`),
    check("hr_training_status", sql`${t.status} IN ('ASSIGNED', 'IN_PROGRESS', 'COMPLETED')`),
  ],
);

export const TrainingRequests = hr.table(
  "training_requests",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    title: text().notNull(),
    provider: text().notNull(),
    cost: pay("cost").notNull(),
    reason: text().notNull(),
    status: text().notNull().default("PENDING"),
    budgetCheck: text("budget_check").notNull(),
    decidedBy: by("decided_by"),
    note: text(),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [check("hr_training_requests_status", sql`${t.status} IN ('PENDING', 'APPROVED', 'REJECTED')`)],
);

export type CaseAccessRequest = {
  id: string;
  requestedBy: string;
  reason: string;
  at: string;
  status: "WAITING_HR" | "WAITING_ED" | "APPROVED" | "DECLINED" | "WITHDRAWN";
  decisions: { by: string; at: string; step: "HR" | "ED"; approved: boolean; comment: string | null }[];
  expiresAt: string | null;
};

/**
 * Employee relations and safeguarding cases. Everything about who and what is
 * encrypted ({ subjectName, summary, timeline, outcome }); the follow-up code
 * is kept only as a blind index. The HR Manager sees every case; the Executive
 * Director safeguarding; others only as named on the team or with live
 * break-glass access (HR Manager, then Executive Director; 72 hours).
 */
export const ErCases = hr.table(
  "er_cases",
  {
    id: uuid().defaultRandom().primaryKey(),
    number: text().notNull(),
    kind: text().notNull(),
    subjectEmployeeId: uuid("subject_employee_id").references(() => Employees.id, { onDelete: "set null" }),
    reportedBy: uuid("reported_by"),
    anonymous: boolean().notNull().default(false),
    followUpBidx: text("follow_up_bidx"),
    contentEnc: text("content_enc").notNull(),
    severity: text().notNull(),
    status: text().notNull().default("OPEN"),
    respondBy: date("respond_by").notNull(),
    owner: uuid(),
    team: jsonb().$type<string[]>().notNull().default([]),
    access: jsonb().$type<CaseAccessRequest[]>().notNull().default([]),
    openedAt: timestamp("opened_at", { withTimezone: true }).defaultNow().notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("hr_er_cases_number").on(t.number),
    uniqueIndex("hr_er_cases_follow_up").on(t.followUpBidx),
    check("hr_er_cases_kind", sql`${t.kind} IN ('DISCIPLINARY', 'GRIEVANCE', 'SAFEGUARDING')`),
    check("hr_er_cases_severity", sql`${t.severity} IN ('LOW', 'MEDIUM', 'HIGH')`),
    check("hr_er_cases_status", sql`${t.status} IN ('OPEN', 'INVESTIGATING', 'HEARING', 'OUTCOME', 'APPEAL', 'CLOSED')`),
  ],
);

export type SurveyQuestion = { id: string; text: string; kind: "SCALE" | "ENPS" | "TEXT" };

export const Surveys = hr.table("surveys", {
  id: uuid().defaultRandom().primaryKey(),
  title: text().notNull(),
  intro: text().notNull().default(""),
  questions: jsonb().$type<SurveyQuestion[]>().notNull(),
  opens: date().notNull(),
  closes: date().notNull(),
  audience: integer().notNull().default(0),
  createdBy: by("created_by"),
  createdAt: createdAt(),
});

/** Answers, with nothing that says who gave them. */
export const SurveyResponses = hr.table(
  "survey_responses",
  {
    id: uuid().defaultRandom().primaryKey(),
    surveyId: uuid("survey_id").notNull().references(() => Surveys.id, { onDelete: "cascade" }),
    answers: jsonb().$type<Record<string, number | string>>().notNull(),
  },
  (t) => [index("hr_survey_responses_survey").on(t.surveyId)],
);

/** Who has answered (so nobody answers twice), kept apart from the answers. */
export const SurveyRespondents = hr.table(
  "survey_respondents",
  {
    surveyId: uuid("survey_id").notNull().references(() => Surveys.id, { onDelete: "cascade" }),
    constituentId: uuid("constituent_id").notNull().references(() => Constituents.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.surveyId, t.constituentId] })],
);

export const Benefits = hr.table("benefits", {
  id: uuid().defaultRandom().primaryKey(),
  name: text().notNull(),
  provider: text().notNull(),
  description: text().notNull(),
  employerCost: text("employer_cost").notNull(),
  employeeCost: text("employee_cost").notNull(),
  dependants: boolean().notNull().default(false),
  eligible: text().notNull(),
  active: boolean().notNull().default(true),
  updatedAt: updatedAt(),
});

export type Dependant = { name: string; relation: string; dob: string };

export const BenefitEnrolments = hr.table(
  "benefit_enrolments",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    benefitId: uuid("benefit_id").notNull().references(() => Benefits.id, { onDelete: "cascade" }),
    since: date().notNull(),
    /** Encrypted dependants (names and dates of birth). */
    dependantsEnc: text("dependants_enc"),
  },
  (t) => [uniqueIndex("hr_benefit_enrolments_unique").on(t.employeeId, t.benefitId)],
);

export const WelfareRequests = hr.table(
  "welfare_requests",
  {
    id: uuid().defaultRandom().primaryKey(),
    employeeId: uuid("employee_id").notNull().references(() => Employees.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    amount: pay("amount").notNull(),
    note: text().notNull().default(""),
    status: text().notNull().default("PENDING"),
    decidedBy: by("decided_by"),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
    financeRef: text("finance_ref"),
    paidBy: by("paid_by"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
  },
  (t) => [
    check("hr_welfare_kind", sql`${t.kind} IN ('BEREAVEMENT', 'WEDDING', 'CHILDBIRTH', 'HOSPITAL')`),
    check("hr_welfare_status", sql`${t.status} IN ('PENDING', 'APPROVED', 'PAID', 'REJECTED')`),
  ],
);

/** The automation switches (rules are in code); HR turns them on or off with a reason. */
export const AutomationRules = hr.table("automation_rules", {
  id: text().primaryKey(),
  enabled: boolean().notNull().default(true),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  lastResult: text("last_result"),
  updatedBy: by("updated_by"),
  updatedAt: updatedAt(),
});

export const AutomationRuns = hr.table(
  "automation_runs",
  {
    id: uuid().defaultRandom().primaryKey(),
    ruleId: text("rule_id").notNull(),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
    result: text().notNull(),
    count: integer().notNull().default(0),
    manual: boolean().notNull().default(false),
    by: uuid(),
  },
  (t) => [index("hr_automation_runs_at").on(t.at)],
);
