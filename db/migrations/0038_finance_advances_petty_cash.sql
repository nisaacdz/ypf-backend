CREATE TABLE "fin"."cash_advances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"number" text,
	"holder_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"currency" text NOT NULL,
	"request_date" date NOT NULL,
	"due_date" date NOT NULL,
	"account_id" uuid NOT NULL,
	"fund_id" uuid,
	"project_id" uuid,
	"event_id" uuid,
	"chapter_id" uuid,
	"committee_id" uuid,
	"department_id" uuid,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"over_budget" boolean DEFAULT false NOT NULL,
	"workflow_instance_id" uuid,
	"disbursed_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"retired_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"refunded_amount" numeric(19, 4) DEFAULT '0' NOT NULL,
	"disbursed_at" timestamp with time zone,
	"disbursed_by" uuid,
	"disbursement_journal_id" uuid,
	"overdue_notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "cash_advances_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "fin"."petty_cash_counts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"petty_cash_fund_id" uuid NOT NULL,
	"counted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"counted_by" uuid NOT NULL,
	"witness_id" uuid,
	"denominations" jsonb,
	"counted_amount" numeric(19, 4) NOT NULL,
	"book_balance" numeric(19, 4) NOT NULL,
	"variance" numeric(19, 4) NOT NULL,
	"status" text NOT NULL,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"review_note" text,
	"journal_entry_id" uuid
);
--> statement-breakpoint
CREATE TABLE "fin"."petty_cash_funds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"name" text NOT NULL,
	"location" text,
	"custodian_id" uuid NOT NULL,
	"float_amount" numeric(19, 4) NOT NULL,
	"max_voucher" numeric(19, 4) NOT NULL,
	"fund_id" uuid,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fin"."petty_cash_vouchers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"petty_cash_fund_id" uuid NOT NULL,
	"number" text,
	"voucher_date" date NOT NULL,
	"payee" text NOT NULL,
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
	"flags" jsonb,
	"journal_entry_id" uuid,
	"recorded_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "petty_cash_vouchers_number_unique" UNIQUE("number")
);
--> statement-breakpoint
ALTER TABLE "fin"."expense_claims" ADD COLUMN "advance_id" uuid;--> statement-breakpoint
ALTER TABLE "fin"."expense_claims" ADD COLUMN "payable_amount" numeric(19, 4);--> statement-breakpoint
ALTER TABLE "fin"."cash_advances" ADD CONSTRAINT "cash_advances_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."cash_advances" ADD CONSTRAINT "cash_advances_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "fin"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."cash_advances" ADD CONSTRAINT "cash_advances_fund_id_funds_id_fk" FOREIGN KEY ("fund_id") REFERENCES "fin"."funds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."cash_advances" ADD CONSTRAINT "cash_advances_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "activities"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."cash_advances" ADD CONSTRAINT "cash_advances_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "activities"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."cash_advances" ADD CONSTRAINT "cash_advances_chapter_id_chapters_id_fk" FOREIGN KEY ("chapter_id") REFERENCES "core"."chapters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."cash_advances" ADD CONSTRAINT "cash_advances_committee_id_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "core"."committees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_counts" ADD CONSTRAINT "petty_cash_counts_petty_cash_fund_id_petty_cash_funds_id_fk" FOREIGN KEY ("petty_cash_fund_id") REFERENCES "fin"."petty_cash_funds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_funds" ADD CONSTRAINT "petty_cash_funds_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_funds" ADD CONSTRAINT "petty_cash_funds_fund_id_funds_id_fk" FOREIGN KEY ("fund_id") REFERENCES "fin"."funds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_vouchers" ADD CONSTRAINT "petty_cash_vouchers_petty_cash_fund_id_petty_cash_funds_id_fk" FOREIGN KEY ("petty_cash_fund_id") REFERENCES "fin"."petty_cash_funds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_vouchers" ADD CONSTRAINT "petty_cash_vouchers_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "fin"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_vouchers" ADD CONSTRAINT "petty_cash_vouchers_fund_id_funds_id_fk" FOREIGN KEY ("fund_id") REFERENCES "fin"."funds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_vouchers" ADD CONSTRAINT "petty_cash_vouchers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "activities"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_vouchers" ADD CONSTRAINT "petty_cash_vouchers_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "activities"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_vouchers" ADD CONSTRAINT "petty_cash_vouchers_chapter_id_chapters_id_fk" FOREIGN KEY ("chapter_id") REFERENCES "core"."chapters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_vouchers" ADD CONSTRAINT "petty_cash_vouchers_committee_id_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "core"."committees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_vouchers" ADD CONSTRAINT "petty_cash_vouchers_receipt_id_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "fin"."receipts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cash_advances_holder_idx" ON "fin"."cash_advances" USING btree ("holder_id","status");--> statement-breakpoint
CREATE INDEX "cash_advances_due_idx" ON "fin"."cash_advances" USING btree ("due_date") WHERE status = 'DISBURSED';--> statement-breakpoint
CREATE UNIQUE INDEX "petty_cash_funds_name_unique" ON "fin"."petty_cash_funds" USING btree ("entity_id","name");--> statement-breakpoint
CREATE INDEX "petty_cash_vouchers_fund_idx" ON "fin"."petty_cash_vouchers" USING btree ("petty_cash_fund_id","voucher_date");--> statement-breakpoint
CREATE UNIQUE INDEX "petty_cash_vouchers_receipt_unique" ON "fin"."petty_cash_vouchers" USING btree ("receipt_id") WHERE receipt_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "fin"."cash_advances" ADD CONSTRAINT "cash_advances_status_check" CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'DISBURSED', 'RETIRED', 'REJECTED', 'CANCELLED'));
--> statement-breakpoint
ALTER TABLE "fin"."cash_advances" ADD CONSTRAINT "cash_advances_amounts_check" CHECK (
  amount > 0 AND disbursed_amount >= 0 AND retired_amount >= 0 AND refunded_amount >= 0
  AND retired_amount + refunded_amount <= disbursed_amount);
--> statement-breakpoint
ALTER TABLE "fin"."cash_advances" ADD CONSTRAINT "cash_advances_dates_check" CHECK (due_date >= request_date);
--> statement-breakpoint
ALTER TABLE "fin"."expense_claims" ADD CONSTRAINT "expense_claims_advance_fk" FOREIGN KEY ("advance_id") REFERENCES "fin"."cash_advances"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "fin"."expense_claims" ADD CONSTRAINT "expense_claims_payable_check" CHECK (payable_amount IS NULL OR (payable_amount >= 0 AND payable_amount <= total));
--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_funds" ADD CONSTRAINT "petty_cash_funds_amounts_check" CHECK (float_amount > 0 AND max_voucher > 0 AND max_voucher <= float_amount);
--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_vouchers" ADD CONSTRAINT "petty_cash_vouchers_amount_check" CHECK (amount > 0);
--> statement-breakpoint
ALTER TABLE "fin"."petty_cash_counts" ADD CONSTRAINT "petty_cash_counts_status_check" CHECK (status IN ('MATCHED', 'PENDING_REVIEW', 'ACCEPTED'));
--> statement-breakpoint
-- Generic guard for append-only tables; the message names the table.
CREATE OR REPLACE FUNCTION core.block_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'APPEND_ONLY: % on %.% is not allowed', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
-- Recorded petty cash vouchers are part of the books: no edits or deletes.
CREATE TRIGGER petty_cash_vouchers_no_update_delete
BEFORE UPDATE OR DELETE ON fin.petty_cash_vouchers
FOR EACH ROW EXECUTE FUNCTION core.block_mutation();
