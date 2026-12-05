CREATE TABLE "hr"."automation_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_result" text,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."automation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule_id" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"result" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	"by" uuid
);
--> statement-breakpoint
CREATE TABLE "hr"."benefit_enrolments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"benefit_id" uuid NOT NULL,
	"since" date NOT NULL,
	"dependants_enc" text
);
--> statement-breakpoint
CREATE TABLE "hr"."benefits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"description" text NOT NULL,
	"employer_cost" text NOT NULL,
	"employee_cost" text NOT NULL,
	"dependants" boolean DEFAULT false NOT NULL,
	"eligible" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."courses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"hours" numeric(6, 1) NOT NULL,
	"mandatory" boolean DEFAULT false NOT NULL,
	"valid_months" integer,
	"description" text DEFAULT '' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_courses_kind" CHECK ("hr"."courses"."kind" IN ('ONLINE', 'IN_PERSON'))
);
--> statement-breakpoint
CREATE TABLE "hr"."er_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"kind" text NOT NULL,
	"subject_employee_id" uuid,
	"reported_by" uuid,
	"anonymous" boolean DEFAULT false NOT NULL,
	"follow_up_bidx" text,
	"content_enc" text NOT NULL,
	"severity" text NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"respond_by" date NOT NULL,
	"owner" uuid,
	"team" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"access" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "hr_er_cases_kind" CHECK ("hr"."er_cases"."kind" IN ('DISCIPLINARY', 'GRIEVANCE', 'SAFEGUARDING')),
	CONSTRAINT "hr_er_cases_severity" CHECK ("hr"."er_cases"."severity" IN ('LOW', 'MEDIUM', 'HIGH')),
	CONSTRAINT "hr_er_cases_status" CHECK ("hr"."er_cases"."status" IN ('OPEN', 'INVESTIGATING', 'HEARING', 'OUTCOME', 'APPEAL', 'CLOSED'))
);
--> statement-breakpoint
CREATE TABLE "hr"."goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"title" text NOT NULL,
	"measure" text NOT NULL,
	"due" date NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'ON_TRACK' NOT NULL,
	"supports" text,
	"updates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_goals_status" CHECK ("hr"."goals"."status" IN ('ON_TRACK', 'AT_RISK', 'DONE')),
	CONSTRAINT "hr_goals_progress" CHECK ("hr"."goals"."progress" BETWEEN 0 AND 100)
);
--> statement-breakpoint
CREATE TABLE "hr"."kudos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"from_id" uuid NOT NULL,
	"to_id" uuid NOT NULL,
	"value" text NOT NULL,
	"message" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."pips" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"manager_id" uuid,
	"reason_enc" text NOT NULL,
	"start" date NOT NULL,
	"end" date NOT NULL,
	"milestones" jsonb NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"outcome_enc" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_pips_status" CHECK ("hr"."pips"."status" IN ('ACTIVE', 'PASSED', 'NOT_MET')),
	CONSTRAINT "hr_pips_dates" CHECK ("hr"."pips"."end" > "hr"."pips"."start")
);
--> statement-breakpoint
CREATE TABLE "hr"."review_cycles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"opens" date NOT NULL,
	"self_due" date NOT NULL,
	"manager_due" date NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_review_cycles_kind" CHECK ("hr"."review_cycles"."kind" IN ('ANNUAL', 'MID_YEAR', 'PROBATION')),
	CONSTRAINT "hr_review_cycles_status" CHECK ("hr"."review_cycles"."status" IN ('OPEN', 'CALIBRATION', 'CLOSED'))
);
--> statement-breakpoint
CREATE TABLE "hr"."reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"manager_id" uuid,
	"content_enc" text,
	"self_rating" integer,
	"manager_rating" integer,
	"calibrated" integer,
	"status" text DEFAULT 'SELF' NOT NULL,
	"acknowledged_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_reviews_status" CHECK ("hr"."reviews"."status" IN ('SELF', 'MANAGER', 'CALIBRATION', 'DONE'))
);
--> statement-breakpoint
CREATE TABLE "hr"."survey_respondents" (
	"survey_id" uuid NOT NULL,
	"constituent_id" uuid NOT NULL,
	CONSTRAINT "survey_respondents_survey_id_constituent_id_pk" PRIMARY KEY("survey_id","constituent_id")
);
--> statement-breakpoint
CREATE TABLE "hr"."survey_responses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"survey_id" uuid NOT NULL,
	"answers" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."surveys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"intro" text DEFAULT '' NOT NULL,
	"questions" jsonb NOT NULL,
	"opens" date NOT NULL,
	"closes" date NOT NULL,
	"audience" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."training_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	"status" text DEFAULT 'ASSIGNED' NOT NULL,
	"due" date,
	"completed_at" date,
	"expires_at" date,
	"certificate" text,
	"assigned_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_training_status" CHECK ("hr"."training_records"."status" IN ('ASSIGNED', 'IN_PROGRESS', 'COMPLETED'))
);
--> statement-breakpoint
CREATE TABLE "hr"."training_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"title" text NOT NULL,
	"provider" text NOT NULL,
	"cost" numeric(14, 2) NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"budget_check" text NOT NULL,
	"decided_by" uuid,
	"note" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_training_requests_status" CHECK ("hr"."training_requests"."status" IN ('PENDING', 'APPROVED', 'REJECTED'))
);
--> statement-breakpoint
CREATE TABLE "hr"."welfare_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"decided_by" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"finance_ref" text,
	"paid_by" uuid,
	"paid_at" timestamp with time zone,
	CONSTRAINT "hr_welfare_kind" CHECK ("hr"."welfare_requests"."kind" IN ('BEREAVEMENT', 'WEDDING', 'CHILDBIRTH', 'HOSPITAL')),
	CONSTRAINT "hr_welfare_status" CHECK ("hr"."welfare_requests"."status" IN ('PENDING', 'APPROVED', 'PAID', 'REJECTED'))
);
--> statement-breakpoint
ALTER TABLE "hr"."automation_rules" ADD CONSTRAINT "automation_rules_updated_by_constituents_id_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."benefit_enrolments" ADD CONSTRAINT "benefit_enrolments_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."benefit_enrolments" ADD CONSTRAINT "benefit_enrolments_benefit_id_benefits_id_fk" FOREIGN KEY ("benefit_id") REFERENCES "hr"."benefits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."courses" ADD CONSTRAINT "courses_updated_by_constituents_id_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."er_cases" ADD CONSTRAINT "er_cases_subject_employee_id_employees_id_fk" FOREIGN KEY ("subject_employee_id") REFERENCES "hr"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."goals" ADD CONSTRAINT "goals_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."goals" ADD CONSTRAINT "goals_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."kudos" ADD CONSTRAINT "kudos_from_id_constituents_id_fk" FOREIGN KEY ("from_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."kudos" ADD CONSTRAINT "kudos_to_id_employees_id_fk" FOREIGN KEY ("to_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."pips" ADD CONSTRAINT "pips_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."pips" ADD CONSTRAINT "pips_manager_id_employees_id_fk" FOREIGN KEY ("manager_id") REFERENCES "hr"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."review_cycles" ADD CONSTRAINT "review_cycles_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."reviews" ADD CONSTRAINT "reviews_cycle_id_review_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "hr"."review_cycles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."reviews" ADD CONSTRAINT "reviews_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."reviews" ADD CONSTRAINT "reviews_manager_id_employees_id_fk" FOREIGN KEY ("manager_id") REFERENCES "hr"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."survey_respondents" ADD CONSTRAINT "survey_respondents_survey_id_surveys_id_fk" FOREIGN KEY ("survey_id") REFERENCES "hr"."surveys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."survey_respondents" ADD CONSTRAINT "survey_respondents_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."survey_responses" ADD CONSTRAINT "survey_responses_survey_id_surveys_id_fk" FOREIGN KEY ("survey_id") REFERENCES "hr"."surveys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."surveys" ADD CONSTRAINT "surveys_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."training_records" ADD CONSTRAINT "training_records_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."training_records" ADD CONSTRAINT "training_records_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "hr"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."training_records" ADD CONSTRAINT "training_records_assigned_by_constituents_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."training_requests" ADD CONSTRAINT "training_requests_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."training_requests" ADD CONSTRAINT "training_requests_decided_by_constituents_id_fk" FOREIGN KEY ("decided_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."welfare_requests" ADD CONSTRAINT "welfare_requests_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."welfare_requests" ADD CONSTRAINT "welfare_requests_decided_by_constituents_id_fk" FOREIGN KEY ("decided_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."welfare_requests" ADD CONSTRAINT "welfare_requests_paid_by_constituents_id_fk" FOREIGN KEY ("paid_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hr_automation_runs_at" ON "hr"."automation_runs" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_benefit_enrolments_unique" ON "hr"."benefit_enrolments" USING btree ("employee_id","benefit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_er_cases_number" ON "hr"."er_cases" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_er_cases_follow_up" ON "hr"."er_cases" USING btree ("follow_up_bidx");--> statement-breakpoint
CREATE INDEX "hr_goals_employee" ON "hr"."goals" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "hr_kudos_at" ON "hr"."kudos" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_pips_one_active" ON "hr"."pips" USING btree ("employee_id") WHERE status = 'ACTIVE';--> statement-breakpoint
CREATE UNIQUE INDEX "hr_reviews_cycle_employee" ON "hr"."reviews" USING btree ("cycle_id","employee_id");--> statement-breakpoint
CREATE INDEX "hr_reviews_manager" ON "hr"."reviews" USING btree ("manager_id");--> statement-breakpoint
CREATE INDEX "hr_survey_responses_survey" ON "hr"."survey_responses" USING btree ("survey_id");--> statement-breakpoint
CREATE INDEX "hr_training_employee" ON "hr"."training_records" USING btree ("employee_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_training_one_open" ON "hr"."training_records" USING btree ("employee_id","course_id") WHERE status <> 'COMPLETED';--> statement-breakpoint
INSERT INTO "hr"."courses" ("title", "provider", "kind", "hours", "mandatory", "valid_months", "description") VALUES
  ('Safeguarding children and young people', 'YPF / Child Frontiers', 'ONLINE', 3, true, 24, 'How to keep young people safe and what to do if you''re worried.'),
  ('Data protection (Ghana Act 843)', 'YPF People', 'ONLINE', 1.5, true, 24, 'Handling personal data, consent and breaches.'),
  ('Anti-fraud and bribery', 'YPF Finance', 'ONLINE', 1, true, 12, 'Spotting and reporting fraud; gifts and conflicts of interest.'),
  ('First aid at work', 'Ghana Red Cross', 'IN_PERSON', 8, false, 36, 'For programme staff who run events.'),
  ('Leading a small team', 'Ashesi Executive Education', 'IN_PERSON', 16, false, NULL, 'For new and aspiring managers.'),
  ('Results-based M&E', 'Online (Coursera)', 'ONLINE', 20, false, NULL, 'Designing results frameworks and indicators.');
--> statement-breakpoint
INSERT INTO "hr"."benefits" ("name", "provider", "description", "employer_cost", "employee_cost", "dependants", "eligible") VALUES
  ('Health insurance', 'Acacia Health (private)', 'Outpatient, inpatient and maternity cover in Ghana, on top of NHIS.', '350.00', '0.00', true, 'Confirmed staff'),
  ('Provident fund (Tier 3)', 'Enterprise Trustees', 'YPF adds 5% of basic when you save 5%. Tax relief up to 16.5% of income.', '5%', '5%', false, 'Permanent staff after 1 year'),
  ('Staff welfare fund', 'YPF Staff Welfare', 'GHS 20 a month from everyone; pays support for bereavement, weddings, childbirth and hospital stays.', '0.00', '20.00', false, 'All staff'),
  ('Phone and data', 'MTN Business', 'Monthly data bundle for staff who work in the field.', '150.00', '0.00', false, 'Field staff');
--> statement-breakpoint
INSERT INTO "hr"."automation_rules" ("id", "enabled") VALUES
  ('leave-accrual', true), ('leave-year-end', true), ('leave-delegate', true), ('timesheet-reminder', true),
  ('contract-alerts', true), ('probation', true), ('document-expiry', true), ('policy-reminder', true),
  ('statutory-deadlines', true), ('payroll-ready', true), ('offer-to-employee', true), ('start-day', true),
  ('revoke-access', true), ('unreviewed-applicants', true), ('anniversaries', false);
