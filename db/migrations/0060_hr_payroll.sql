CREATE TABLE "hr"."pay_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"description" text NOT NULL,
	"amount_enc" text NOT NULL,
	"hours" numeric(6, 2),
	"period" text NOT NULL,
	"until" text,
	"taxable" boolean NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"source" text DEFAULT 'MANUAL' NOT NULL,
	"source_id" uuid,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"note" text,
	CONSTRAINT "hr_pay_items_kind" CHECK ("hr"."pay_items"."kind" IN ('BONUS', 'OVERTIME', 'ARREARS', 'ONE_OFF_ALLOWANCE', 'DEDUCTION', 'LOAN_REPAYMENT', 'ADVANCE_RECOVERY', 'FINAL_PAY')),
	CONSTRAINT "hr_pay_items_status" CHECK ("hr"."pay_items"."status" IN ('PENDING', 'APPROVED', 'REJECTED')),
	CONSTRAINT "hr_pay_items_source" CHECK ("hr"."pay_items"."source" IN ('MANUAL', 'LOAN', 'OFFBOARDING')),
	CONSTRAINT "hr_pay_items_until" CHECK ("hr"."pay_items"."until" IS NULL OR "hr"."pay_items"."until" >= "hr"."pay_items"."period")
);
--> statement-breakpoint
CREATE TABLE "hr"."pay_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"period" text NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"headcount" integer DEFAULT 0 NOT NULL,
	"gross" numeric(14, 2) DEFAULT '0' NOT NULL,
	"deductions" numeric(14, 2) DEFAULT '0' NOT NULL,
	"net" numeric(14, 2) DEFAULT '0' NOT NULL,
	"paye" numeric(14, 2) DEFAULT '0' NOT NULL,
	"ssnit_employee" numeric(14, 2) DEFAULT '0' NOT NULL,
	"ssnit_employer" numeric(14, 2) DEFAULT '0' NOT NULL,
	"employer_cost" numeric(14, 2) DEFAULT '0' NOT NULL,
	"previous" jsonb,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pack_version" text NOT NULL,
	"prepared_by" uuid,
	"calculated_at" timestamp with time zone,
	"hr_approved_by" uuid,
	"hr_approved_at" timestamp with time zone,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"finance_ref" text,
	"paid_by" uuid,
	"paid_at" timestamp with time zone,
	"payment_ref" text,
	"journal_id" uuid,
	"journal_ref" text,
	"posted_by" uuid,
	"posted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_pay_runs_status" CHECK ("hr"."pay_runs"."status" IN ('DRAFT', 'CALCULATED', 'HR_APPROVED', 'APPROVED', 'PAID')),
	CONSTRAINT "hr_pay_runs_period_format" CHECK ("hr"."pay_runs"."period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);
--> statement-breakpoint
CREATE TABLE "hr"."payslips" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"period" text NOT NULL,
	"employee_name" text NOT NULL,
	"employee_no" text NOT NULL,
	"title" text NOT NULL,
	"department" text NOT NULL,
	"content_enc" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."staff_loans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"employee_id" uuid NOT NULL,
	"type" text NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"months" integer NOT NULL,
	"monthly" numeric(14, 2) NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"steps" jsonb NOT NULL,
	"schedule" jsonb NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_out_at" timestamp with time zone,
	"paid_out_by" uuid,
	"finance_ref" text,
	CONSTRAINT "hr_staff_loans_type" CHECK ("hr"."staff_loans"."type" IN ('SALARY_ADVANCE', 'STAFF_LOAN')),
	CONSTRAINT "hr_staff_loans_status" CHECK ("hr"."staff_loans"."status" IN ('PENDING', 'APPROVED', 'PAID_OUT', 'REPAYING', 'CLEARED', 'REJECTED')),
	CONSTRAINT "hr_staff_loans_months" CHECK ("hr"."staff_loans"."months" BETWEEN 1 AND 12),
	CONSTRAINT "hr_staff_loans_amount" CHECK ("hr"."staff_loans"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "hr"."pay_items" ADD CONSTRAINT "pay_items_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."pay_runs" ADD CONSTRAINT "pay_runs_prepared_by_constituents_id_fk" FOREIGN KEY ("prepared_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."pay_runs" ADD CONSTRAINT "pay_runs_hr_approved_by_constituents_id_fk" FOREIGN KEY ("hr_approved_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."pay_runs" ADD CONSTRAINT "pay_runs_approved_by_constituents_id_fk" FOREIGN KEY ("approved_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."pay_runs" ADD CONSTRAINT "pay_runs_paid_by_constituents_id_fk" FOREIGN KEY ("paid_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."pay_runs" ADD CONSTRAINT "pay_runs_posted_by_constituents_id_fk" FOREIGN KEY ("posted_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."payslips" ADD CONSTRAINT "payslips_run_id_pay_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "hr"."pay_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."payslips" ADD CONSTRAINT "payslips_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."staff_loans" ADD CONSTRAINT "staff_loans_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."staff_loans" ADD CONSTRAINT "staff_loans_paid_out_by_constituents_id_fk" FOREIGN KEY ("paid_out_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hr_pay_items_period" ON "hr"."pay_items" USING btree ("period","status");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_pay_items_one_per_source" ON "hr"."pay_items" USING btree ("source","source_id","kind") WHERE source_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "hr_pay_runs_period" ON "hr"."pay_runs" USING btree ("period");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_payslips_run_employee" ON "hr"."payslips" USING btree ("run_id","employee_id");--> statement-breakpoint
CREATE INDEX "hr_payslips_employee" ON "hr"."payslips" USING btree ("employee_id","period");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_staff_loans_number" ON "hr"."staff_loans" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_staff_loans_one_open" ON "hr"."staff_loans" USING btree ("employee_id") WHERE status IN ('PENDING', 'APPROVED', 'PAID_OUT', 'REPAYING');