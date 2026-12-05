CREATE TABLE "core"."role_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"constituent_id" uuid NOT NULL,
	"action" text NOT NULL,
	"role" text NOT NULL,
	"module" text NOT NULL,
	"scope_type" text DEFAULT 'global' NOT NULL,
	"scope_id" uuid,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"valid_until" timestamp with time zone,
	"assignment_id" uuid,
	"reason" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_comment" text,
	"result_assignment_id" uuid
);
--> statement-breakpoint
ALTER TABLE "core"."role_requests" ADD CONSTRAINT "role_requests_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."role_requests" ADD CONSTRAINT "role_requests_assignment_id_role_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "core"."role_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."role_requests" ADD CONSTRAINT "role_requests_requested_by_constituents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."role_requests" ADD CONSTRAINT "role_requests_decided_by_constituents_id_fk" FOREIGN KEY ("decided_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."role_requests" ADD CONSTRAINT "role_requests_result_assignment_id_role_assignments_id_fk" FOREIGN KEY ("result_assignment_id") REFERENCES "core"."role_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "role_requests_status_idx" ON "core"."role_requests" USING btree ("status","requested_at");--> statement-breakpoint
CREATE INDEX "role_requests_constituent_idx" ON "core"."role_requests" USING btree ("constituent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "role_requests_pending_unique" ON "core"."role_requests" USING btree ("constituent_id","role","action","scope_type",coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE status = 'PENDING';--> statement-breakpoint
-- Hand-written: values and state rules Drizzle can't express.
ALTER TABLE "core"."role_requests" ADD CONSTRAINT "role_requests_action_check" CHECK ("action" IN ('GRANT', 'REVOKE'));--> statement-breakpoint
ALTER TABLE "core"."role_requests" ADD CONSTRAINT "role_requests_status_check" CHECK ("status" IN ('PENDING', 'APPROVED', 'DECLINED', 'CANCELLED'));--> statement-breakpoint
ALTER TABLE "core"."role_requests" ADD CONSTRAINT "role_requests_revoke_needs_assignment" CHECK ("action" <> 'REVOKE' OR "assignment_id" IS NOT NULL OR "status" <> 'PENDING');--> statement-breakpoint
ALTER TABLE "core"."role_requests" ADD CONSTRAINT "role_requests_decided_at_check" CHECK (("status" IN ('APPROVED', 'DECLINED')) = ("decided_at" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "core"."role_requests" ADD CONSTRAINT "role_requests_no_self_decision" CHECK ("decided_by" IS NULL OR ("decided_by" <> "requested_by" AND "decided_by" <> "constituent_id"));
