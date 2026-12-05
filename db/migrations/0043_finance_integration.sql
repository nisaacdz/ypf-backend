CREATE TABLE "fin"."document_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"doc_type" text NOT NULL,
	"doc_id" uuid NOT NULL,
	"receipt_id" uuid NOT NULL,
	"added_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fin"."budget_lines" ADD COLUMN "phasing" jsonb;--> statement-breakpoint
ALTER TABLE "fin"."receipts" ADD COLUMN "file_name" text;--> statement-breakpoint
ALTER TABLE "fin"."receipts" ADD COLUMN "purpose" text DEFAULT 'RECEIPT' NOT NULL;--> statement-breakpoint
ALTER TABLE "fin"."document_attachments" ADD CONSTRAINT "document_attachments_receipt_id_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "fin"."receipts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "document_attachments_unique" ON "fin"."document_attachments" USING btree ("doc_type","doc_id","receipt_id");--> statement-breakpoint
CREATE INDEX "document_attachments_doc_idx" ON "fin"."document_attachments" USING btree ("doc_type","doc_id");--> statement-breakpoint
ALTER TABLE "fin"."receipts" ADD CONSTRAINT "receipts_purpose_check" CHECK ("purpose" IN ('RECEIPT', 'ATTACHMENT'));--> statement-breakpoint
ALTER TABLE "fin"."document_attachments" ADD CONSTRAINT "document_attachments_doc_type_check" CHECK ("doc_type" IN ('finance.spend_request', 'finance.cash_advance'));--> statement-breakpoint
ALTER TABLE "fin"."budget_lines" ADD CONSTRAINT "budget_lines_phasing_check" CHECK ("phasing" IS NULL OR (jsonb_typeof("phasing") = 'array' AND jsonb_array_length("phasing") = 12));
