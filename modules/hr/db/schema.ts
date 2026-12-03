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
  pgSchema,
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
