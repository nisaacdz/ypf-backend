-- YPF Pulse: exposure (assets, ingest sources, scan runs, findings and their history, risk acceptances, SLAs, posture trend).
CREATE TABLE "pulse"."assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"owner_id" uuid,
	"owner_team" text,
	"criticality" text DEFAULT 'medium' NOT NULL,
	"data_held" text[] DEFAULT '{}'::text[] NOT NULL,
	"exposure" text DEFAULT 'internal' NOT NULL,
	"github_repo" text,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"verify_token" text NOT NULL,
	"verified_at" timestamp with time zone,
	"verify_method" text,
	"verified_by" uuid,
	"last_scan_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_assets_type" CHECK ("pulse"."assets"."type" IN ('repo','app','domain','host','cloud','third_party','device')),
	CONSTRAINT "pulse_assets_criticality" CHECK ("pulse"."assets"."criticality" IN ('crown','high','medium','low')),
	CONSTRAINT "pulse_assets_exposure" CHECK ("pulse"."assets"."exposure" IN ('internet','internal')),
	CONSTRAINT "pulse_assets_verify_method" CHECK ("pulse"."assets"."verify_method" IS NULL OR "pulse"."assets"."verify_method" IN ('github_app','dns_txt','well_known','manual')),
	CONSTRAINT "pulse_assets_verified_pair" CHECK (("pulse"."assets"."verified_at" IS NULL) = ("pulse"."assets"."verify_method" IS NULL)),
	CONSTRAINT "pulse_assets_third_party_never" CHECK ("pulse"."assets"."type" <> 'third_party' OR "pulse"."assets"."verified_at" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "pulse"."ingest_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"asset_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_tool" text,
	"last_status" text,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid
);
--> statement-breakpoint
CREATE TABLE "pulse"."scan_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid,
	"source" text NOT NULL,
	"trigger" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"detail" text,
	"commit_sha" text,
	"requested_by" uuid,
	"ingest_source_id" uuid,
	CONSTRAINT "pulse_scan_runs_trigger" CHECK ("pulse"."scan_runs"."trigger" IN ('push','pr','schedule','manual','verify','ingest')),
	CONSTRAINT "pulse_scan_runs_status" CHECK ("pulse"."scan_runs"."status" IN ('running','ok','failed','refused'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."findings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ref_no" integer GENERATED ALWAYS AS IDENTITY (sequence name "pulse"."findings_ref_no_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1) NOT NULL,
	"fingerprint" text NOT NULL,
	"asset_id" uuid NOT NULL,
	"title" text NOT NULL,
	"kind" text NOT NULL,
	"rule_family" text NOT NULL,
	"cve" text[] DEFAULT '{}'::text[] NOT NULL,
	"cwe" text[] DEFAULT '{}'::text[] NOT NULL,
	"location" text DEFAULT '' NOT NULL,
	"evidence" text,
	"secret_hash" text,
	"severity_tool" text,
	"severity" text NOT NULL,
	"severity_reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"owner_id" uuid,
	"due_at" timestamp with time zone NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"regressions" integer DEFAULT 0 NOT NULL,
	"impact" text DEFAULT '' NOT NULL,
	"fix" text DEFAULT '' NOT NULL,
	"github_issue" integer,
	"issue_url" text,
	"pr_url" text,
	"rotated_at" timestamp with time zone,
	"rotated_by" uuid,
	"fp_reason" text,
	"fp_by" uuid,
	"fp_at" timestamp with time zone,
	"ai_explanation" jsonb,
	"reminded_on" date,
	"escalated_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_findings_severity" CHECK ("pulse"."findings"."severity" IN ('critical','high','medium','low')),
	CONSTRAINT "pulse_findings_status" CHECK ("pulse"."findings"."status" IN ('open','in_progress','fixed_pending_verify','closed','risk_accepted','false_positive')),
	CONSTRAINT "pulse_findings_kind" CHECK ("pulse"."findings"."kind" IN ('dependency','code','secret','config','surface','email','manual')),
	CONSTRAINT "pulse_findings_secret_hash_only_secrets" CHECK ("pulse"."findings"."secret_hash" IS NULL OR "pulse"."findings"."kind" = 'secret')
);
--> statement-breakpoint
CREATE TABLE "pulse"."finding_sources" (
	"finding_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"rule_id" text NOT NULL,
	"tool_severity" text,
	"scan_run_id" uuid,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finding_sources_finding_id_tool_rule_id_pk" PRIMARY KEY("finding_id","tool","rule_id")
);
--> statement-breakpoint
CREATE TABLE "pulse"."finding_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"finding_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" uuid,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"data" jsonb
);
--> statement-breakpoint
CREATE TABLE "pulse"."risk_acceptances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"finding_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"control" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"approved_by" uuid NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_note" text,
	CONSTRAINT "pulse_risk_acceptances_window" CHECK ("pulse"."risk_acceptances"."expires_at" > "pulse"."risk_acceptances"."approved_at" AND "pulse"."risk_acceptances"."expires_at" <= "pulse"."risk_acceptances"."approved_at" + interval '181 days')
);
--> statement-breakpoint
CREATE TABLE "pulse"."sla_policy" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"days" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"changed_by" uuid,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_sla_policy_one_row" CHECK ("pulse"."sla_policy"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "pulse"."posture_daily" (
	"day" date PRIMARY KEY NOT NULL,
	"score" integer NOT NULL,
	"open" jsonb NOT NULL,
	"overdue" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pulse"."assets" ADD CONSTRAINT "assets_owner_id_constituents_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."assets" ADD CONSTRAINT "assets_verified_by_constituents_id_fk" FOREIGN KEY ("verified_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."assets" ADD CONSTRAINT "assets_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."ingest_sources" ADD CONSTRAINT "ingest_sources_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "pulse"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."ingest_sources" ADD CONSTRAINT "ingest_sources_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."ingest_sources" ADD CONSTRAINT "ingest_sources_revoked_by_constituents_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."scan_runs" ADD CONSTRAINT "scan_runs_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "pulse"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."scan_runs" ADD CONSTRAINT "scan_runs_requested_by_constituents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."scan_runs" ADD CONSTRAINT "scan_runs_ingest_source_id_ingest_sources_id_fk" FOREIGN KEY ("ingest_source_id") REFERENCES "pulse"."ingest_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."findings" ADD CONSTRAINT "findings_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "pulse"."assets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."findings" ADD CONSTRAINT "findings_owner_id_constituents_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."findings" ADD CONSTRAINT "findings_rotated_by_constituents_id_fk" FOREIGN KEY ("rotated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."findings" ADD CONSTRAINT "findings_fp_by_constituents_id_fk" FOREIGN KEY ("fp_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."findings" ADD CONSTRAINT "findings_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."finding_sources" ADD CONSTRAINT "finding_sources_finding_id_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "pulse"."findings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."finding_sources" ADD CONSTRAINT "finding_sources_scan_run_id_scan_runs_id_fk" FOREIGN KEY ("scan_run_id") REFERENCES "pulse"."scan_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."finding_events" ADD CONSTRAINT "finding_events_finding_id_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "pulse"."findings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."finding_events" ADD CONSTRAINT "finding_events_actor_id_constituents_id_fk" FOREIGN KEY ("actor_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."risk_acceptances" ADD CONSTRAINT "risk_acceptances_finding_id_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "pulse"."findings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."risk_acceptances" ADD CONSTRAINT "risk_acceptances_approved_by_constituents_id_fk" FOREIGN KEY ("approved_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."sla_policy" ADD CONSTRAINT "sla_policy_changed_by_constituents_id_fk" FOREIGN KEY ("changed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_assets_name" ON "pulse"."assets" USING btree ("type",lower("name"));--> statement-breakpoint
CREATE INDEX "idx_pulse_assets_owner" ON "pulse"."assets" USING btree ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_ingest_sources_hash" ON "pulse"."ingest_sources" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "idx_pulse_ingest_sources_asset" ON "pulse"."ingest_sources" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "idx_pulse_scan_runs_asset" ON "pulse"."scan_runs" USING btree ("asset_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_findings_fingerprint" ON "pulse"."findings" USING btree ("fingerprint");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_findings_ref" ON "pulse"."findings" USING btree ("ref_no");--> statement-breakpoint
CREATE INDEX "idx_pulse_findings_status" ON "pulse"."findings" USING btree ("status","severity");--> statement-breakpoint
CREATE INDEX "idx_pulse_findings_due" ON "pulse"."findings" USING btree ("due_at");--> statement-breakpoint
CREATE INDEX "idx_pulse_findings_owner" ON "pulse"."findings" USING btree ("owner_id","status");--> statement-breakpoint
CREATE INDEX "idx_pulse_findings_asset" ON "pulse"."findings" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "idx_pulse_finding_events" ON "pulse"."finding_events" USING btree ("finding_id","at");--> statement-breakpoint
CREATE INDEX "idx_pulse_risk_acceptances_finding" ON "pulse"."risk_acceptances" USING btree ("finding_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_risk_acceptances_active" ON "pulse"."risk_acceptances" USING btree ("finding_id") WHERE "pulse"."risk_acceptances"."revoked_at" IS NULL;--> statement-breakpoint
CREATE FUNCTION "pulse"."finding_events_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'pulse.finding_events is append-only';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "finding_events_no_change" BEFORE UPDATE OR DELETE ON "pulse"."finding_events" FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION "pulse"."finding_events_append_only"();--> statement-breakpoint
CREATE FUNCTION "pulse"."risk_acceptance_not_owner"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF EXISTS (SELECT 1 FROM "pulse"."findings" f WHERE f."id" = NEW."finding_id" AND f."owner_id" = NEW."approved_by") THEN
		RAISE EXCEPTION 'A finding''s owner cannot accept the risk on it';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "risk_acceptance_not_owner" BEFORE INSERT ON "pulse"."risk_acceptances" FOR EACH ROW EXECUTE FUNCTION "pulse"."risk_acceptance_not_owner"();--> statement-breakpoint
INSERT INTO "pulse"."sla_policy" ("id", "days") VALUES (1, '{"critical":2,"high":7,"medium":30,"low":90}'::jsonb);
