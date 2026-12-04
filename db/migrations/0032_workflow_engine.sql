CREATE TABLE "core"."approval_delegations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"delegator_id" uuid NOT NULL,
	"delegate_id" uuid NOT NULL,
	"permission" text,
	"valid_from" timestamp with time zone DEFAULT now() NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "core"."approval_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"doc_type" text NOT NULL,
	"version" integer NOT NULL,
	"rules" jsonb NOT NULL,
	"status" text NOT NULL,
	"note" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activated_by" uuid,
	"activated_at" timestamp with time zone,
	"retired_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "core"."workflow_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	"decided_by" uuid NOT NULL,
	"on_behalf_of" uuid,
	"decision" text NOT NULL,
	"comment" text,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "core"."workflow_instances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"doc_type" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"policy_id" uuid NOT NULL,
	"facts" jsonb NOT NULL,
	"facts_hash" text NOT NULL,
	"status" text NOT NULL,
	"current_step" integer DEFAULT 0 NOT NULL,
	"submitted_by" uuid NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"outcome_reason" text
);
--> statement-breakpoint
CREATE TABLE "core"."workflow_steps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"step_index" integer NOT NULL,
	"name" text NOT NULL,
	"permission" text NOT NULL,
	"scope_type" text NOT NULL,
	"scope_id" uuid,
	"min_approvers" integer DEFAULT 1 NOT NULL,
	"require_step_up" boolean DEFAULT false NOT NULL,
	"sla_hours" integer,
	"status" text NOT NULL,
	"activated_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"escalated_at" timestamp with time zone,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "core"."approval_delegations" ADD CONSTRAINT "approval_delegations_delegator_id_constituents_id_fk" FOREIGN KEY ("delegator_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."approval_delegations" ADD CONSTRAINT "approval_delegations_delegate_id_constituents_id_fk" FOREIGN KEY ("delegate_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."approval_policies" ADD CONSTRAINT "approval_policies_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."approval_policies" ADD CONSTRAINT "approval_policies_activated_by_constituents_id_fk" FOREIGN KEY ("activated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."workflow_decisions" ADD CONSTRAINT "workflow_decisions_instance_id_workflow_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "core"."workflow_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."workflow_decisions" ADD CONSTRAINT "workflow_decisions_step_id_workflow_steps_id_fk" FOREIGN KEY ("step_id") REFERENCES "core"."workflow_steps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."workflow_instances" ADD CONSTRAINT "workflow_instances_policy_id_approval_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "core"."approval_policies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."workflow_steps" ADD CONSTRAINT "workflow_steps_instance_id_workflow_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "core"."workflow_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_delegations_delegate_idx" ON "core"."approval_delegations" USING btree ("delegate_id") WHERE revoked_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_policies_version_unique" ON "core"."approval_policies" USING btree ("doc_type","version");--> statement-breakpoint
CREATE UNIQUE INDEX "approval_policies_one_active" ON "core"."approval_policies" USING btree ("doc_type") WHERE status = 'ACTIVE';--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_decisions_one_per_person" ON "core"."workflow_decisions" USING btree ("instance_id","decided_by");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_instances_one_pending" ON "core"."workflow_instances" USING btree ("doc_type","resource_id") WHERE status = 'PENDING';--> statement-breakpoint
CREATE INDEX "workflow_instances_resource_idx" ON "core"."workflow_instances" USING btree ("resource_type","resource_id");--> statement-breakpoint
CREATE INDEX "workflow_instances_submitter_idx" ON "core"."workflow_instances" USING btree ("submitted_by","submitted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_steps_order_unique" ON "core"."workflow_steps" USING btree ("instance_id","step_index");--> statement-breakpoint
CREATE INDEX "workflow_steps_active_idx" ON "core"."workflow_steps" USING btree ("permission","status") WHERE status = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "workflow_steps_due_idx" ON "core"."workflow_steps" USING btree ("due_at") WHERE status = 'ACTIVE' AND escalated_at IS NULL;--> statement-breakpoint
ALTER TABLE "core"."approval_policies" ADD CONSTRAINT "approval_policies_status_check" CHECK (status IN ('DRAFT', 'ACTIVE', 'RETIRED'));
--> statement-breakpoint
ALTER TABLE "core"."workflow_instances" ADD CONSTRAINT "workflow_instances_status_check" CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'CANCELLED', 'INVALIDATED'));
--> statement-breakpoint
ALTER TABLE "core"."workflow_steps" ADD CONSTRAINT "workflow_steps_status_check" CHECK (status IN ('WAITING', 'ACTIVE', 'APPROVED', 'REJECTED', 'RETURNED', 'CANCELLED'));
--> statement-breakpoint
ALTER TABLE "core"."workflow_steps" ADD CONSTRAINT "workflow_steps_scope_shape_check" CHECK ((scope_type = 'global') = (scope_id IS NULL));
--> statement-breakpoint
ALTER TABLE "core"."workflow_decisions" ADD CONSTRAINT "workflow_decisions_decision_check" CHECK (decision IN ('APPROVE', 'REJECT', 'RETURN'));
--> statement-breakpoint
ALTER TABLE "core"."workflow_decisions" ADD CONSTRAINT "workflow_decisions_not_self_delegated_check" CHECK (on_behalf_of IS NULL OR on_behalf_of <> decided_by);
--> statement-breakpoint
ALTER TABLE "core"."approval_delegations" ADD CONSTRAINT "approval_delegations_not_self_check" CHECK (delegator_id <> delegate_id);
--> statement-breakpoint
ALTER TABLE "core"."approval_delegations" ADD CONSTRAINT "approval_delegations_window_check" CHECK (valid_until > valid_from);
--> statement-breakpoint
-- Decisions are permanent records: no edits or deletes (cascades from a
-- deleted instance are also blocked; instances are never deleted).
CREATE OR REPLACE FUNCTION core.workflow_decisions_block_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WORKFLOW_DECISIONS_APPEND_ONLY: % on core.workflow_decisions is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER workflow_decisions_no_update_delete
BEFORE UPDATE OR DELETE ON core.workflow_decisions
FOR EACH ROW EXECUTE FUNCTION core.workflow_decisions_block_mutation();
