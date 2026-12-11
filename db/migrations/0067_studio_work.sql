-- YPF Studio: work and access. Media requests from any team, campaigns, volunteer grants, notification state.
-- UMS events are referenced by id only (no foreign key across schemas); people are core.constituents.
CREATE TABLE "studio"."campaigns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"goal" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"color" text DEFAULT '#4c1f78' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_campaigns_dates" CHECK ("end_date" >= "start_date"),
	CONSTRAINT "studio_campaigns_color" CHECK ("color" ~ '^#[0-9a-fA-F]{6}$')
);
--> statement-breakpoint
CREATE TABLE "studio"."campaign_links" (
	"kind" text NOT NULL,
	"ref_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"set_by" uuid,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_links_kind_ref_id_pk" PRIMARY KEY("kind","ref_id"),
	CONSTRAINT "studio_campaign_links_kind" CHECK ("kind" IN ('design','video','post'))
);
--> statement-breakpoint
CREATE TABLE "studio"."design_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"from_app" text DEFAULT 'studio' NOT NULL,
	"type" text NOT NULL,
	"title" text NOT NULL,
	"brief" text NOT NULL,
	"channels" text[] NOT NULL,
	"deadline" date NOT NULL,
	"ums_event_id" uuid,
	"requester_id" uuid NOT NULL,
	"assignee_id" uuid,
	"status" text DEFAULT 'todo' NOT NULL,
	"audience" text DEFAULT '' NOT NULL,
	"key_message" text DEFAULT '' NOT NULL,
	"must_include" text DEFAULT '' NOT NULL,
	"approver" text DEFAULT '' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"urgent_reason" text,
	"decline_reason" text,
	"linked_kind" text,
	"linked_id" uuid,
	"campaign_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_requests_type" CHECK ("type" IN ('post','story','flyer','video','photos')),
	CONSTRAINT "studio_requests_status" CHECK ("status" IN ('todo','doing','review','done','declined','cancelled')),
	CONSTRAINT "studio_requests_priority" CHECK ("priority" IN ('normal','urgent')),
	CONSTRAINT "studio_requests_urgent_reason" CHECK ("priority" = 'normal' OR length(btrim(coalesce("urgent_reason", ''))) >= 5),
	CONSTRAINT "studio_requests_channels" CHECK (cardinality("channels") >= 1),
	CONSTRAINT "studio_requests_linked" CHECK (("linked_kind" IS NULL) = ("linked_id" IS NULL) AND ("linked_kind" IS NULL OR "linked_kind" IN ('design','video')))
);
--> statement-breakpoint
CREATE TABLE "studio"."request_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"blob_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."request_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref_id" uuid NOT NULL,
	"title" text NOT NULL,
	"linked_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_request_links_kind" CHECK ("kind" IN ('design','video','post'))
);
--> statement-breakpoint
CREATE TABLE "studio"."request_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."request_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"by_id" uuid,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"subject_id" uuid,
	CONSTRAINT "studio_request_history_kind" CHECK ("kind" IN ('created','updated','assigned','status','linked','cancelled','declined','reopened'))
);
--> statement-breakpoint
CREATE TABLE "studio"."volunteer_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"chapter_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"project_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"assignment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"granted_by" uuid,
	"expires_at" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	CONSTRAINT "studio_volunteer_grants_scope" CHECK (cardinality("chapter_ids") + cardinality("project_ids") >= 1),
	CONSTRAINT "studio_volunteer_grants_expiry" CHECK ("expires_at" > ("created_at" AT TIME ZONE 'UTC')::date AND "expires_at" <= ("created_at" AT TIME ZONE 'UTC')::date + 366)
);
--> statement-breakpoint
CREATE TABLE "studio"."notification_reads" (
	"constituent_id" uuid NOT NULL,
	"key" text NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_reads_constituent_id_key_pk" PRIMARY KEY("constituent_id","key")
);
--> statement-breakpoint
CREATE TABLE "studio"."notify_prefs" (
	"constituent_id" uuid PRIMARY KEY NOT NULL,
	"prefs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "studio"."campaigns" ADD CONSTRAINT "campaigns_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."campaign_links" ADD CONSTRAINT "campaign_links_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "studio"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."campaign_links" ADD CONSTRAINT "campaign_links_set_by_constituents_id_fk" FOREIGN KEY ("set_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."design_requests" ADD CONSTRAINT "design_requests_requester_id_constituents_id_fk" FOREIGN KEY ("requester_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."design_requests" ADD CONSTRAINT "design_requests_assignee_id_constituents_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."design_requests" ADD CONSTRAINT "design_requests_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "studio"."campaigns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."request_attachments" ADD CONSTRAINT "request_attachments_request_id_design_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "studio"."design_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."request_attachments" ADD CONSTRAINT "request_attachments_blob_id_blobs_id_fk" FOREIGN KEY ("blob_id") REFERENCES "studio"."blobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."request_links" ADD CONSTRAINT "request_links_request_id_design_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "studio"."design_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."request_links" ADD CONSTRAINT "request_links_linked_by_constituents_id_fk" FOREIGN KEY ("linked_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."request_comments" ADD CONSTRAINT "request_comments_request_id_design_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "studio"."design_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."request_comments" ADD CONSTRAINT "request_comments_author_id_constituents_id_fk" FOREIGN KEY ("author_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."request_history" ADD CONSTRAINT "request_history_request_id_design_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "studio"."design_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."request_history" ADD CONSTRAINT "request_history_by_id_constituents_id_fk" FOREIGN KEY ("by_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."volunteer_grants" ADD CONSTRAINT "volunteer_grants_person_id_constituents_id_fk" FOREIGN KEY ("person_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."volunteer_grants" ADD CONSTRAINT "volunteer_grants_granted_by_constituents_id_fk" FOREIGN KEY ("granted_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."volunteer_grants" ADD CONSTRAINT "volunteer_grants_revoked_by_constituents_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."notification_reads" ADD CONSTRAINT "notification_reads_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."notify_prefs" ADD CONSTRAINT "notify_prefs_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_campaigns_name" ON "studio"."campaigns" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "idx_studio_campaign_links_campaign" ON "studio"."campaign_links" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "idx_studio_requests_requester" ON "studio"."design_requests" USING btree ("requester_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_studio_requests_assignee" ON "studio"."design_requests" USING btree ("assignee_id") WHERE "assignee_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_studio_requests_status" ON "studio"."design_requests" USING btree ("status","deadline");--> statement-breakpoint
CREATE INDEX "idx_studio_requests_event" ON "studio"."design_requests" USING btree ("ums_event_id") WHERE "ums_event_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_studio_requests_campaign" ON "studio"."design_requests" USING btree ("campaign_id") WHERE "campaign_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_request_attachments" ON "studio"."request_attachments" USING btree ("request_id","blob_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_request_links" ON "studio"."request_links" USING btree ("request_id","kind","ref_id");--> statement-breakpoint
CREATE INDEX "idx_studio_request_links_ref" ON "studio"."request_links" USING btree ("kind","ref_id");--> statement-breakpoint
CREATE INDEX "idx_studio_request_comments" ON "studio"."request_comments" USING btree ("request_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_studio_request_history" ON "studio"."request_history" USING btree ("request_id","at");--> statement-breakpoint
CREATE INDEX "idx_studio_request_history_at" ON "studio"."request_history" USING btree ("at");--> statement-breakpoint
CREATE INDEX "idx_studio_volunteer_grants_person" ON "studio"."volunteer_grants" USING btree ("person_id");
