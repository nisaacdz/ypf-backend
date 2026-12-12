-- YPF Studio: insights (numbers a person enters for a published channel) and the record of emailed notifications.
CREATE TABLE "studio"."post_stats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_channel_id" uuid NOT NULL,
	"stat_date" date NOT NULL,
	"reach" integer,
	"impressions" integer,
	"engagements" integer,
	"views" integer,
	"clicks" integer,
	"shares" integer,
	"entered_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_post_stats_nonneg" CHECK (coalesce("reach",0) >= 0 AND coalesce("impressions",0) >= 0 AND coalesce("engagements",0) >= 0 AND coalesce("views",0) >= 0 AND coalesce("clicks",0) >= 0 AND coalesce("shares",0) >= 0),
	CONSTRAINT "studio_post_stats_any" CHECK ("reach" IS NOT NULL OR "impressions" IS NOT NULL OR "engagements" IS NOT NULL OR "views" IS NOT NULL OR "clicks" IS NOT NULL OR "shares" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "studio"."email_sent" (
	"constituent_id" uuid NOT NULL,
	"note_key" text NOT NULL,
	"batch_id" uuid NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_sent_constituent_id_note_key_pk" PRIMARY KEY("constituent_id","note_key")
);
--> statement-breakpoint
ALTER TABLE "studio"."post_stats" ADD CONSTRAINT "post_stats_post_channel_id_post_channels_id_fk" FOREIGN KEY ("post_channel_id") REFERENCES "studio"."post_channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."post_stats" ADD CONSTRAINT "post_stats_entered_by_constituents_id_fk" FOREIGN KEY ("entered_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."email_sent" ADD CONSTRAINT "email_sent_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_post_stats_day" ON "studio"."post_stats" USING btree ("post_channel_id","stat_date");--> statement-breakpoint
CREATE INDEX "idx_studio_post_stats_channel" ON "studio"."post_stats" USING btree ("post_channel_id","stat_date");--> statement-breakpoint
CREATE INDEX "idx_studio_email_sent_recent" ON "studio"."email_sent" USING btree ("constituent_id","sent_at");
