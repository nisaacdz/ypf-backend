CREATE TABLE "hr"."leave_carry_over" (
	"employee_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"type" text NOT NULL,
	"days" integer NOT NULL,
	"expired" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_carry_over_employee_id_year_type_pk" PRIMARY KEY("employee_id","year","type")
);
--> statement-breakpoint
CREATE TABLE "hr"."leave_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"type" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"days" integer NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"relief_id" uuid,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"approver_id" uuid,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"comment" text,
	"has_document" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_leave_status" CHECK ("hr"."leave_requests"."status" IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
	CONSTRAINT "hr_leave_dates" CHECK ("hr"."leave_requests"."end_date" >= "hr"."leave_requests"."start_date"),
	CONSTRAINT "hr_leave_days" CHECK ("hr"."leave_requests"."days" > 0)
);
--> statement-breakpoint
CREATE TABLE "hr"."timesheets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"week_start" date NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"total" numeric(6, 1) DEFAULT '0' NOT NULL,
	"notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"apps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"adjustments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"comment" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_timesheets_status" CHECK ("hr"."timesheets"."status" IN ('DRAFT', 'SUBMITTED', 'APPROVED', 'RETURNED'))
);
--> statement-breakpoint
ALTER TABLE "hr"."clock_entries" ADD COLUMN "review" jsonb;--> statement-breakpoint
ALTER TABLE "hr"."leave_carry_over" ADD CONSTRAINT "leave_carry_over_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."leave_requests" ADD CONSTRAINT "leave_requests_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."leave_requests" ADD CONSTRAINT "leave_requests_relief_id_employees_id_fk" FOREIGN KEY ("relief_id") REFERENCES "hr"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."leave_requests" ADD CONSTRAINT "leave_requests_approver_id_employees_id_fk" FOREIGN KEY ("approver_id") REFERENCES "hr"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."timesheets" ADD CONSTRAINT "timesheets_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hr_leave_employee_idx" ON "hr"."leave_requests" USING btree ("employee_id","start_date");--> statement-breakpoint
CREATE INDEX "hr_leave_approver_idx" ON "hr"."leave_requests" USING btree ("approver_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_timesheets_week_unique" ON "hr"."timesheets" USING btree ("employee_id","week_start");