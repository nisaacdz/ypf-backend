CREATE TABLE "core"."ai_feature_settings" (
	"feature" text PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text
);
--> statement-breakpoint
CREATE TABLE "core"."ai_interactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"feature" text NOT NULL,
	"prompt_id" text NOT NULL,
	"prompt_version" integer NOT NULL,
	"provider" text NOT NULL,
	"model" text,
	"actor_id" uuid,
	"actor_type" text NOT NULL,
	"status" text NOT NULL,
	"stop_reason" text,
	"input_hash" text,
	"redactions" jsonb,
	"injection_signals" jsonb,
	"tool_calls" jsonb,
	"output" jsonb,
	"ungrounded" jsonb,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"latency_ms" integer,
	"error" text,
	"feedback_rating" integer,
	"feedback_comment" text,
	"feedback_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "core"."ai_feature_settings" ADD CONSTRAINT "ai_feature_settings_updated_by_constituents_id_fk" FOREIGN KEY ("updated_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_interactions_actor_day_idx" ON "core"."ai_interactions" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_interactions_feature_idx" ON "core"."ai_interactions" USING btree ("feature","created_at");--> statement-breakpoint
CREATE INDEX "ai_interactions_review_idx" ON "core"."ai_interactions" USING btree ("created_at") WHERE feedback_rating = -1 OR status <> 'OK';--> statement-breakpoint
ALTER TABLE "core"."ai_interactions" ADD CONSTRAINT "ai_interactions_status_check" CHECK (status IN ('OK', 'REFUSED', 'TRUNCATED', 'INVALID_OUTPUT', 'UNGROUNDED', 'BLOCKED', 'ERROR'));
--> statement-breakpoint
ALTER TABLE "core"."ai_interactions" ADD CONSTRAINT "ai_interactions_feedback_check" CHECK (feedback_rating IS NULL OR feedback_rating IN (-1, 1));
