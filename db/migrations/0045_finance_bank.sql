CREATE TABLE "fin"."bank_reconciliations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"statement_date" date NOT NULL,
	"statement_balance" numeric(19, 4) NOT NULL,
	"book_balance" numeric(19, 4) NOT NULL,
	"difference" numeric(19, 4) NOT NULL,
	"matched_count" integer DEFAULT 0 NOT NULL,
	"unexplained" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"not_on_statement" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'PREPARED' NOT NULL,
	"note" text,
	"prepared_by" uuid NOT NULL,
	"prepared_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "fin"."reconciled_lines" (
	"journal_line_id" uuid PRIMARY KEY NOT NULL,
	"reconciliation_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fin"."bank_reconciliations" ADD CONSTRAINT "bank_reconciliations_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."bank_reconciliations" ADD CONSTRAINT "bank_reconciliations_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "fin"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."reconciled_lines" ADD CONSTRAINT "reconciled_lines_journal_line_id_journal_lines_id_fk" FOREIGN KEY ("journal_line_id") REFERENCES "fin"."journal_lines"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."reconciled_lines" ADD CONSTRAINT "reconciled_lines_reconciliation_id_bank_reconciliations_id_fk" FOREIGN KEY ("reconciliation_id") REFERENCES "fin"."bank_reconciliations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bank_reconciliations_account_idx" ON "fin"."bank_reconciliations" USING btree ("entity_id","account_id","statement_date");--> statement-breakpoint
ALTER TABLE "fin"."bank_reconciliations" ADD CONSTRAINT "bank_reconciliations_status_check" CHECK ("status" IN ('PREPARED', 'REVIEWED'));--> statement-breakpoint
ALTER TABLE "fin"."bank_reconciliations" ADD CONSTRAINT "bank_reconciliations_reviewer_check" CHECK ("reviewed_by" IS NULL OR "reviewed_by" <> "prepared_by");--> statement-breakpoint
-- Ledgers set up before this account was in the template get it too.
INSERT INTO "fin"."accounts" ("entity_id", "code", "name", "type", "normal_balance", "parent_id", "description")
SELECT p."entity_id", '1102', 'Cash and cheques awaiting deposit', 'ASSET', 'DEBIT', p."id", 'Collected in person; moves to the bank or MoMo when banked'
FROM "fin"."accounts" p
WHERE p."code" = '1100'
  AND NOT EXISTS (SELECT 1 FROM "fin"."accounts" a WHERE a."entity_id" = p."entity_id" AND a."code" = '1102');
