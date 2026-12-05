CREATE TABLE "fin"."oversight_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"audit_event_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"by" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "oversight_notes_event_idx" ON "fin"."oversight_notes" USING btree ("audit_event_id","at");--> statement-breakpoint
ALTER TABLE "fin"."oversight_notes" ADD CONSTRAINT "oversight_notes_kind_check" CHECK ("kind" IN ('QUERY', 'ANSWER', 'REVIEWED'));
--> statement-breakpoint
-- Notes are a record of what the board asked and what Finance said: never edited or removed.
CREATE TRIGGER oversight_notes_no_update
BEFORE UPDATE ON fin.oversight_notes
FOR EACH ROW EXECUTE FUNCTION core.block_mutation();
--> statement-breakpoint
CREATE TRIGGER oversight_notes_no_delete
BEFORE DELETE ON fin.oversight_notes
FOR EACH ROW EXECUTE FUNCTION core.block_mutation();
