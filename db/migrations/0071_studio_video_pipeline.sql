CREATE TABLE "studio"."transcripts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"video_id" uuid NOT NULL,
	"language" text NOT NULL,
	"engine" text NOT NULL,
	"model" text NOT NULL,
	"duration_s" numeric(9, 2) NOT NULL,
	"text" text NOT NULL,
	"segments" jsonb NOT NULL,
	"words" jsonb NOT NULL,
	"review_needed" boolean DEFAULT false NOT NULL,
	"timeline_hash" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_transcripts_language" CHECK ("language" IN ('en','tw'))
);
--> statement-breakpoint
CREATE TABLE "studio"."render_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"video_id" uuid NOT NULL,
	"aspect" text NOT NULL,
	"quality" text DEFAULT '720' NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"error" text,
	"title" text NOT NULL,
	"doc" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"notes" text[] DEFAULT '{}'::text[] NOT NULL,
	"duration_s" numeric(9, 2),
	"output_bytes" integer,
	"output_asset_id" uuid,
	"ai_voice" boolean DEFAULT false NOT NULL,
	"requested_by" uuid NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "studio_render_jobs_aspect" CHECK ("aspect" IN ('9:16','1:1','16:9')),
	CONSTRAINT "studio_render_jobs_quality" CHECK ("quality" IN ('720','1080')),
	CONSTRAINT "studio_render_jobs_status" CHECK ("status" IN ('queued','running','done','failed','cancelled')),
	CONSTRAINT "studio_render_jobs_progress" CHECK ("progress" BETWEEN 0 AND 100)
);
--> statement-breakpoint
ALTER TABLE "studio"."transcripts" ADD CONSTRAINT "transcripts_video_id_video_projects_id_fk" FOREIGN KEY ("video_id") REFERENCES "studio"."video_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."transcripts" ADD CONSTRAINT "transcripts_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."render_jobs" ADD CONSTRAINT "render_jobs_video_id_video_projects_id_fk" FOREIGN KEY ("video_id") REFERENCES "studio"."video_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."render_jobs" ADD CONSTRAINT "render_jobs_output_asset_id_assets_id_fk" FOREIGN KEY ("output_asset_id") REFERENCES "studio"."assets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."render_jobs" ADD CONSTRAINT "render_jobs_requested_by_constituents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_studio_transcripts_video" ON "studio"."transcripts" USING btree ("video_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_studio_render_jobs_video" ON "studio"."render_jobs" USING btree ("video_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_studio_render_jobs_status" ON "studio"."render_jobs" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_render_jobs_active" ON "studio"."render_jobs" USING btree ("video_id","aspect") WHERE "studio"."render_jobs"."status" IN ('queued','running');
