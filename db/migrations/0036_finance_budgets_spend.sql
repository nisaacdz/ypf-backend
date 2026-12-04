CREATE TABLE "fin"."budget_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"budget_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"fund_id" uuid,
	"project_id" uuid,
	"event_id" uuid,
	"chapter_id" uuid,
	"committee_id" uuid,
	"department_id" uuid,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "fin"."budgets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"fiscal_year_id" uuid NOT NULL,
	"name" text NOT NULL,
	"version" integer NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"control_level" text DEFAULT 'HARD' NOT NULL,
	"notes" text,
	"workflow_instance_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_at" timestamp with time zone,
	"superseded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "fin"."commitments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"fiscal_year_id" uuid NOT NULL,
	"source_type" text NOT NULL,
	"source_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"fund_id" uuid,
	"project_id" uuid,
	"event_id" uuid,
	"chapter_id" uuid,
	"committee_id" uuid,
	"department_id" uuid,
	"amount" numeric(19, 4) NOT NULL,
	"consumed" numeric(19, 4) DEFAULT '0' NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "fin"."spend_request_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"description" text NOT NULL,
	"quantity" numeric(12, 2) DEFAULT '1' NOT NULL,
	"unit_cost" numeric(19, 4) NOT NULL,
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
CREATE TABLE "fin"."spend_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"number" text,
	"title" text NOT NULL,
	"purpose" text NOT NULL,
	"needed_by" date,
	"request_date" date NOT NULL,
	"currency" text NOT NULL,
	"total" numeric(19, 4) NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"over_budget" boolean DEFAULT false NOT NULL,
	"workflow_instance_id" uuid,
	"requested_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	CONSTRAINT "spend_requests_number_unique" UNIQUE("number")
);
--> statement-breakpoint
ALTER TABLE "fin"."budget_lines" ADD CONSTRAINT "budget_lines_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "fin"."budgets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."budget_lines" ADD CONSTRAINT "budget_lines_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "fin"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."budget_lines" ADD CONSTRAINT "budget_lines_fund_id_funds_id_fk" FOREIGN KEY ("fund_id") REFERENCES "fin"."funds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."budget_lines" ADD CONSTRAINT "budget_lines_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "activities"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."budget_lines" ADD CONSTRAINT "budget_lines_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "activities"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."budget_lines" ADD CONSTRAINT "budget_lines_chapter_id_chapters_id_fk" FOREIGN KEY ("chapter_id") REFERENCES "core"."chapters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."budget_lines" ADD CONSTRAINT "budget_lines_committee_id_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "core"."committees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."budgets" ADD CONSTRAINT "budgets_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."budgets" ADD CONSTRAINT "budgets_fiscal_year_id_fiscal_years_id_fk" FOREIGN KEY ("fiscal_year_id") REFERENCES "fin"."fiscal_years"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."commitments" ADD CONSTRAINT "commitments_fiscal_year_id_fiscal_years_id_fk" FOREIGN KEY ("fiscal_year_id") REFERENCES "fin"."fiscal_years"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."commitments" ADD CONSTRAINT "commitments_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "fin"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."spend_request_lines" ADD CONSTRAINT "spend_request_lines_request_id_spend_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "fin"."spend_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."spend_request_lines" ADD CONSTRAINT "spend_request_lines_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "fin"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."spend_request_lines" ADD CONSTRAINT "spend_request_lines_fund_id_funds_id_fk" FOREIGN KEY ("fund_id") REFERENCES "fin"."funds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."spend_request_lines" ADD CONSTRAINT "spend_request_lines_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "activities"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."spend_request_lines" ADD CONSTRAINT "spend_request_lines_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "activities"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."spend_request_lines" ADD CONSTRAINT "spend_request_lines_chapter_id_chapters_id_fk" FOREIGN KEY ("chapter_id") REFERENCES "core"."chapters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."spend_request_lines" ADD CONSTRAINT "spend_request_lines_committee_id_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "core"."committees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."spend_requests" ADD CONSTRAINT "spend_requests_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "budget_lines_key_unique" ON "fin"."budget_lines" USING btree ("budget_id","account_id",coalesce(fund_id, '00000000-0000-0000-0000-000000000000'::uuid),coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid),coalesce(event_id, '00000000-0000-0000-0000-000000000000'::uuid),coalesce(chapter_id, '00000000-0000-0000-0000-000000000000'::uuid),coalesce(committee_id, '00000000-0000-0000-0000-000000000000'::uuid),coalesce(department_id, '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE UNIQUE INDEX "budgets_version_unique" ON "fin"."budgets" USING btree ("entity_id","fiscal_year_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "budgets_one_approved" ON "fin"."budgets" USING btree ("entity_id","fiscal_year_id") WHERE status = 'APPROVED';--> statement-breakpoint
CREATE UNIQUE INDEX "commitments_source_unique" ON "fin"."commitments" USING btree ("source_type","source_id");--> statement-breakpoint
CREATE INDEX "commitments_open_idx" ON "fin"."commitments" USING btree ("entity_id","fiscal_year_id","account_id") WHERE status = 'OPEN';--> statement-breakpoint
CREATE UNIQUE INDEX "spend_request_lines_order_unique" ON "fin"."spend_request_lines" USING btree ("request_id","line_no");--> statement-breakpoint
CREATE INDEX "spend_requests_requester_idx" ON "fin"."spend_requests" USING btree ("requested_by","created_at");--> statement-breakpoint
CREATE INDEX "spend_requests_status_idx" ON "fin"."spend_requests" USING btree ("entity_id","status");--> statement-breakpoint
ALTER TABLE "fin"."budgets" ADD CONSTRAINT "budgets_status_check" CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SUPERSEDED', 'CANCELLED'));
--> statement-breakpoint
ALTER TABLE "fin"."budgets" ADD CONSTRAINT "budgets_control_level_check" CHECK (control_level IN ('HARD', 'SOFT'));
--> statement-breakpoint
ALTER TABLE "fin"."budget_lines" ADD CONSTRAINT "budget_lines_amount_check" CHECK (amount >= 0);
--> statement-breakpoint
ALTER TABLE "fin"."spend_requests" ADD CONSTRAINT "spend_requests_status_check" CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED', 'CLOSED'));
--> statement-breakpoint
ALTER TABLE "fin"."spend_requests" ADD CONSTRAINT "spend_requests_total_check" CHECK (total > 0);
--> statement-breakpoint
ALTER TABLE "fin"."spend_request_lines" ADD CONSTRAINT "spend_request_lines_amounts_check" CHECK (quantity > 0 AND unit_cost >= 0 AND amount > 0);
--> statement-breakpoint
ALTER TABLE "fin"."commitments" ADD CONSTRAINT "commitments_status_check" CHECK (status IN ('OPEN', 'CLOSED'));
--> statement-breakpoint
ALTER TABLE "fin"."commitments" ADD CONSTRAINT "commitments_consumed_check" CHECK (consumed >= 0 AND consumed <= amount);
--> statement-breakpoint
-- An approved budget is the control baseline: its lines can't change.
-- Revise by drafting a new version.
CREATE OR REPLACE FUNCTION fin.budget_lines_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM fin.budgets WHERE id = COALESCE(NEW.budget_id, OLD.budget_id);
  IF st IN ('APPROVED', 'SUPERSEDED', 'PENDING_APPROVAL') THEN
    RAISE EXCEPTION 'BUDGET_LOCKED: lines of a % budget cannot be changed; draft a new version', lower(st)
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$;
--> statement-breakpoint
CREATE TRIGGER budget_lines_guard
BEFORE INSERT OR UPDATE OR DELETE ON fin.budget_lines
FOR EACH ROW EXECUTE FUNCTION fin.budget_lines_guard();
