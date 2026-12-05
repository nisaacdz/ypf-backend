CREATE TABLE "hr"."interviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"minutes" integer NOT NULL,
	"mode" text NOT NULL,
	"location" text NOT NULL,
	"panel" jsonb NOT NULL,
	"status" text DEFAULT 'SCHEDULED' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_interviews_stage" CHECK ("hr"."interviews"."stage" IN ('SCREEN', 'INTERVIEW')),
	CONSTRAINT "hr_interviews_status" CHECK ("hr"."interviews"."status" IN ('SCHEDULED', 'DONE', 'CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE "hr"."job_alerts" (
	"email" text PRIMARY KEY NOT NULL,
	"interests" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."applications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"candidate" jsonb NOT NULL,
	"email" text NOT NULL,
	"alias" text NOT NULL,
	"stage" text DEFAULT 'APPLIED' NOT NULL,
	"source" text DEFAULT 'Careers page' NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cv" text DEFAULT '' NOT NULL,
	"answers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ai" jsonb,
	"rejection_reason" text,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"assessment" jsonb,
	"references" jsonb,
	"checks" jsonb,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "hr_applications_stage" CHECK ("hr"."applications"."stage" IN ('APPLIED', 'SCREEN', 'INTERVIEW', 'REFERENCE', 'OFFER', 'HIRED', 'REJECTED'))
);
--> statement-breakpoint
CREATE TABLE "hr"."jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"requisition_id" uuid NOT NULL,
	"title" text NOT NULL,
	"location" text NOT NULL,
	"contract_type" text NOT NULL,
	"summary" text NOT NULL,
	"description" text NOT NULL,
	"criteria" jsonb NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"open_at" date NOT NULL,
	"close_at" date NOT NULL,
	"internal" boolean DEFAULT false NOT NULL,
	"questions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"kit" jsonb,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_jobs_status" CHECK ("hr"."jobs"."status" IN ('DRAFT', 'OPEN', 'CLOSED'))
);
--> statement-breakpoint
CREATE TABLE "hr"."offboardings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"type" text NOT NULL,
	"notice_date" date NOT NULL,
	"last_day" date NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"tasks" jsonb NOT NULL,
	"finance_clearance" jsonb,
	"access_revoked" boolean DEFAULT false NOT NULL,
	"final_pay_enc" text,
	"status" text DEFAULT 'IN_PROGRESS' NOT NULL,
	"created_by" uuid,
	"pulse_notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_offboardings_type" CHECK ("hr"."offboardings"."type" IN ('RESIGNATION', 'END_OF_CONTRACT', 'TERMINATION')),
	CONSTRAINT "hr_offboardings_status" CHECK ("hr"."offboardings"."status" IN ('IN_PROGRESS', 'DONE')),
	CONSTRAINT "hr_offboardings_dates" CHECK ("hr"."offboardings"."last_day" >= "hr"."offboardings"."notice_date")
);
--> statement-breakpoint
CREATE TABLE "hr"."offers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"content_enc" text NOT NULL,
	"start_date" date NOT NULL,
	"contract_type" text NOT NULL,
	"probation_months" integer NOT NULL,
	"in_band" boolean NOT NULL,
	"status" text DEFAULT 'PENDING_APPROVAL' NOT NULL,
	"steps" jsonb NOT NULL,
	"token_enc" text,
	"token_bidx" text,
	"signed_at" timestamp with time zone,
	"signature_name" text,
	"created_by" uuid NOT NULL,
	"employee_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_offers_status" CHECK ("hr"."offers"."status" IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT', 'SIGNED', 'DECLINED', 'WITHDRAWN'))
);
--> statement-breakpoint
CREATE TABLE "hr"."onboardings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"start_date" date NOT NULL,
	"probation_end" date,
	"status" text DEFAULT 'IN_PROGRESS' NOT NULL,
	"tasks" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_onboardings_status" CHECK ("hr"."onboardings"."status" IN ('IN_PROGRESS', 'DONE'))
);
--> statement-breakpoint
CREATE TABLE "hr"."policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"version" text NOT NULL,
	"summary" text NOT NULL,
	"body" text NOT NULL,
	"mandatory" boolean DEFAULT true NOT NULL,
	"published_at" date NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."policy_acks" (
	"policy_id" uuid NOT NULL,
	"version" text NOT NULL,
	"employee_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_acks_policy_id_version_employee_id_pk" PRIMARY KEY("policy_id","version","employee_id")
);
--> statement-breakpoint
CREATE TABLE "hr"."requisitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"title" text NOT NULL,
	"department_id" uuid NOT NULL,
	"grade_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"justification" text NOT NULL,
	"start_date" date NOT NULL,
	"contract_type" text NOT NULL,
	"monthly_cost" numeric(14, 2) NOT NULL,
	"funding" text DEFAULT 'General fund' NOT NULL,
	"budget_check" jsonb NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"steps" jsonb NOT NULL,
	"requested_by" uuid NOT NULL,
	"job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_requisitions_status" CHECK ("hr"."requisitions"."status" IN ('PENDING', 'APPROVED', 'REJECTED', 'OPEN', 'FILLED')),
	CONSTRAINT "hr_requisitions_reason" CHECK ("hr"."requisitions"."reason" IN ('NEW', 'REPLACEMENT'))
);
--> statement-breakpoint
CREATE TABLE "hr"."scorecards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"interview_id" uuid NOT NULL,
	"interviewer" uuid NOT NULL,
	"ratings" jsonb NOT NULL,
	"recommendation" text NOT NULL,
	"notes" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_scorecards_recommendation" CHECK ("hr"."scorecards"."recommendation" IN ('STRONG_YES', 'YES', 'NO', 'STRONG_NO'))
);
--> statement-breakpoint
ALTER TABLE "hr"."interviews" ADD CONSTRAINT "interviews_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "hr"."applications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."interviews" ADD CONSTRAINT "interviews_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."applications" ADD CONSTRAINT "applications_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "hr"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."jobs" ADD CONSTRAINT "jobs_requisition_id_requisitions_id_fk" FOREIGN KEY ("requisition_id") REFERENCES "hr"."requisitions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."jobs" ADD CONSTRAINT "jobs_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."offboardings" ADD CONSTRAINT "offboardings_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."offboardings" ADD CONSTRAINT "offboardings_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."offers" ADD CONSTRAINT "offers_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "hr"."applications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."offers" ADD CONSTRAINT "offers_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."offers" ADD CONSTRAINT "offers_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."onboardings" ADD CONSTRAINT "onboardings_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."policies" ADD CONSTRAINT "policies_updated_by_constituents_id_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."policy_acks" ADD CONSTRAINT "policy_acks_policy_id_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "hr"."policies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."policy_acks" ADD CONSTRAINT "policy_acks_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."requisitions" ADD CONSTRAINT "requisitions_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "hr"."departments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."requisitions" ADD CONSTRAINT "requisitions_grade_id_grades_id_fk" FOREIGN KEY ("grade_id") REFERENCES "hr"."grades"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."requisitions" ADD CONSTRAINT "requisitions_requested_by_constituents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."scorecards" ADD CONSTRAINT "scorecards_interview_id_interviews_id_fk" FOREIGN KEY ("interview_id") REFERENCES "hr"."interviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."scorecards" ADD CONSTRAINT "scorecards_interviewer_constituents_id_fk" FOREIGN KEY ("interviewer") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hr_interviews_application" ON "hr"."interviews" USING btree ("application_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_applications_once" ON "hr"."applications" USING btree ("job_id","email");--> statement-breakpoint
CREATE INDEX "hr_applications_email" ON "hr"."applications" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_jobs_requisition" ON "hr"."jobs" USING btree ("requisition_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_offboardings_one_open" ON "hr"."offboardings" USING btree ("employee_id") WHERE status = 'IN_PROGRESS';--> statement-breakpoint
CREATE INDEX "hr_offers_application" ON "hr"."offers" USING btree ("application_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_offers_token" ON "hr"."offers" USING btree ("token_bidx");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_offers_one_live" ON "hr"."offers" USING btree ("application_id") WHERE status NOT IN ('DECLINED', 'WITHDRAWN');--> statement-breakpoint
CREATE UNIQUE INDEX "hr_onboardings_employee" ON "hr"."onboardings" USING btree ("employee_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_requisitions_number" ON "hr"."requisitions" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_scorecards_once" ON "hr"."scorecards" USING btree ("interview_id","interviewer");--> statement-breakpoint
INSERT INTO "hr"."policies" ("title", "version", "summary", "body", "mandatory", "published_at") VALUES
('Code of conduct', '2.1', 'How we behave with each other, young people, partners and donors.', 'Act with integrity, respect and fairness. Declare conflicts of interest. No gifts above GHS 200 without declaring them. Report concerns through the HR Manager or the board.', true, '2026-01-15'),
('Safeguarding policy', '1.3', 'Keeping children and young people safe in all our programmes.', 'Every staff member, intern and volunteer working with young people under 18 follows the two-adult rule, never shares personal contacts, and reports any concern within 24 hours.', true, '2026-03-01'),
('Data protection', '1.0', 'Handling personal data under Ghana''s Data Protection Act 2012 (Act 843).', 'Collect only what we need, keep it secure, share it only on a need-to-know basis, and report any breach to the HR Manager immediately.', true, '2026-02-10'),
('Finance policy', '1.2', 'Spending, claims, advances and approvals.', 'Ask before you spend; claim within 90 days with receipts; settle advances within 14 days. Approval limits are in YPF Finance.', true, '2026-05-20'),
('Leave policy', '1.0', 'Annual, sick, maternity, paternity and other leave.', 'Annual leave is 20 working days. Request at least two weeks ahead. Up to 5 days carry over to 31 March.', false, '2026-01-15');
