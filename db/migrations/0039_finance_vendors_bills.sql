CREATE TABLE "fin"."bill_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bill_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"description" text NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"account_id" uuid NOT NULL,
	"fund_id" uuid,
	"project_id" uuid,
	"event_id" uuid,
	"chapter_id" uuid,
	"committee_id" uuid,
	"department_id" uuid
);
--> statement-breakpoint
CREATE TABLE "fin"."bills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"number" text,
	"vendor_id" uuid NOT NULL,
	"vendor_invoice_no" text NOT NULL,
	"invoice_date" date NOT NULL,
	"due_date" date NOT NULL,
	"currency" text NOT NULL,
	"total" numeric(19, 4) NOT NULL,
	"wht_tax_code_id" uuid,
	"wht_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"amount_paid" numeric(19, 4) DEFAULT '0' NOT NULL,
	"spend_request_id" uuid,
	"document_receipt_id" uuid,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"over_budget" boolean DEFAULT false NOT NULL,
	"flags" jsonb,
	"justification" text,
	"workflow_instance_id" uuid,
	"journal_entry_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_at" timestamp with time zone,
	CONSTRAINT "bills_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "fin"."tax_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"category" text,
	"rate_percent" numeric(7, 4) NOT NULL,
	"account_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"effective_to" date,
	"active" boolean DEFAULT false NOT NULL,
	"confirmed_by" uuid,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "fin"."vendor_payment_methods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"vendor_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"provider" text NOT NULL,
	"provider_code" text,
	"branch" text,
	"account_name" text NOT NULL,
	"number_enc" text NOT NULL,
	"number_bidx" text NOT NULL,
	"number_last4" text NOT NULL,
	"status" text DEFAULT 'PENDING_APPROVAL' NOT NULL,
	"requested_by" uuid NOT NULL,
	"evidence" text,
	"resolved_name" text,
	"name_match_score" numeric(4, 3),
	"risk_flags" jsonb,
	"approved_by" uuid,
	"verification_method" text,
	"verification_note" text,
	"approved_at" timestamp with time zone,
	"active_from" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fin"."vendors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"legal_name" text NOT NULL,
	"trading_name" text,
	"kind" text NOT NULL,
	"tin_enc" text,
	"tin_bidx" text,
	"registration_no" text,
	"email" text,
	"phone" text,
	"address" text,
	"wht_category" text DEFAULT 'SERVICES' NOT NULL,
	"status" text DEFAULT 'PENDING_VERIFICATION' NOT NULL,
	"created_by" uuid NOT NULL,
	"verified_by" uuid,
	"verified_at" timestamp with time zone,
	"blocked_reason" text,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fin"."bill_lines" ADD CONSTRAINT "bill_lines_bill_id_bills_id_fk" FOREIGN KEY ("bill_id") REFERENCES "fin"."bills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bill_lines" ADD CONSTRAINT "bill_lines_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "fin"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bill_lines" ADD CONSTRAINT "bill_lines_fund_id_funds_id_fk" FOREIGN KEY ("fund_id") REFERENCES "fin"."funds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bill_lines" ADD CONSTRAINT "bill_lines_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "activities"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bill_lines" ADD CONSTRAINT "bill_lines_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "activities"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bill_lines" ADD CONSTRAINT "bill_lines_chapter_id_chapters_id_fk" FOREIGN KEY ("chapter_id") REFERENCES "core"."chapters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bill_lines" ADD CONSTRAINT "bill_lines_committee_id_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "core"."committees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bills" ADD CONSTRAINT "bills_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bills" ADD CONSTRAINT "bills_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "fin"."vendors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bills" ADD CONSTRAINT "bills_wht_tax_code_id_tax_codes_id_fk" FOREIGN KEY ("wht_tax_code_id") REFERENCES "fin"."tax_codes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bills" ADD CONSTRAINT "bills_spend_request_id_spend_requests_id_fk" FOREIGN KEY ("spend_request_id") REFERENCES "fin"."spend_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bills" ADD CONSTRAINT "bills_document_receipt_id_receipts_id_fk" FOREIGN KEY ("document_receipt_id") REFERENCES "fin"."receipts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."tax_codes" ADD CONSTRAINT "tax_codes_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."tax_codes" ADD CONSTRAINT "tax_codes_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "fin"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."vendor_payment_methods" ADD CONSTRAINT "vendor_payment_methods_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "fin"."vendors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."vendors" ADD CONSTRAINT "vendors_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bill_lines_order_unique" ON "fin"."bill_lines" USING btree ("bill_id","line_no");--> statement-breakpoint
