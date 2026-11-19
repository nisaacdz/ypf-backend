CREATE TABLE "fin"."expense_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"number" text,
	"title" text NOT NULL,
	"claimant_id" uuid NOT NULL,
	"spend_request_id" uuid,
	"currency" text NOT NULL,
	"total" numeric(19, 4) NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"over_budget" boolean DEFAULT false NOT NULL,
	"policy_flags" jsonb,
	"workflow_instance_id" uuid,
	"accrual_journal_id" uuid,
	"payment_journal_id" uuid,
	"paid_by" uuid,
	"paid_at" timestamp with time zone,
	"payment_reference" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	CONSTRAINT "expense_claims_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "fin"."expense_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"claim_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"expense_date" date NOT NULL,
	"merchant" text NOT NULL,
	"description" text NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"account_id" uuid NOT NULL,
	"fund_id" uuid,
	"project_id" uuid,
	"event_id" uuid,
	"chapter_id" uuid,
	"committee_id" uuid,
	"department_id" uuid,
	"receipt_id" uuid,
	"justification" text,
	"flags" jsonb
);
--> statement-breakpoint
CREATE TABLE "fin"."receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"uploaded_by" uuid NOT NULL,
	"document_external_id" text NOT NULL,
	"mime_type" text NOT NULL,
	"size" integer NOT NULL,
	"sha256" text NOT NULL,
	"dhash" text,
	"extraction_status" text DEFAULT 'NONE' NOT NULL,
	"extraction" jsonb,
	"ai_interaction_id" uuid,
	"merchant" text,
	"receipt_date" date,
	"total" numeric(19, 4),
	"currency" text,
	"receipt_number" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fin"."expense_claims" ADD CONSTRAINT "expense_claims_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."expense_claims" ADD CONSTRAINT "expense_claims_spend_request_id_spend_requests_id_fk" FOREIGN KEY ("spend_request_id") REFERENCES "fin"."spend_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."expense_lines" ADD CONSTRAINT "expense_lines_claim_id_expense_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "fin"."expense_claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."expense_lines" ADD CONSTRAINT "expense_lines_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "fin"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."expense_lines" ADD CONSTRAINT "expense_lines_fund_id_funds_id_fk" FOREIGN KEY ("fund_id") REFERENCES "fin"."funds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."expense_lines" ADD CONSTRAINT "expense_lines_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "activities"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."expense_lines" ADD CONSTRAINT "expense_lines_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "activities"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."expense_lines" ADD CONSTRAINT "expense_lines_chapter_id_chapters_id_fk" FOREIGN KEY ("chapter_id") REFERENCES "core"."chapters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."expense_lines" ADD CONSTRAINT "expense_lines_committee_id_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "core"."committees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."expense_lines" ADD CONSTRAINT "expense_lines_receipt_id_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "fin"."receipts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."receipts" ADD CONSTRAINT "receipts_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "expense_claims_claimant_idx" ON "fin"."expense_claims" USING btree ("claimant_id","created_at");--> statement-breakpoint
CREATE INDEX "expense_claims_status_idx" ON "fin"."expense_claims" USING btree ("entity_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "expense_lines_order_unique" ON "fin"."expense_lines" USING btree ("claim_id","line_no");--> statement-breakpoint
CREATE UNIQUE INDEX "expense_lines_receipt_unique" ON "fin"."expense_lines" USING btree ("receipt_id") WHERE receipt_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "receipts_sha_idx" ON "fin"."receipts" USING btree ("entity_id","sha256");--> statement-breakpoint
CREATE INDEX "receipts_entity_created_idx" ON "fin"."receipts" USING btree ("entity_id","created_at");--> statement-breakpoint
ALTER TABLE "fin"."expense_claims" ADD CONSTRAINT "expense_claims_status_check" CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED'));
--> statement-breakpoint
ALTER TABLE "fin"."expense_claims" ADD CONSTRAINT "expense_claims_total_check" CHECK (total > 0);
--> statement-breakpoint
ALTER TABLE "fin"."expense_lines" ADD CONSTRAINT "expense_lines_amount_check" CHECK (amount > 0);
--> statement-breakpoint
ALTER TABLE "fin"."receipts" ADD CONSTRAINT "receipts_extraction_status_check" CHECK (extraction_status IN ('NONE', 'DONE', 'FAILED', 'UNAVAILABLE'));
--> statement-breakpoint
-- Once a claim is approved its lines are the accounting record: no edits.
CREATE OR REPLACE FUNCTION fin.expense_lines_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM fin.expense_claims WHERE id = COALESCE(NEW.claim_id, OLD.claim_id);
  IF st IN ('APPROVED', 'PAID') THEN
    RAISE EXCEPTION 'CLAIM_LOCKED: lines of an % claim cannot be changed', lower(st)
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$;
--> statement-breakpoint
CREATE TRIGGER expense_lines_guard
BEFORE INSERT OR UPDATE OR DELETE ON fin.expense_lines
FOR EACH ROW EXECUTE FUNCTION fin.expense_lines_guard();
