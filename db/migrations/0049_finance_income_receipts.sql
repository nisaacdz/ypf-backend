CREATE TABLE "fin"."income_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"receipt_no" text NOT NULL,
	"subledger_tx_id" uuid,
	"payer_name" text NOT NULL,
	"payer_email" text,
	"payer_phone" text,
	"donor_type" text,
	"member_id" uuid,
	"project_id" uuid,
	"purpose" text,
	"items" jsonb,
	"amount" numeric(19, 4) NOT NULL,
	"channel" text NOT NULL,
	"reference" text NOT NULL,
	"received_on" date NOT NULL,
	"note" text,
	"status" text DEFAULT 'RECEIVED' NOT NULL,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"journal_entry_id" uuid,
	"voided_by" uuid,
	"voided_at" timestamp with time zone,
	"void_reason" text,
	CONSTRAINT "income_receipts_receipt_no_unique" UNIQUE("receipt_no")
);
--> statement-breakpoint
ALTER TABLE "fin"."income_receipts" ADD CONSTRAINT "income_receipts_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."income_receipts" ADD CONSTRAINT "income_receipts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "activities"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "income_receipts_entity_kind_idx" ON "fin"."income_receipts" USING btree ("entity_id","kind","received_on");--> statement-breakpoint
CREATE UNIQUE INDEX "income_receipts_reference_unique" ON "fin"."income_receipts" USING btree ("entity_id","channel",upper("reference")) WHERE channel <> 'CASH' AND status <> 'VOIDED';--> statement-breakpoint
ALTER TABLE "fin"."income_receipts" ADD CONSTRAINT "income_receipts_kind_check" CHECK ("kind" IN ('DUES', 'DONATION', 'SALE'));--> statement-breakpoint
ALTER TABLE "fin"."income_receipts" ADD CONSTRAINT "income_receipts_status_check" CHECK ("status" IN ('RECEIVED', 'VOIDED'));--> statement-breakpoint
ALTER TABLE "fin"."income_receipts" ADD CONSTRAINT "income_receipts_channel_check" CHECK ("channel" IN ('CASH', 'CHEQUE', 'BANK', 'MOMO'));--> statement-breakpoint
ALTER TABLE "fin"."income_receipts" ADD CONSTRAINT "income_receipts_amount_check" CHECK ("amount" > 0);