CREATE UNIQUE INDEX "bills_vendor_invoice_unique" ON "fin"."bills" USING btree ("vendor_id",lower(vendor_invoice_no)) WHERE status NOT IN ('CANCELLED', 'REJECTED');--> statement-breakpoint
CREATE INDEX "bills_due_idx" ON "fin"."bills" USING btree ("entity_id","status","due_date");--> statement-breakpoint
CREATE UNIQUE INDEX "tax_codes_code_unique" ON "fin"."tax_codes" USING btree ("entity_id","code","effective_from");--> statement-breakpoint
CREATE INDEX "vendor_payment_methods_bidx_idx" ON "fin"."vendor_payment_methods" USING btree ("number_bidx");--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_payment_methods_one_active" ON "fin"."vendor_payment_methods" USING btree ("vendor_id") WHERE status = 'ACTIVE';--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_payment_methods_one_pending" ON "fin"."vendor_payment_methods" USING btree ("vendor_id") WHERE status = 'PENDING_APPROVAL';--> statement-breakpoint
CREATE INDEX "vendors_entity_name_idx" ON "fin"."vendors" USING btree ("entity_id","legal_name");--> statement-breakpoint
CREATE UNIQUE INDEX "vendors_tin_unique" ON "fin"."vendors" USING btree ("entity_id","tin_bidx") WHERE tin_bidx IS NOT NULL;--> statement-breakpoint
ALTER TABLE "fin"."vendors" ADD CONSTRAINT "vendors_status_check" CHECK (status IN ('PENDING_VERIFICATION', 'ACTIVE', 'BLOCKED'));
--> statement-breakpoint
ALTER TABLE "fin"."vendors" ADD CONSTRAINT "vendors_kind_check" CHECK (kind IN ('COMPANY', 'INDIVIDUAL', 'NGO', 'GOVERNMENT'));
--> statement-breakpoint
ALTER TABLE "fin"."vendors" ADD CONSTRAINT "vendors_wht_category_check" CHECK (wht_category IN ('GOODS', 'SERVICES', 'WORKS', 'RENT', 'EXEMPT'));
--> statement-breakpoint
ALTER TABLE "fin"."vendor_payment_methods" ADD CONSTRAINT "vendor_payment_methods_status_check" CHECK (status IN ('PENDING_APPROVAL', 'ACTIVE', 'REJECTED', 'RETIRED'));
--> statement-breakpoint
ALTER TABLE "fin"."vendor_payment_methods" ADD CONSTRAINT "vendor_payment_methods_kind_check" CHECK (kind IN ('BANK', 'MOMO'));
--> statement-breakpoint
-- Segregation of duties in the database: the requester can't approve their own change.
ALTER TABLE "fin"."vendor_payment_methods" ADD CONSTRAINT "vendor_payment_methods_dual_control_check" CHECK (approved_by IS NULL OR approved_by <> requested_by);
--> statement-breakpoint
ALTER TABLE "fin"."vendor_payment_methods" ADD CONSTRAINT "vendor_payment_methods_active_fields_check" CHECK (status <> 'ACTIVE' OR (approved_by IS NOT NULL AND verification_method IS NOT NULL AND active_from IS NOT NULL));
--> statement-breakpoint
-- Approved payment details are never edited; a change is a new request.
CREATE OR REPLACE FUNCTION fin.vendor_payment_methods_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'APPEND_ONLY: payment details cannot be deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status IN ('ACTIVE', 'RETIRED', 'REJECTED')
     AND (NEW.number_enc, NEW.number_bidx, NEW.account_name, NEW.provider, NEW.provider_code, NEW.kind, NEW.vendor_id)
         IS DISTINCT FROM (OLD.number_enc, OLD.number_bidx, OLD.account_name, OLD.provider, OLD.provider_code, OLD.kind, OLD.vendor_id) THEN
    RAISE EXCEPTION 'PAYMENT_DETAILS_IMMUTABLE: submit new payment details instead of editing approved ones'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER vendor_payment_methods_guard
BEFORE UPDATE OR DELETE ON fin.vendor_payment_methods
FOR EACH ROW EXECUTE FUNCTION fin.vendor_payment_methods_guard();
--> statement-breakpoint
ALTER TABLE "fin"."tax_codes" ADD CONSTRAINT "tax_codes_rate_check" CHECK (rate_percent >= 0 AND rate_percent < 100);
--> statement-breakpoint
ALTER TABLE "fin"."tax_codes" ADD CONSTRAINT "tax_codes_type_check" CHECK (type IN ('WHT', 'VAT'));
--> statement-breakpoint
ALTER TABLE "fin"."bills" ADD CONSTRAINT "bills_status_check" CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_PAID', 'PAID', 'REJECTED', 'CANCELLED'));
--> statement-breakpoint
ALTER TABLE "fin"."bills" ADD CONSTRAINT "bills_amounts_check" CHECK (total > 0 AND wht_amount >= 0 AND wht_amount < total AND amount_paid >= 0 AND amount_paid <= total);
--> statement-breakpoint
ALTER TABLE "fin"."bills" ADD CONSTRAINT "bills_dates_check" CHECK (due_date >= invoice_date);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION fin.bill_lines_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM fin.bills WHERE id = COALESCE(NEW.bill_id, OLD.bill_id);
  IF st NOT IN ('DRAFT') THEN
    RAISE EXCEPTION 'BILL_LOCKED: lines of a % bill cannot be changed', lower(st) USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$;
--> statement-breakpoint
CREATE TRIGGER bill_lines_guard
BEFORE INSERT OR UPDATE OR DELETE ON fin.bill_lines
FOR EACH ROW EXECUTE FUNCTION fin.bill_lines_guard();
