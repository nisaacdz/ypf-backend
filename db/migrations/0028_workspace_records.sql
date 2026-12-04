-- Phase 3 of the UMS restructure: typed workspace records replace the JSON
-- that six workspaces (governance, legal, welfare, sponsorship, institutional,
-- records) stored in workspace_notes.body. Media, graphics and technical notes
-- are left alone: those workspaces move to Studio and Pulse.
CREATE TYPE "logs"."workspace_record_kind" AS ENUM('governance', 'legal', 'welfare', 'sponsorship', 'institutional', 'records');--> statement-breakpoint
CREATE TYPE "logs"."workspace_record_priority" AS ENUM('LOW', 'MEDIUM', 'HIGH', 'URGENT');--> statement-breakpoint
CREATE TABLE "logs"."workspace_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"committee_id" uuid NOT NULL,
	"workspace" "logs"."workspace_record_kind" NOT NULL,
	"area" text NOT NULL,
	"category" text NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"priority" "logs"."workspace_record_priority" DEFAULT 'MEDIUM' NOT NULL,
	"owner" text,
	"details" text NOT NULL,
	"outcome" text,
	"fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "logs"."workspace_attachments" ALTER COLUMN "note_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "logs"."workspace_attachments" ADD COLUMN "record_id" uuid;--> statement-breakpoint
ALTER TABLE "logs"."workspace_records" ADD CONSTRAINT "workspace_records_committee_id_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "core"."committees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "logs"."workspace_records" ADD CONSTRAINT "workspace_records_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "logs"."workspace_records" ADD CONSTRAINT "workspace_records_updated_by_constituents_id_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_workspace_records_committee" ON "logs"."workspace_records" USING btree ("committee_id","workspace","area");--> statement-breakpoint
ALTER TABLE "logs"."workspace_attachments" ADD CONSTRAINT "workspace_attachments_record_id_workspace_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "logs"."workspace_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_workspace_attachments_record" ON "logs"."workspace_attachments" USING btree ("committee_id","record_id");--> statement-breakpoint
ALTER TABLE "logs"."workspace_attachments" ADD CONSTRAINT "workspace_attachments_parent" CHECK ("logs"."workspace_attachments"."note_id" IS NOT NULL OR "logs"."workspace_attachments"."record_id" IS NOT NULL);--> statement-breakpoint
-- Data: copy each valid record note into workspace_records, keeping its id so
-- links and attachments still resolve. A note whose body is not valid JSON, or
-- lacks the fields the UMS needs (area, category, title, details), is skipped
-- and stays a note. Nothing is hard-deleted.
CREATE FUNCTION "logs"."_ypf_try_jsonb"(t text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN t::jsonb;
EXCEPTION WHEN others THEN
  RETURN NULL;
END
$$;--> statement-breakpoint
INSERT INTO "logs"."workspace_records" (
	"id", "committee_id", "workspace", "area", "category", "title", "status",
	"priority", "owner", "details", "outcome", "fields", "created_by",
	"created_at", "updated_at"
)
SELECT
	t.id,
	t.committee_id,
	t.ws::"logs"."workspace_record_kind",
	t.b->>'area',
	t.b->>'category',
	t.b->>'title',
	COALESCE(NULLIF(t.b->>'status', ''), 'OPEN'),
	CASE WHEN t.b->>'priority' IN ('LOW', 'MEDIUM', 'HIGH', 'URGENT')
		THEN (t.b->>'priority')::"logs"."workspace_record_priority"
		ELSE 'MEDIUM' END,
	NULLIF(t.b->>'owner', ''),
	t.b->>'details',
	NULLIF(t.b->>'outcome', ''),
	jsonb_strip_nulls(t.b - ARRAY['kind', 'id', 'area', 'category', 'title', 'status',
		'priority', 'owner', 'details', 'outcome', 'authorName', 'createdAt']),
	t.author_id,
	t.created_at,
	t.created_at
FROM (
	SELECT p.*, substring(p.b->>'kind' from '^ypf\.([a-z]+)\.record\.v1$') AS ws
	FROM (
		SELECT n.id, n.committee_id, n.author_id, n.created_at,
			"logs"."_ypf_try_jsonb"(n.body) AS b
		FROM "logs"."workspace_notes" n
		WHERE n.deleted_at IS NULL AND n.entity_type = 'workspace'
	) p
	WHERE jsonb_typeof(p.b) = 'object'
) t
WHERE t.ws IN ('governance', 'legal', 'welfare', 'sponsorship', 'institutional', 'records')
	AND COALESCE(t.b->>'area', '') <> ''
	AND COALESCE(t.b->>'category', '') <> ''
	AND COALESCE(t.b->>'title', '') <> ''
	AND COALESCE(t.b->>'details', '') <> ''
	AND (t.ws <> 'governance' OR COALESCE(t.b->>'governanceAlias', '') <> '');--> statement-breakpoint
-- Move the converted notes' attachments onto the records (same ids).
UPDATE "logs"."workspace_attachments" a
SET "record_id" = a."note_id", "note_id" = NULL
WHERE a."note_id" IN (SELECT r."id" FROM "logs"."workspace_records" r);--> statement-breakpoint
-- Retire the converted notes (soft delete; the original JSON stays in body).
UPDATE "logs"."workspace_notes"
SET "deleted_at" = now()
WHERE "deleted_at" IS NULL AND "id" IN (SELECT r."id" FROM "logs"."workspace_records" r);--> statement-breakpoint
DROP FUNCTION "logs"."_ypf_try_jsonb"(text);
