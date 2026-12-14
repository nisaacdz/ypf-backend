-- YPF Pulse: run (service health, credits and renewals, jobs and backups, releases, on-call, runbooks).
CREATE TABLE "pulse"."services" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"app" text NOT NULL,
	"kind" text NOT NULL,
	"url" text,
	"internal" boolean DEFAULT false NOT NULL,
	"owner_id" uuid,
	"criticality" text DEFAULT 'medium' NOT NULL,
	"p95_target_ms" integer DEFAULT 1500 NOT NULL,
	"uptime_target" numeric(5, 2) DEFAULT '99.50' NOT NULL,
	"runbook_slug" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"show_public" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 100 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "services_key_unique" UNIQUE("key"),
	CONSTRAINT "pulse_services_app" CHECK ("app" IN ('UMS','Website','Finance','People','Studio','Pulse','Platform')),
	CONSTRAINT "pulse_services_kind" CHECK ("kind" IN ('web','api','database','cache','worker','status')),
	CONSTRAINT "pulse_services_crit" CHECK ("criticality" IN ('crown','high','medium')),
	CONSTRAINT "pulse_services_targets" CHECK ("p95_target_ms" > 0 AND "uptime_target" > 0 AND "uptime_target" <= 100)
);
--> statement-breakpoint
CREATE TABLE "pulse"."checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"service_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"target" text DEFAULT '' NOT NULL,
	"expect_status" integer,
	"expect_text" text,
	"timeout_ms" integer DEFAULT 8000 NOT NULL,
	"use_health_token" boolean DEFAULT false NOT NULL,
	"primary_check" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_checks_kind" CHECK ("kind" IN ('http','deep','tls','db','redis','queue')),
	CONSTRAINT "pulse_checks_timeout" CHECK ("timeout_ms" BETWEEN 500 AND 30000)
);
--> statement-breakpoint
CREATE TABLE "pulse"."check_results" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"check_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"ok" boolean NOT NULL,
	"latency_ms" integer,
	"status_code" integer,
	"error" text,
	"detail" text
);
--> statement-breakpoint
CREATE TABLE "pulse"."service_state" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"state" text DEFAULT 'unknown' NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_at" timestamp with time zone,
	"last_latency_ms" integer,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_service_state_state" CHECK ("state" IN ('unknown','up','degraded','down','maintenance'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."maintenance" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"service_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"message" text NOT NULL,
	"created_by" uuid,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_maintenance_order" CHECK ("ends_at" > "starts_at")
);
--> statement-breakpoint
CREATE TABLE "pulse"."status_posts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"state" text NOT NULL,
	"service_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"body" text NOT NULL,
	"is_public" boolean DEFAULT false NOT NULL,
	"incident_id" text,
	"posted_by" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_status_posts_state" CHECK ("state" IN ('investigating','identified','monitoring','resolved'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."status_post_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"state" text NOT NULL,
	"body" text NOT NULL,
	"by" uuid
);
--> statement-breakpoint
CREATE TABLE "pulse"."providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"unit" text NOT NULL,
	"mode" text NOT NULL,
	"warn_days" integer DEFAULT 7 NOT NULL,
	"critical_days" integer DEFAULT 2 NOT NULL,
	"quota" numeric(14, 2),
	"floor_value" numeric(14, 2),
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "providers_key_unique" UNIQUE("key"),
	CONSTRAINT "pulse_providers_kind" CHECK ("kind" IN ('sms','email','paystack','ai','storage','cloud')),
	CONSTRAINT "pulse_providers_mode" CHECK ("mode" IN ('balance','quota','spend')),
	CONSTRAINT "pulse_providers_days" CHECK ("critical_days" >= 0 AND "warn_days" >= "critical_days")
);
--> statement-breakpoint
CREATE TABLE "pulse"."provider_readings" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"provider_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"balance" numeric(16, 2) NOT NULL,
	"estimated" boolean DEFAULT false NOT NULL,
	"source" text NOT NULL,
	"extra" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pulse"."provider_topups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"units" numeric(16, 2) NOT NULL,
	"amount_ghs" numeric(12, 2),
	"by" uuid,
	CONSTRAINT "pulse_provider_topups_units" CHECK ("units" > 0)
);
--> statement-breakpoint
CREATE TABLE "pulse"."topup_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ref" text NOT NULL,
	"provider_id" uuid NOT NULL,
	"amount_ghs" numeric(12, 2) NOT NULL,
	"forecast" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"requested_by" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "topup_requests_ref_unique" UNIQUE("ref"),
	CONSTRAINT "pulse_topup_requests_amount" CHECK ("amount_ghs" > 0)
);
--> statement-breakpoint
CREATE TABLE "pulse"."expiries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"owner_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"host" text,
	"link" text,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_expiries_kind" CHECK ("kind" IN ('domain','certificate','api_key','oauth_token','contract')),
	CONSTRAINT "pulse_expiries_source" CHECK ("source" IN ('auto','manual'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."heartbeats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"queue" text,
	"schedule" text NOT NULL,
	"every_min" integer NOT NULL,
	"grace_min" integer DEFAULT 60 NOT NULL,
	"owner_id" uuid,
	"secret_hash" text,
	"last_at" timestamp with time zone,
	"last_ok" boolean,
	"last_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "heartbeats_key_unique" UNIQUE("key"),
	CONSTRAINT "pulse_heartbeats_kind" CHECK ("kind" IN ('job','backup')),
	CONSTRAINT "pulse_heartbeats_source" CHECK ("source" IN ('checkin','pgboss','backup')),
	CONSTRAINT "pulse_heartbeats_every" CHECK ("every_min" > 0 AND "grace_min" >= 0)
);
--> statement-breakpoint
CREATE TABLE "pulse"."restore_drills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"by" uuid,
	"minutes" integer NOT NULL,
	"ok" boolean NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	CONSTRAINT "pulse_restore_drills_minutes" CHECK ("minutes" > 0)
);
--> statement-breakpoint
CREATE TABLE "pulse"."integrity_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"ok" boolean NOT NULL,
	"detail" text NOT NULL,
	"ms" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pulse"."deploy_hooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app" text NOT NULL,
	"env" text NOT NULL,
	"secret_enc" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "pulse"."deploys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app" text NOT NULL,
	"env" text NOT NULL,
	"version" text NOT NULL,
	"commit_sha" text NOT NULL,
	"actor" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'success' NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_deploys_status" CHECK ("status" IN ('success','failed'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."oncall" (
	"week_start" date PRIMARY KEY NOT NULL,
	"primary_id" uuid NOT NULL,
	"backup_id" uuid NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_oncall_distinct" CHECK ("primary_id" <> "backup_id")
);
--> statement-breakpoint
CREATE TABLE "pulse"."runbooks" (
	"slug" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"steps" jsonb NOT NULL,
	"service_keys" text[] DEFAULT '{}'::text[] NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pulse"."services" ADD CONSTRAINT "services_owner_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."checks" ADD CONSTRAINT "checks_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "pulse"."services"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "pulse"."check_results" ADD CONSTRAINT "check_results_check_id_fk" FOREIGN KEY ("check_id") REFERENCES "pulse"."checks"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "pulse"."check_results" ADD CONSTRAINT "check_results_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "pulse"."services"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "pulse"."service_state" ADD CONSTRAINT "service_state_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "pulse"."services"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "pulse"."maintenance" ADD CONSTRAINT "maintenance_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "pulse"."services"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "pulse"."maintenance" ADD CONSTRAINT "maintenance_created_by_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."status_posts" ADD CONSTRAINT "status_posts_posted_by_fk" FOREIGN KEY ("posted_by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."status_post_updates" ADD CONSTRAINT "status_post_updates_post_id_fk" FOREIGN KEY ("post_id") REFERENCES "pulse"."status_posts"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "pulse"."status_post_updates" ADD CONSTRAINT "status_post_updates_by_fk" FOREIGN KEY ("by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."providers" ADD CONSTRAINT "providers_updated_by_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."provider_readings" ADD CONSTRAINT "provider_readings_provider_id_fk" FOREIGN KEY ("provider_id") REFERENCES "pulse"."providers"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "pulse"."provider_topups" ADD CONSTRAINT "provider_topups_provider_id_fk" FOREIGN KEY ("provider_id") REFERENCES "pulse"."providers"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "pulse"."provider_topups" ADD CONSTRAINT "provider_topups_by_fk" FOREIGN KEY ("by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."topup_requests" ADD CONSTRAINT "topup_requests_provider_id_fk" FOREIGN KEY ("provider_id") REFERENCES "pulse"."providers"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "pulse"."topup_requests" ADD CONSTRAINT "topup_requests_requested_by_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."expiries" ADD CONSTRAINT "expiries_owner_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."expiries" ADD CONSTRAINT "expiries_created_by_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."heartbeats" ADD CONSTRAINT "heartbeats_owner_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."restore_drills" ADD CONSTRAINT "restore_drills_by_fk" FOREIGN KEY ("by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."deploy_hooks" ADD CONSTRAINT "deploy_hooks_created_by_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."oncall" ADD CONSTRAINT "oncall_primary_id_fk" FOREIGN KEY ("primary_id") REFERENCES "core"."constituents"("id") ON DELETE restrict;--> statement-breakpoint
ALTER TABLE "pulse"."oncall" ADD CONSTRAINT "oncall_backup_id_fk" FOREIGN KEY ("backup_id") REFERENCES "core"."constituents"("id") ON DELETE restrict;--> statement-breakpoint
ALTER TABLE "pulse"."oncall" ADD CONSTRAINT "oncall_updated_by_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "pulse"."runbooks" ADD CONSTRAINT "runbooks_updated_by_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null;--> statement-breakpoint
CREATE UNIQUE INDEX "pulse_checks_unique" ON "pulse"."checks" USING btree ("service_id","kind","target");--> statement-breakpoint
CREATE INDEX "pulse_check_results_service_at" ON "pulse"."check_results" USING btree ("service_id","at" DESC);--> statement-breakpoint
CREATE INDEX "pulse_check_results_check_at" ON "pulse"."check_results" USING btree ("check_id","at" DESC);--> statement-breakpoint
CREATE INDEX "pulse_maintenance_window" ON "pulse"."maintenance" USING btree ("starts_at","ends_at");--> statement-breakpoint
CREATE INDEX "pulse_status_posts_at" ON "pulse"."status_posts" USING btree ("at" DESC);--> statement-breakpoint
CREATE UNIQUE INDEX "pulse_status_posts_incident" ON "pulse"."status_posts" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "pulse_status_post_updates_post" ON "pulse"."status_post_updates" USING btree ("post_id","at");--> statement-breakpoint
CREATE INDEX "pulse_provider_readings_at" ON "pulse"."provider_readings" USING btree ("provider_id","at" DESC);--> statement-breakpoint
CREATE INDEX "pulse_provider_topups_at" ON "pulse"."provider_topups" USING btree ("provider_id","at" DESC);--> statement-breakpoint
CREATE UNIQUE INDEX "pulse_expiries_auto_host" ON "pulse"."expiries" USING btree ("kind","host") WHERE "source" = 'auto';--> statement-breakpoint
CREATE INDEX "pulse_expiries_at" ON "pulse"."expiries" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "pulse_integrity_runs_name_at" ON "pulse"."integrity_runs" USING btree ("name","at" DESC);--> statement-breakpoint
CREATE UNIQUE INDEX "pulse_deploy_hooks_app_env" ON "pulse"."deploy_hooks" USING btree ("app","env");--> statement-breakpoint
CREATE UNIQUE INDEX "pulse_deploys_once" ON "pulse"."deploys" USING btree ("app","env","version","commit_sha");--> statement-breakpoint
CREATE INDEX "pulse_deploys_at" ON "pulse"."deploys" USING btree ("at" DESC);
