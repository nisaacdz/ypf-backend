-- YPF Pulse: respond. Incidents (timeline, links, tasks, review), playbooks, stored notifications and their read
-- state, the monthly board summary (immutable once published) and weaknesses reported from outside.
-- Other areas' records are referenced by id and a label, never by foreign key; people are core.constituents.
CREATE TABLE "pulse"."incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ref_no" integer GENERATED ALWAYS AS IDENTITY (sequence name "pulse"."incidents_ref_no_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1) NOT NULL,
	"title" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"severity" text NOT NULL,
	"status" text DEFAULT 'detect' NOT NULL,
	"category" text DEFAULT 'security' NOT NULL,
	"drill" boolean DEFAULT false NOT NULL,
	"commander_id" uuid,
	"opened_by" uuid,
	"services" text[] DEFAULT '{}'::text[] NOT NULL,
	"personal_data" boolean DEFAULT false NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"triaged_at" timestamp with time zone,
	"contained_at" timestamp with time zone,
	"recovered_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_incidents_severity" CHECK ("severity" IN ('sev1','sev2','sev3')),
	CONSTRAINT "pulse_incidents_status" CHECK ("status" IN ('detect','triage','contain','recover','review','closed')),
	CONSTRAINT "pulse_incidents_category" CHECK ("category" IN ('security','outage','data','other')),
	CONSTRAINT "pulse_incidents_title" CHECK (length(btrim("title")) >= 4)
);
--> statement-breakpoint
CREATE TABLE "pulse"."incident_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref_id" text NOT NULL,
	"label" text NOT NULL,
	"href" text,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"added_by" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_incident_links_kind" CHECK ("kind" IN ('alert','finding','deploy','service','status_post','asset','other')),
	CONSTRAINT "pulse_incident_links_href" CHECK ("href" IS NULL OR "href" ~ '^/')
);
--> statement-breakpoint
CREATE TABLE "pulse"."incident_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"actor_id" uuid,
	"text" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "pulse_incident_events_kind" CHECK ("kind" IN ('opened','status','note','action','link','task','comms','review','system'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."incident_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"title" text NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"owner_id" uuid,
	"due_at" timestamp with time zone,
	"source" text DEFAULT 'manual' NOT NULL,
	"playbook_key" text,
	"step_no" integer,
	"needs_pin" boolean DEFAULT false NOT NULL,
	"done_at" timestamp with time zone,
	"done_by" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_incident_tasks_source" CHECK ("source" IN ('manual','playbook','review'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."incident_reviews" (
	"incident_id" uuid PRIMARY KEY NOT NULL,
	"what_happened" text DEFAULT '' NOT NULL,
	"impact" text DEFAULT '' NOT NULL,
	"went_well" text DEFAULT '' NOT NULL,
	"to_change" text DEFAULT '' NOT NULL,
	"follow_ups" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ai_drafted" boolean DEFAULT false NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_by" uuid,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "pulse"."playbooks" (
	"key" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"alert_kinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"steps" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_playbooks_key" CHECK ("key" ~ '^[a-z0-9][a-z0-9-]{1,60}$')
);
--> statement-breakpoint
CREATE TABLE "pulse"."notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"constituent_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text DEFAULT 'notice' NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"href" text,
	"tone" text DEFAULT 'info' NOT NULL,
	"dedupe_key" text,
	CONSTRAINT "pulse_notifications_tone" CHECK ("tone" IN ('good','warn','bad','info'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."notification_reads" (
	"constituent_id" uuid NOT NULL,
	"key" text NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_reads_constituent_id_key_pk" PRIMARY KEY("constituent_id","key")
);
--> statement-breakpoint
CREATE TABLE "pulse"."notify_prefs" (
	"constituent_id" uuid PRIMARY KEY NOT NULL,
	"prefs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pulse"."board_summaries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"month" text NOT NULL,
	"metrics" jsonb NOT NULL,
	"risk_level" text NOT NULL,
	"text" text NOT NULL,
	"ai_drafted" boolean DEFAULT false NOT NULL,
	"drafted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_by" uuid,
	"published_at" timestamp with time zone,
	CONSTRAINT "pulse_board_summaries_month" CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "pulse_board_summaries_risk" CHECK ("risk_level" IN ('Low','Guarded','Elevated','High'))
);
--> statement-breakpoint
CREATE TABLE "pulse"."disclosures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ref_no" integer GENERATED ALWAYS AS IDENTITY (sequence name "pulse"."disclosures_ref_no_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1) NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"subject" text NOT NULL,
	"description" text NOT NULL,
	"affected" text DEFAULT '' NOT NULL,
	"contact" text,
	"sender_hash" text NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"finding_ref" text,
	"handled_by" uuid,
	"handled_at" timestamp with time zone,
	"note" text,
	CONSTRAINT "pulse_disclosures_status" CHECK ("status" IN ('new','triaged','finding','dismissed'))
);
--> statement-breakpoint
ALTER TABLE "pulse"."incidents" ADD CONSTRAINT "incidents_commander_id_constituents_id_fk" FOREIGN KEY ("commander_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incidents" ADD CONSTRAINT "incidents_opened_by_constituents_id_fk" FOREIGN KEY ("opened_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_links" ADD CONSTRAINT "incident_links_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "pulse"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_links" ADD CONSTRAINT "incident_links_added_by_constituents_id_fk" FOREIGN KEY ("added_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_events" ADD CONSTRAINT "incident_events_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "pulse"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_events" ADD CONSTRAINT "incident_events_actor_id_constituents_id_fk" FOREIGN KEY ("actor_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_tasks" ADD CONSTRAINT "incident_tasks_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "pulse"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_tasks" ADD CONSTRAINT "incident_tasks_owner_id_constituents_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_tasks" ADD CONSTRAINT "incident_tasks_done_by_constituents_id_fk" FOREIGN KEY ("done_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_tasks" ADD CONSTRAINT "incident_tasks_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_reviews" ADD CONSTRAINT "incident_reviews_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "pulse"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_reviews" ADD CONSTRAINT "incident_reviews_updated_by_constituents_id_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."incident_reviews" ADD CONSTRAINT "incident_reviews_published_by_constituents_id_fk" FOREIGN KEY ("published_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."playbooks" ADD CONSTRAINT "playbooks_updated_by_constituents_id_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."notifications" ADD CONSTRAINT "notifications_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."notification_reads" ADD CONSTRAINT "notification_reads_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."notify_prefs" ADD CONSTRAINT "notify_prefs_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."board_summaries" ADD CONSTRAINT "board_summaries_published_by_constituents_id_fk" FOREIGN KEY ("published_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse"."disclosures" ADD CONSTRAINT "disclosures_handled_by_constituents_id_fk" FOREIGN KEY ("handled_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_pulse_incidents_status" ON "pulse"."incidents" USING btree ("status","opened_at");--> statement-breakpoint
CREATE INDEX "idx_pulse_incidents_commander" ON "pulse"."incidents" USING btree ("commander_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_incident_links" ON "pulse"."incident_links" USING btree ("incident_id","kind","ref_id");--> statement-breakpoint
CREATE INDEX "idx_pulse_incident_events" ON "pulse"."incident_events" USING btree ("incident_id","at");--> statement-breakpoint
CREATE INDEX "idx_pulse_incident_tasks_incident" ON "pulse"."incident_tasks" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "idx_pulse_incident_tasks_owner" ON "pulse"."incident_tasks" USING btree ("owner_id","done_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_incident_tasks_step" ON "pulse"."incident_tasks" USING btree ("incident_id","playbook_key","step_no") WHERE "pulse"."incident_tasks"."playbook_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_pulse_notifications_person" ON "pulse"."notifications" USING btree ("constituent_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_notifications_dedupe" ON "pulse"."notifications" USING btree ("constituent_id","dedupe_key") WHERE "pulse"."notifications"."dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pulse_board_summaries_month" ON "pulse"."board_summaries" USING btree ("month");--> statement-breakpoint
CREATE INDEX "idx_pulse_disclosures_status" ON "pulse"."disclosures" USING btree ("status","received_at");--> statement-breakpoint
CREATE INDEX "idx_pulse_disclosures_sender" ON "pulse"."disclosures" USING btree ("sender_hash","received_at");--> statement-breakpoint
-- A published board summary and a published incident review are records: they can't be changed or removed afterwards
-- (an incident's own removal, which cascades, is the one exception).
CREATE FUNCTION "pulse"."forbid_published_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
	IF OLD."published_at" IS NOT NULL THEN
		RAISE EXCEPTION 'A published record can not be changed or removed' USING ERRCODE = 'check_violation';
	END IF;
	IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "board_summaries_immutable" BEFORE UPDATE OR DELETE ON "pulse"."board_summaries" FOR EACH ROW EXECUTE FUNCTION "pulse"."forbid_published_change"();--> statement-breakpoint
CREATE TRIGGER "incident_reviews_immutable" BEFORE UPDATE OR DELETE ON "pulse"."incident_reviews" FOR EACH ROW EXECUTE FUNCTION "pulse"."forbid_published_change"();--> statement-breakpoint
-- The timeline is append-only.
CREATE FUNCTION "pulse"."forbid_event_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	-- Removing an incident, or a person being removed (which blanks the actor), reaches here from a foreign key action.
	IF pg_trigger_depth() > 1 THEN RETURN COALESCE(NEW, OLD); END IF;
	RAISE EXCEPTION 'The incident timeline is append-only' USING ERRCODE = 'check_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "incident_events_append_only" BEFORE UPDATE OR DELETE ON "pulse"."incident_events" FOR EACH ROW EXECUTE FUNCTION "pulse"."forbid_event_change"();
