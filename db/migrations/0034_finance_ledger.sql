CREATE SCHEMA "fin";
--> statement-breakpoint
CREATE TABLE "core"."legal_entities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"country" text NOT NULL,
	"base_currency" text NOT NULL,
	"timezone" text NOT NULL,
	"fiscal_year_start_month" integer DEFAULT 1 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legal_entities_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "fin"."accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"normal_balance" text NOT NULL,
	"parent_id" uuid,
	"postable" boolean DEFAULT true NOT NULL,
	"is_control" boolean DEFAULT false NOT NULL,
	"is_cash" boolean DEFAULT false NOT NULL,
	"restriction" text,
	"functional_class" text,
	"required_dims" text[] DEFAULT '{}'::text[] NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fin"."fiscal_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"fiscal_year_id" uuid NOT NULL,
	"period_no" integer NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"closed_by" uuid,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "fin"."fiscal_years" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fin"."funds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"restriction" text NOT NULL,
	"purpose" text,
	"start_date" date,
	"end_date" date,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fin"."journal_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"number" text,
	"journal_type" text NOT NULL,
	"posting_date" date NOT NULL,
	"period_id" uuid,
	"memo" text NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"source_type" text,
	"source_id" text,
	"reversal_of_id" uuid,
	"reversed_by_id" uuid,
	"reversed_at" timestamp with time zone,
	"workflow_instance_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"posted_by" uuid,
	"posted_at" timestamp with time zone,
	CONSTRAINT "journal_entries_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "fin"."journal_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entry_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"account_id" uuid NOT NULL,
	"debit" numeric(19, 4) DEFAULT '0' NOT NULL,
	"credit" numeric(19, 4) DEFAULT '0' NOT NULL,
	"description" text,
	"fund_id" uuid,
	"project_id" uuid,
	"event_id" uuid,
	"chapter_id" uuid,
	"committee_id" uuid,
	"department_id" uuid,
	"grant_id" uuid,
	"dims" jsonb
);
--> statement-breakpoint
CREATE TABLE "fin"."ledger_settings" (
	"entity_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fin"."posting_exceptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"source_type" text NOT NULL,
	"source_id" text NOT NULL,
	"reason" text NOT NULL,
	"details" jsonb,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "fin"."accounts" ADD CONSTRAINT "accounts_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."fiscal_periods" ADD CONSTRAINT "fiscal_periods_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."fiscal_periods" ADD CONSTRAINT "fiscal_periods_fiscal_year_id_fiscal_years_id_fk" FOREIGN KEY ("fiscal_year_id") REFERENCES "fin"."fiscal_years"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."fiscal_periods" ADD CONSTRAINT "fiscal_periods_closed_by_constituents_id_fk" FOREIGN KEY ("closed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."fiscal_years" ADD CONSTRAINT "fiscal_years_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."funds" ADD CONSTRAINT "funds_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."journal_entries" ADD CONSTRAINT "journal_entries_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."journal_entries" ADD CONSTRAINT "journal_entries_period_id_fiscal_periods_id_fk" FOREIGN KEY ("period_id") REFERENCES "fin"."fiscal_periods"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."journal_lines" ADD CONSTRAINT "journal_lines_entry_id_journal_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "fin"."journal_entries"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."journal_lines" ADD CONSTRAINT "journal_lines_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "fin"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."journal_lines" ADD CONSTRAINT "journal_lines_fund_id_funds_id_fk" FOREIGN KEY ("fund_id") REFERENCES "fin"."funds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."journal_lines" ADD CONSTRAINT "journal_lines_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "activities"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."journal_lines" ADD CONSTRAINT "journal_lines_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "activities"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."journal_lines" ADD CONSTRAINT "journal_lines_chapter_id_chapters_id_fk" FOREIGN KEY ("chapter_id") REFERENCES "core"."chapters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."journal_lines" ADD CONSTRAINT "journal_lines_committee_id_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "core"."committees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."ledger_settings" ADD CONSTRAINT "ledger_settings_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_entity_code_unique" ON "fin"."accounts" USING btree ("entity_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "fiscal_periods_year_no_unique" ON "fin"."fiscal_periods" USING btree ("fiscal_year_id","period_no");--> statement-breakpoint
CREATE INDEX "fiscal_periods_lookup_idx" ON "fin"."fiscal_periods" USING btree ("entity_id","start_date","end_date");--> statement-breakpoint
CREATE UNIQUE INDEX "fiscal_years_entity_year_unique" ON "fin"."fiscal_years" USING btree ("entity_id","year");--> statement-breakpoint
CREATE UNIQUE INDEX "funds_entity_code_unique" ON "fin"."funds" USING btree ("entity_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_source_unique" ON "fin"."journal_entries" USING btree ("source_type","source_id","journal_type") WHERE source_type IS NOT NULL AND status <> 'CANCELLED';--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_one_reversal" ON "fin"."journal_entries" USING btree ("reversal_of_id") WHERE reversal_of_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "journal_entries_entity_date_idx" ON "fin"."journal_entries" USING btree ("entity_id","posting_date");--> statement-breakpoint
CREATE INDEX "journal_entries_status_idx" ON "fin"."journal_entries" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "journal_lines_entry_line_unique" ON "fin"."journal_lines" USING btree ("entry_id","line_no");--> statement-breakpoint
CREATE INDEX "journal_lines_account_idx" ON "fin"."journal_lines" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "journal_lines_fund_idx" ON "fin"."journal_lines" USING btree ("fund_id");--> statement-breakpoint
CREATE INDEX "journal_lines_project_idx" ON "fin"."journal_lines" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_settings_key_unique" ON "fin"."ledger_settings" USING btree ("entity_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "posting_exceptions_source_unique" ON "fin"."posting_exceptions" USING btree ("source_type","source_id");