-- Phase 2 of the UMS restructure: stop data the UMS collected from being lost.
--  * chapters: campus, region, email, phone (the UMS form sent them; there
--    were no columns, so they were dropped on save)
--  * members: status (ACTIVE default for every existing membership) plus
--    member_status_changes history
--  * events: meeting_link as its own field (see the data step at the end)
--  * projects: committee_id, the owning committee
CREATE TYPE "core"."member_status" AS ENUM('ACTIVE', 'INACTIVE', 'ALUMNI', 'SUSPENDED');--> statement-breakpoint
CREATE TABLE "core"."member_status_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid NOT NULL,
	"from_status" "core"."member_status" NOT NULL,
	"to_status" "core"."member_status" NOT NULL,
	"reason" text,
	"changed_by" uuid,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "core"."chapters" ADD COLUMN "campus" text;--> statement-breakpoint
ALTER TABLE "core"."chapters" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "core"."chapters" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "core"."chapters" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "core"."members" ADD COLUMN "status" "core"."member_status" DEFAULT 'ACTIVE' NOT NULL;--> statement-breakpoint
ALTER TABLE "activities"."events" ADD COLUMN "meeting_link" text;--> statement-breakpoint
ALTER TABLE "activities"."projects" ADD COLUMN "committee_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."member_status_changes" ADD CONSTRAINT "member_status_changes_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "core"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."member_status_changes" ADD CONSTRAINT "member_status_changes_changed_by_constituents_id_fk" FOREIGN KEY ("changed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_member_status_changes_member" ON "core"."member_status_changes" USING btree ("member_id","changed_at");--> statement-breakpoint
ALTER TABLE "activities"."projects" ADD CONSTRAINT "projects_committee_id_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "core"."committees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Move meeting links out of event objectives. The UMS packed them as
-- "<description>\n\nMeeting link: <url>", which also showed them on the
-- public website. Same pattern the UMS used to read them back.
UPDATE "activities"."events"
SET
  "meeting_link" = (regexp_match("objective", 'Meeting link:\s*(\S+)', 'i'))[1],
  "objective" = NULLIF(btrim(regexp_replace("objective", '\n?\n?Meeting link:\s*\S+', '', 'i')), '')
WHERE "meeting_link" IS NULL
  AND "objective" ~* 'Meeting link:\s*\S+';
