CREATE TABLE "finance"."dues_policy_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"amount" numeric(10, 2) NOT NULL,
	"currency" varchar(3) NOT NULL,
	"previous_amount" numeric(10, 2),
	"previous_currency" varchar(3),
	"reason" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_comment" text,
	"result_policy_id" uuid,
	CONSTRAINT "dues_policy_requests_status_check" CHECK ("finance"."dues_policy_requests"."status" IN ('PENDING', 'APPROVED', 'DECLINED', 'CANCELLED')),
	CONSTRAINT "dues_policy_requests_no_self_decision" CHECK ("finance"."dues_policy_requests"."decided_by" IS NULL OR "finance"."dues_policy_requests"."decided_by" <> "finance"."dues_policy_requests"."requested_by")
);
--> statement-breakpoint
ALTER TABLE "finance"."dues_policy_requests" ADD CONSTRAINT "dues_policy_requests_requested_by_constituents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance"."dues_policy_requests" ADD CONSTRAINT "dues_policy_requests_decided_by_constituents_id_fk" FOREIGN KEY ("decided_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance"."dues_policy_requests" ADD CONSTRAINT "dues_policy_requests_result_policy_id_dues_policies_id_fk" FOREIGN KEY ("result_policy_id") REFERENCES "finance"."dues_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dues_policy_requests_one_pending" ON "finance"."dues_policy_requests" USING btree ("status") WHERE status = 'PENDING';--> statement-breakpoint
CREATE INDEX "dues_policy_requests_requested_idx" ON "finance"."dues_policy_requests" USING btree ("requested_at");