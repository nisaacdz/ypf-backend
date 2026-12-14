-- YPF Pulse: security defence. Signals, detection rules and their change workflow, alerts, actions (blocks), policy,
-- allowlist, staff devices, admin accounts, leaver checklists and access reviews. People are core.constituents.
CREATE TABLE "pulse"."signals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"ip" text,
	"account_id" uuid,
	"identifier" text,
	"user_agent" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pulse"."rules" (
	"key" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"severity" text NOT NULL,
	"mode" text DEFAULT 'dry_run' NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"auto_actions" text[] DEFAULT '{}' NOT NULL,
	"available" boolean DEFAULT true NOT NULL,
	"unavailable_reason" text,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_rules_mode" CHECK ("mode" IN ('off','dry_run','alert','auto')),
	CONSTRAINT "pulse_rules_severity" CHECK ("severity" IN ('critical','high','medium','low'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."rule_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule_key" text NOT NULL,
	"from_mode" text NOT NULL,
	"to_mode" text NOT NULL,
	"params" jsonb,
	"reason" text NOT NULL,
	"requested_by" uuid,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"simulation" jsonb,
	CONSTRAINT "pulse_rule_changes_status" CHECK ("status" IN ('pending','applied','declined')),
	CONSTRAINT "pulse_rule_changes_mode" CHECK ("to_mode" IN ('off','dry_run','alert','auto'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."rule_hits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule_key" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"subject" text NOT NULL,
	"subject_kind" text NOT NULL,
	"summary" text NOT NULL,
	"mode_at_hit" text NOT NULL,
	"would_act" text,
	"alert_id" uuid,
	"action_id" uuid,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pulse"."alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"alert_kind" text DEFAULT 'other' NOT NULL,
	"rule_key" text,
	"dedupe_key" text NOT NULL,
	"title" text NOT NULL,
	"severity" text NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"subject_type" text,
	"subject_id" text,
	"service_id" text,
	"count" integer DEFAULT 1 NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"runbook" text,
	"href" text,
	"ack_by" uuid,
	"ack_at" timestamp with time zone,
	"verdict" text,
	"closed_by" uuid,
	"closed_at" timestamp with time zone,
	"escalation_level" integer DEFAULT 0 NOT NULL,
	"paged" uuid[] DEFAULT '{}' NOT NULL,
	"escalated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_alerts_kind" CHECK ("kind" IN ('security','health')),
	CONSTRAINT "pulse_alerts_severity" CHECK ("severity" IN ('critical','high','medium','low')),
	CONSTRAINT "pulse_alerts_status" CHECK ("status" IN ('new','acknowledged','closed')),
	CONSTRAINT "pulse_alerts_verdict" CHECK ("verdict" IS NULL OR "verdict" IN ('true_positive','benign','false_positive'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."alert_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"alert_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"by" uuid,
	"text" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pulse"."actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"mode" text NOT NULL,
	"subject" text NOT NULL,
	"reason" text NOT NULL,
	"rule_key" text,
	"alert_id" uuid,
	"actor_id" uuid,
	"starts_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"lifted_by" uuid,
	"lifted_at" timestamp with time zone,
	"lift_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_actions_mode" CHECK ("mode" IN ('auto','human','dry_run')),
	CONSTRAINT "pulse_actions_kind" CHECK ("kind" IN ('ip_block','signin_throttle','session_stepup','revoke_sessions','revoke_device','disable_account','payouts_freeze','maintenance')),
	CONSTRAINT "pulse_actions_auto_kinds" CHECK ("mode" = 'human' OR "kind" IN ('ip_block','signin_throttle','session_stepup')),
	CONSTRAINT "pulse_actions_block_expiry" CHECK ("kind" <> 'ip_block' OR ("expires_at" IS NOT NULL AND "expires_at" <= "starts_at" + interval '7 days'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."policy" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"sla" jsonb NOT NULL,
	"kill_switch" boolean DEFAULT false NOT NULL,
	"kill_reason" text,
	"kill_changed_by" uuid,
	"kill_changed_at" timestamp with time zone,
	"max_account_locks" integer DEFAULT 3 NOT NULL,
	"max_block_hours" integer DEFAULT 24 NOT NULL,
	"max_auto_blocks_per_hour" integer DEFAULT 10 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"changed_by" uuid,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_policy_singleton" CHECK ("id" = 1),
	CONSTRAINT "pulse_policy_block_hours" CHECK ("max_block_hours" BETWEEN 1 AND 24)
);
--> statement-breakpoint
CREATE TABLE "pulse"."policy_versions" (
	"version" integer PRIMARY KEY NOT NULL,
	"snapshot" jsonb NOT NULL,
	"reason" text NOT NULL,
	"changed_by" uuid,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pulse"."allowlist" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cidr" text NOT NULL,
	"label" text NOT NULL,
	"added_by" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid
);
--> statement-breakpoint
CREATE TABLE "pulse"."devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"os" text NOT NULL,
	"os_version" text DEFAULT '' NOT NULL,
	"ownership" text DEFAULT 'personal' NOT NULL,
	"apps" text[] DEFAULT '{}' NOT NULL,
	"user_agent" text,
	"last_ip" text,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lost_at" timestamp with time zone,
	"lost_by" uuid,
	"lost_reason" text,
	"removed_at" timestamp with time zone,
	"last_reminded_at" timestamp with time zone,
	CONSTRAINT "pulse_devices_kind" CHECK ("kind" IN ('laptop','phone','tablet')),
	CONSTRAINT "pulse_devices_ownership" CHECK ("ownership" IN ('ypf','personal'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."device_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"device_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"answers" jsonb NOT NULL,
	"passed" boolean NOT NULL,
	"failed" text[] DEFAULT '{}' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"source" text DEFAULT 'self' NOT NULL,
	CONSTRAINT "pulse_device_checks_source" CHECK ("source" IN ('self','agent'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."device_sessions" (
	"device_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_sessions_device_id_session_id_pk" PRIMARY KEY("device_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "pulse"."admin_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"system" text NOT NULL,
	"account" text NOT NULL,
	"holders" uuid[] DEFAULT '{}' NOT NULL,
	"mfa" text DEFAULT 'unknown' NOT NULL,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_admin_accounts_mfa" CHECK ("mfa" IN ('on','off','unknown'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."leaver_checklists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"last_day" date NOT NULL,
	"items" jsonb NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "pulse_leavers_source" CHECK ("source" IN ('manual','people'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."access_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"opened_by" uuid,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_by" uuid,
	"closed_at" timestamp with time zone,
	CONSTRAINT "pulse_access_reviews_status" CHECK ("status" IN ('open','closed'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."access_review_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"review_id" uuid NOT NULL,
	"constituent_id" uuid NOT NULL,
	"assignment_id" uuid NOT NULL,
	"role" text NOT NULL,
	"scope_type" text DEFAULT 'global' NOT NULL,
	"decision" text,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"note" text,
	"applied_at" timestamp with time zone,
	CONSTRAINT "pulse_access_items_decision" CHECK ("decision" IS NULL OR "decision" IN ('keep','remove'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."defence_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pulse"."rules" ADD CONSTRAINT "rules_updated_by_constituents_id_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."rule_changes" ADD CONSTRAINT "rule_changes_rule_key_rules_key_fk" FOREIGN KEY ("rule_key") REFERENCES "pulse"."rules"("key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."rule_changes" ADD CONSTRAINT "rule_changes_requested_by_constituents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."rule_changes" ADD CONSTRAINT "rule_changes_decided_by_constituents_id_fk" FOREIGN KEY ("decided_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."alerts" ADD CONSTRAINT "alerts_ack_by_constituents_id_fk" FOREIGN KEY ("ack_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."alerts" ADD CONSTRAINT "alerts_closed_by_constituents_id_fk" FOREIGN KEY ("closed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."alert_notes" ADD CONSTRAINT "alert_notes_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "pulse"."alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."alert_notes" ADD CONSTRAINT "alert_notes_by_constituents_id_fk" FOREIGN KEY ("by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."actions" ADD CONSTRAINT "actions_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "pulse"."alerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."actions" ADD CONSTRAINT "actions_actor_id_constituents_id_fk" FOREIGN KEY ("actor_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."actions" ADD CONSTRAINT "actions_lifted_by_constituents_id_fk" FOREIGN KEY ("lifted_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."policy" ADD CONSTRAINT "policy_kill_changed_by_constituents_id_fk" FOREIGN KEY ("kill_changed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."policy" ADD CONSTRAINT "policy_changed_by_constituents_id_fk" FOREIGN KEY ("changed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."policy_versions" ADD CONSTRAINT "policy_versions_changed_by_constituents_id_fk" FOREIGN KEY ("changed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."allowlist" ADD CONSTRAINT "allowlist_added_by_constituents_id_fk" FOREIGN KEY ("added_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."allowlist" ADD CONSTRAINT "allowlist_removed_by_constituents_id_fk" FOREIGN KEY ("removed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."devices" ADD CONSTRAINT "devices_owner_id_constituents_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."devices" ADD CONSTRAINT "devices_lost_by_constituents_id_fk" FOREIGN KEY ("lost_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."device_checks" ADD CONSTRAINT "device_checks_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "pulse"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."device_sessions" ADD CONSTRAINT "device_sessions_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "pulse"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."admin_accounts" ADD CONSTRAINT "admin_accounts_reviewed_by_constituents_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."leaver_checklists" ADD CONSTRAINT "leaver_checklists_person_id_constituents_id_fk" FOREIGN KEY ("person_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."leaver_checklists" ADD CONSTRAINT "leaver_checklists_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."access_reviews" ADD CONSTRAINT "access_reviews_opened_by_constituents_id_fk" FOREIGN KEY ("opened_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."access_reviews" ADD CONSTRAINT "access_reviews_closed_by_constituents_id_fk" FOREIGN KEY ("closed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."access_review_items" ADD CONSTRAINT "access_review_items_review_id_access_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "pulse"."access_reviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."access_review_items" ADD CONSTRAINT "access_review_items_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."access_review_items" ADD CONSTRAINT "access_review_items_decided_by_constituents_id_fk" FOREIGN KEY ("decided_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_pulse_signals_kind_at" ON "pulse"."signals" USING btree ("kind","at");--> statement-breakpoint
CREATE INDEX "idx_pulse_signals_ip_at" ON "pulse"."signals" USING btree ("ip","at") WHERE ip IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_pulse_signals_account_at" ON "pulse"."signals" USING btree ("account_id","at") WHERE account_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_rule_changes_pending" ON "pulse"."rule_changes" USING btree ("rule_key") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "idx_pulse_rule_hits_rule_at" ON "pulse"."rule_hits" USING btree ("rule_key","at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_alerts_open_dedupe" ON "pulse"."alerts" USING btree ("dedupe_key") WHERE status <> 'closed';--> statement-breakpoint
CREATE INDEX "idx_pulse_alerts_status_last" ON "pulse"."alerts" USING btree ("status","last_at");--> statement-breakpoint
CREATE INDEX "idx_pulse_alerts_rule" ON "pulse"."alerts" USING btree ("rule_key","last_at");--> statement-breakpoint
CREATE INDEX "idx_pulse_alert_notes_alert" ON "pulse"."alert_notes" USING btree ("alert_id","at");--> statement-breakpoint
CREATE INDEX "idx_pulse_actions_active" ON "pulse"."actions" USING btree ("kind","expires_at") WHERE lifted_at IS NULL;--> statement-breakpoint
CREATE INDEX "idx_pulse_actions_subject" ON "pulse"."actions" USING btree ("subject","starts_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_allowlist_active" ON "pulse"."allowlist" USING btree ("cidr") WHERE removed_at IS NULL;--> statement-breakpoint
CREATE INDEX "idx_pulse_devices_owner" ON "pulse"."devices" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "idx_pulse_device_checks_device" ON "pulse"."device_checks" USING btree ("device_id","at");--> statement-breakpoint
CREATE INDEX "idx_pulse_device_sessions_session" ON "pulse"."device_sessions" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_admin_accounts" ON "pulse"."admin_accounts" USING btree ("system","account");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_leavers_open" ON "pulse"."leaver_checklists" USING btree ("person_id") WHERE closed_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_access_items" ON "pulse"."access_review_items" USING btree ("review_id","assignment_id");--> statement-breakpoint
CREATE INDEX "idx_pulse_access_items_review" ON "pulse"."access_review_items" USING btree ("review_id");--> statement-breakpoint
INSERT INTO "pulse"."policy" ("id", "sla") VALUES (1, '{"critical":2,"high":7,"medium":30,"low":90}'::jsonb);--> statement-breakpoint
INSERT INTO "pulse"."policy_versions" ("version", "snapshot", "reason") VALUES (1, '{"sla":{"critical":2,"high":7,"medium":30,"low":90},"maxAccountLocks":3,"maxBlockHours":24,"maxAutoBlocksPerHour":10}'::jsonb, 'Initial policy');
