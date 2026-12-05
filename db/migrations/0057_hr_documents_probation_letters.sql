CREATE TABLE "hr"."compliance_done" (
	"item_id" text PRIMARY KEY NOT NULL,
	"done_by" uuid NOT NULL,
	"done_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"category" text NOT NULL,
	"name" text NOT NULL,
	"file_id" uuid,
	"uploaded_by" uuid NOT NULL,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" date,
	"status" text DEFAULT 'PENDING_CHECK' NOT NULL,
	"checked_by" uuid,
	"checked_at" timestamp with time zone,
	"note" text,
	"restricted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "hr_documents_category" CHECK ("hr"."documents"."category" IN ('CONTRACT', 'ID', 'CERTIFICATE', 'STATUTORY', 'MEDICAL', 'LETTER', 'OTHER')),
	CONSTRAINT "hr_documents_status" CHECK ("hr"."documents"."status" IN ('PENDING_CHECK', 'VERIFIED', 'REJECTED')),
	CONSTRAINT "hr_documents_checker" CHECK ("hr"."documents"."checked_by" IS NULL OR "hr"."documents"."status" = 'VERIFIED' OR "hr"."documents"."checked_by" <> "hr"."documents"."uploaded_by")
);
--> statement-breakpoint
CREATE TABLE "hr"."letters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text,
	"employee_id" uuid NOT NULL,
	"type" text NOT NULL,
	"addressee" text NOT NULL,
	"purpose" text NOT NULL,
	"body_enc" text,
	"status" text DEFAULT 'REQUESTED' NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issued_by" uuid,
	"issued_at" timestamp with time zone,
	"note" text,
	CONSTRAINT "letters_number_unique" UNIQUE("number"),
	CONSTRAINT "hr_letters_type" CHECK ("hr"."letters"."type" IN ('EMPLOYMENT', 'SALARY', 'INTRODUCTION', 'SERVICE', 'PROBATION', 'COMPLETION')),
	CONSTRAINT "hr_letters_status" CHECK ("hr"."letters"."status" IN ('REQUESTED', 'DRAFT', 'ISSUED', 'DECLINED'))
);
--> statement-breakpoint
CREATE TABLE "hr"."files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"uploaded_by" uuid NOT NULL,
	"external_id" text NOT NULL,
	"mime_type" text NOT NULL,
	"size" integer NOT NULL,
	"sha256" text NOT NULL,
	"file_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."probations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"checkins" jsonb NOT NULL,
	"outcome" text,
	"outcome_note" text,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"extended_to" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_probations_outcome" CHECK ("hr"."probations"."outcome" IS NULL OR "hr"."probations"."outcome" IN ('CONFIRMED', 'ENDED'))
);
--> statement-breakpoint
ALTER TABLE "hr"."documents" ADD CONSTRAINT "documents_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."documents" ADD CONSTRAINT "documents_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "hr"."files"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."letters" ADD CONSTRAINT "letters_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr"."probations" ADD CONSTRAINT "probations_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "hr"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hr_documents_employee_idx" ON "hr"."documents" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "hr_letters_employee_idx" ON "hr"."letters" USING btree ("employee_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_probations_open_one" ON "hr"."probations" USING btree ("employee_id") WHERE "hr"."probations"."outcome" IS NULL;