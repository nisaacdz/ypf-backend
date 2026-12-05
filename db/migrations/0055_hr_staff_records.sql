CREATE TABLE "hr"."bank_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"provider" text NOT NULL,
	"account_name" text NOT NULL,
	"number_enc" text NOT NULL,
	"number_masked" text NOT NULL,
	"number_bidx" text NOT NULL,
	"flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"note" text,
	CONSTRAINT "bank_changes_kind" CHECK ("hr"."bank_changes"."kind" IN ('BANK', 'MOMO')),
	CONSTRAINT "bank_changes_status" CHECK ("hr"."bank_changes"."status" IN ('PENDING', 'APPROVED', 'REJECTED')),
	CONSTRAINT "bank_changes_no_self_decision" CHECK ("hr"."bank_changes"."decided_by" IS NULL OR "hr"."bank_changes"."decided_by" <> "hr"."bank_changes"."requested_by")
);
--> statement-breakpoint
CREATE TABLE "hr"."departments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"head_employee_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."employees" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_no" text NOT NULL,
	"constituent_id" uuid,
	"name" text NOT NULL,
	"title" text NOT NULL,
	"position_id" uuid,
	"department_id" uuid NOT NULL,
	"manager_id" uuid,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"contract_type" text NOT NULL,
	"hire_date" date NOT NULL,
	"contract_end" date,
	"probation_end" date,
	"termination_date" date,
	"email" text NOT NULL,
	"phone" text DEFAULT '' NOT NULL,
	"location" text DEFAULT 'Accra' NOT NULL,
	"pay_group" text DEFAULT 'STAFF' NOT NULL,
	"programme_split" jsonb,
	"emergency_contact" jsonb DEFAULT '{"name":"","relation":"","phone":""}'::jsonb NOT NULL,
	"personal_enc" text,
	"pay_enc" text,
	"bank_enc" text,
	"bank_masked" text,
	"bank_active_from" timestamp with time zone,
	"bank_bidx" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employees_status" CHECK ("hr"."employees"."status" IN ('PRE_HIRE', 'ACTIVE', 'ON_LEAVE', 'NOTICE', 'TERMINATED')),
	CONSTRAINT "employees_contract_type" CHECK ("hr"."employees"."contract_type" IN ('PERMANENT', 'FIXED', 'INTERN', 'NSS', 'CONSULTANT')),
	CONSTRAINT "employees_pay_group" CHECK ("hr"."employees"."pay_group" IN ('STAFF', 'INTERN_NSS')),
	CONSTRAINT "employees_not_own_manager" CHECK ("hr"."employees"."manager_id" IS NULL OR "hr"."employees"."manager_id" <> "hr"."employees"."id")
);
--> statement-breakpoint
CREATE TABLE "hr"."grades" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"min" numeric(14, 2) NOT NULL,
	"mid" numeric(14, 2) NOT NULL,
	"max" numeric(14, 2) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "grades_band_order" CHECK ("hr"."grades"."min" >= 0 AND "hr"."grades"."min" <= "hr"."grades"."mid" AND "hr"."grades"."mid" <= "hr"."grades"."max")
);
--> statement-breakpoint
CREATE TABLE "hr"."job_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"type" text NOT NULL,
	"from_values" jsonb NOT NULL,
	"to_values" jsonb NOT NULL,
	"pay_enc" text,
	"effective_date" date NOT NULL,
	"reason" text NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"comment" text,
	CONSTRAINT "job_changes_type" CHECK ("hr"."job_changes"."type" IN ('PROMOTION', 'PAY_CHANGE', 'TRANSFER', 'CONTRACT_RENEWAL')),
	CONSTRAINT "job_changes_status" CHECK ("hr"."job_changes"."status" IN ('PENDING', 'APPROVED', 'REJECTED')),
	CONSTRAINT "job_changes_no_self_decision" CHECK ("hr"."job_changes"."decided_by" IS NULL OR "hr"."job_changes"."decided_by" <> "hr"."job_changes"."requested_by")
);
--> statement-breakpoint
CREATE TABLE "hr"."settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"value" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settings_single_row" CHECK ("hr"."settings"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "hr"."positions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"department_id" uuid NOT NULL,
	"grade_id" uuid NOT NULL,
	"reports_to_position_id" uuid,
	"status" text DEFAULT 'VACANT' NOT NULL,
	"funding" jsonb DEFAULT '[{"projectId":null,"pct":100}]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "positions_status" CHECK ("hr"."positions"."status" IN ('FILLED', 'VACANT', 'FROZEN')),
	CONSTRAINT "positions_not_own_manager" CHECK ("hr"."positions"."reports_to_position_id" IS NULL OR "hr"."positions"."reports_to_position_id" <> "hr"."positions"."id")
);
--> statement-breakpoint
ALTER TABLE "hr"."bank_changes" ADD CONSTRAINT "bank_changes_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."bank_changes" ADD CONSTRAINT "bank_changes_requested_by_constituents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."bank_changes" ADD CONSTRAINT "bank_changes_decided_by_constituents_id_fk" FOREIGN KEY ("decided_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."departments" ADD CONSTRAINT "departments_head_employee_id_employees_id_fk" FOREIGN KEY ("head_employee_id") REFERENCES "hr"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."employees" ADD CONSTRAINT "employees_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."employees" ADD CONSTRAINT "employees_position_id_positions_id_fk" FOREIGN KEY ("position_id") REFERENCES "hr"."positions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."employees" ADD CONSTRAINT "employees_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "hr"."departments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."employees" ADD CONSTRAINT "employees_manager_id_employees_id_fk" FOREIGN KEY ("manager_id") REFERENCES "hr"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."employees" ADD CONSTRAINT "employees_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."job_changes" ADD CONSTRAINT "job_changes_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."job_changes" ADD CONSTRAINT "job_changes_requested_by_constituents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."job_changes" ADD CONSTRAINT "job_changes_decided_by_constituents_id_fk" FOREIGN KEY ("decided_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."settings" ADD CONSTRAINT "settings_updated_by_constituents_id_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."positions" ADD CONSTRAINT "positions_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "hr"."departments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."positions" ADD CONSTRAINT "positions_grade_id_grades_id_fk" FOREIGN KEY ("grade_id") REFERENCES "hr"."grades"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."positions" ADD CONSTRAINT "positions_reports_to_position_id_positions_id_fk" FOREIGN KEY ("reports_to_position_id") REFERENCES "hr"."positions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_bank_changes_one_pending" ON "hr"."bank_changes" USING btree ("employee_id") WHERE status = 'PENDING';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_departments_name" ON "hr"."departments" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "uq_employees_no" ON "hr"."employees" USING btree ("employee_no");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_employees_login" ON "hr"."employees" USING btree ("constituent_id");--> statement-breakpoint
CREATE INDEX "idx_employees_manager" ON "hr"."employees" USING btree ("manager_id");--> statement-breakpoint
CREATE INDEX "idx_employees_bank_bidx" ON "hr"."employees" USING btree ("bank_bidx");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_grades_code" ON "hr"."grades" USING btree ("code");--> statement-breakpoint
CREATE INDEX "idx_job_changes_employee" ON "hr"."job_changes" USING btree ("employee_id");