-- YPF People, first slice: clocking in and out from every YPF app.
-- New schema `hr`: work sites, the clock-in rules (one row) and clock entries
-- (one per person per day; selfies are deleted after keep_photos_days).
CREATE SCHEMA "hr";
--> statement-breakpoint
CREATE TYPE "hr"."clock_site_kind" AS ENUM('OFFICE', 'PARTNER');--> statement-breakpoint
CREATE TYPE "hr"."clock_workplace" AS ENUM('OFFICE', 'FIELD', 'REMOTE');--> statement-breakpoint
CREATE TABLE "hr"."attendance_policy" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"require_photo" boolean DEFAULT true NOT NULL,
	"require_location" boolean DEFAULT true NOT NULL,
	"office_radius_m" integer DEFAULT 150 NOT NULL,
	"max_accuracy_m" integer DEFAULT 100 NOT NULL,
	"keep_photos_days" integer DEFAULT 30 NOT NULL,
	"late_after" text DEFAULT '09:15' NOT NULL,
	"timezone" text DEFAULT 'Africa/Accra' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_policy_single_row" CHECK ("hr"."attendance_policy"."id" = 1),
	CONSTRAINT "attendance_policy_late_after" CHECK ("hr"."attendance_policy"."late_after" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
	CONSTRAINT "attendance_policy_keep_photos" CHECK ("hr"."attendance_policy"."keep_photos_days" BETWEEN 1 AND 365)
);
--> statement-breakpoint
CREATE TABLE "hr"."clock_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"constituent_id" uuid NOT NULL,
	"app" text NOT NULL,
	"work_date" date NOT NULL,
	"workplace" "hr"."clock_workplace" NOT NULL,
	"place" text NOT NULL,
	"clock_in_at" timestamp with time zone NOT NULL,
	"clock_out_at" timestamp with time zone,
	"late" boolean DEFAULT false NOT NULL,
	"flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"proof_in" jsonb NOT NULL,
	"proof_out" jsonb,
	"photo_in" "bytea",
	"photo_in_type" text,
	"photo_out" "bytea",
	"photo_out_type" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clock_entries_out_after_in" CHECK ("hr"."clock_entries"."clock_out_at" IS NULL OR "hr"."clock_entries"."clock_out_at" >= "hr"."clock_entries"."clock_in_at")
);
--> statement-breakpoint
CREATE TABLE "hr"."work_sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" "hr"."clock_site_kind" NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"radius_m" integer NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_sites_lat" CHECK ("hr"."work_sites"."lat" BETWEEN -90 AND 90),
	CONSTRAINT "work_sites_lng" CHECK ("hr"."work_sites"."lng" BETWEEN -180 AND 180),
	CONSTRAINT "work_sites_radius" CHECK ("hr"."work_sites"."radius_m" BETWEEN 10 AND 50000)
);
--> statement-breakpoint
ALTER TABLE "hr"."attendance_policy" ADD CONSTRAINT "attendance_policy_updated_by_constituents_id_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."clock_entries" ADD CONSTRAINT "clock_entries_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_clock_entries_person_day" ON "hr"."clock_entries" USING btree ("constituent_id","work_date");--> statement-breakpoint
CREATE INDEX "idx_clock_entries_day" ON "hr"."clock_entries" USING btree ("work_date");--> statement-breakpoint
-- Starting rules and sites: the same ones the apps have shown so far. HR can
-- change them in People (Settings -> Attendance).
INSERT INTO "hr"."attendance_policy" ("id") VALUES (1) ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "hr"."work_sites" ("name", "kind", "lat", "lng", "radius_m") VALUES
	('YPF office, East Legon', 'OFFICE', 5.6357, -0.1612, 150),
	('University of Ghana, Legon (partner)', 'PARTNER', 5.6506, -0.1869, 900),
	('University of Cape Coast (partner)', 'PARTNER', 5.1153, -1.2905, 1200);
