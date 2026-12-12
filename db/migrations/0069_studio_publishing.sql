-- YPF Studio publishing: social accounts, posts, channels, reviews, comments, partner approvals, takedowns.
-- Two rules are held by the database itself, as a second line behind the services:
--  * studio.enforce_consent_gate: a channel can't become scheduled/published unless every asset of the post is clear for social use.
--  * studio.enforce_reviewer_not_author: nobody reviews their own post.
CREATE TABLE "studio"."social_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"platform" text NOT NULL,
	"name" text NOT NULL,
	"handle" text NOT NULL,
	"status" text DEFAULT 'not_connected' NOT NULL,
	"mode" text DEFAULT 'manual' NOT NULL,
	"external_id" text,
	"token_encrypted" text,
	"refresh_encrypted" text,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"connected_by" uuid,
	"connected_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_social_accounts_platform" CHECK ("platform" IN ('instagram','facebook','linkedin','x','tiktok','youtube','whatsapp')),
	CONSTRAINT "studio_social_accounts_status" CHECK ("status" IN ('connected','expired','not_connected')),
	CONSTRAINT "studio_social_accounts_mode" CHECK ("mode" IN ('manual','oauth')),
	CONSTRAINT "studio_social_accounts_manual_no_token" CHECK ("mode" = 'oauth' OR ("token_encrypted" IS NULL AND "refresh_encrypted" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "studio"."posts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"asset_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"blurred" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"decline_reason" text,
	"sensitive" text[] DEFAULT '{}'::text[] NOT NULL,
	"partner_required" boolean DEFAULT false NOT NULL,
	"preview" text DEFAULT '' NOT NULL,
	"ai_labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"subject_hash" text NOT NULL,
	"approved_hash" text,
	"approved_version_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"approved_at" timestamp with time zone,
	"review_round" integer DEFAULT 1 NOT NULL,
	"scheduled_at" timestamp with time zone,
	"author_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_posts_status" CHECK ("status" IN ('draft','in_review','changes','approved','scheduled','published','taken_down','declined')),
	CONSTRAINT "studio_posts_subject" CHECK ("subject_kind" IN ('design','video','photo')),
	CONSTRAINT "studio_posts_title" CHECK (length(btrim("title")) BETWEEN 1 AND 200)
);
--> statement-breakpoint
CREATE TABLE "studio"."post_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"account_id" uuid,
	"caption" text DEFAULT '' NOT NULL,
	"alt_text" text DEFAULT '' NOT NULL,
	"hashtags" text[] DEFAULT '{}'::text[] NOT NULL,
	"scheduled_at" timestamp with time zone,
	"publish_key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"manual_kind" text,
	"manual_package" jsonb,
	"external_post_id" text,
	"url" text,
	"published_at" timestamp with time zone,
	"published_by" uuid,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_post_channels_status" CHECK ("status" IN ('pending','scheduled','published','failed','taken_down','manual')),
	CONSTRAINT "studio_post_channels_manual" CHECK (("status" = 'manual') = ("manual_kind" IS NOT NULL)),
	CONSTRAINT "studio_post_channels_platform" CHECK ("platform" IN ('instagram','facebook','linkedin','x','tiktok','youtube','whatsapp'))
);
--> statement-breakpoint
CREATE TABLE "studio"."reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"round" integer NOT NULL,
	"reviewer_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"subject_hash" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_reviews_decision" CHECK ("decision" IN ('approve','changes','decline'))
);
--> statement-breakpoint
CREATE TABLE "studio"."review_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"body" text NOT NULL,
	"anchor" jsonb,
	"resolved" boolean DEFAULT false NOT NULL,
	"resolved_by" uuid,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_review_comments_body" CHECK (length(btrim("body")) BETWEEN 1 AND 2000),
	CONSTRAINT "studio_review_comments_anchor" CHECK ("anchor" IS NULL OR (jsonb_typeof("anchor"->'x') = 'number' AND jsonb_typeof("anchor"->'y') = 'number'))
);
--> statement-breakpoint
CREATE TABLE "studio"."post_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"by_id" uuid,
	"text" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."partner_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"partner" text NOT NULL,
	"email" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_encrypted" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"decided_by_name" text,
	"decided_at" timestamp with time zone,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "studio_partner_approvals_status" CHECK ("status" IN ('pending','approved','changes'))
);
--> statement-breakpoint
CREATE TABLE "studio"."takedowns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"post_channel_id" uuid NOT NULL,
	"reason_kind" text NOT NULL,
	"reason" text NOT NULL,
	"requested_by" uuid,
	"result" text NOT NULL,
	"detail" text,
	"done_at" timestamp with time zone,
	"done_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_takedowns_reason" CHECK ("reason_kind" IN ('consent_withdrawn','error','other')),
	CONSTRAINT "studio_takedowns_result" CHECK ("result" IN ('deleted','cancelled','manual_task','failed'))
);
--> statement-breakpoint
ALTER TABLE "studio"."social_accounts" ADD CONSTRAINT "social_accounts_connected_by_constituents_id_fk" FOREIGN KEY ("connected_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."social_accounts" ADD CONSTRAINT "social_accounts_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."posts" ADD CONSTRAINT "posts_author_id_constituents_id_fk" FOREIGN KEY ("author_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."post_channels" ADD CONSTRAINT "post_channels_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "studio"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."post_channels" ADD CONSTRAINT "post_channels_account_id_social_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "studio"."social_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."post_channels" ADD CONSTRAINT "post_channels_published_by_constituents_id_fk" FOREIGN KEY ("published_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."reviews" ADD CONSTRAINT "reviews_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "studio"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."reviews" ADD CONSTRAINT "reviews_reviewer_id_constituents_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."review_comments" ADD CONSTRAINT "review_comments_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "studio"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."review_comments" ADD CONSTRAINT "review_comments_author_id_constituents_id_fk" FOREIGN KEY ("author_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."review_comments" ADD CONSTRAINT "review_comments_resolved_by_constituents_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."post_events" ADD CONSTRAINT "post_events_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "studio"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."post_events" ADD CONSTRAINT "post_events_by_id_constituents_id_fk" FOREIGN KEY ("by_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."partner_approvals" ADD CONSTRAINT "partner_approvals_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "studio"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."partner_approvals" ADD CONSTRAINT "partner_approvals_requested_by_constituents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."takedowns" ADD CONSTRAINT "takedowns_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "studio"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."takedowns" ADD CONSTRAINT "takedowns_post_channel_id_post_channels_id_fk" FOREIGN KEY ("post_channel_id") REFERENCES "studio"."post_channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."takedowns" ADD CONSTRAINT "takedowns_requested_by_constituents_id_fk" FOREIGN KEY ("requested_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."takedowns" ADD CONSTRAINT "takedowns_done_by_constituents_id_fk" FOREIGN KEY ("done_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_social_accounts_platform" ON "studio"."social_accounts" USING btree ("platform");--> statement-breakpoint
CREATE INDEX "idx_studio_posts_status" ON "studio"."posts" USING btree ("status","scheduled_at");--> statement-breakpoint
CREATE INDEX "idx_studio_posts_author" ON "studio"."posts" USING btree ("author_id");--> statement-breakpoint
CREATE INDEX "idx_studio_posts_subject" ON "studio"."posts" USING btree ("subject_kind","subject_id");--> statement-breakpoint
CREATE INDEX "idx_studio_posts_assets" ON "studio"."posts" USING gin ("asset_ids");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_post_channels_key" ON "studio"."post_channels" USING btree ("publish_key");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_post_channels_platform" ON "studio"."post_channels" USING btree ("post_id","platform");--> statement-breakpoint
CREATE INDEX "idx_studio_post_channels_due" ON "studio"."post_channels" USING btree ("status","scheduled_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_reviews_once" ON "studio"."reviews" USING btree ("post_id","round","reviewer_id");--> statement-breakpoint
CREATE INDEX "idx_studio_review_comments_post" ON "studio"."review_comments" USING btree ("post_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_studio_post_events_post" ON "studio"."post_events" USING btree ("post_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_partner_approvals_token" ON "studio"."partner_approvals" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "idx_studio_partner_approvals_post" ON "studio"."partner_approvals" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "idx_studio_takedowns_open" ON "studio"."takedowns" USING btree ("result","done_at");--> statement-breakpoint
CREATE INDEX "idx_studio_takedowns_post" ON "studio"."takedowns" USING btree ("post_id");--> statement-breakpoint
CREATE FUNCTION "studio"."enforce_consent_gate"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
	p "studio"."posts"%ROWTYPE;
	a uuid;
	blurred uuid[];
	st text;
BEGIN
	IF NEW.status NOT IN ('scheduled', 'published') THEN RETURN NEW; END IF;
	IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NEW; END IF;
	SELECT * INTO p FROM "studio"."posts" WHERE id = NEW.post_id;
	IF NOT FOUND THEN RETURN NEW; END IF;
	FOREACH a IN ARRAY p.asset_ids LOOP
		blurred := COALESCE(ARRAY(SELECT jsonb_array_elements_text(p.blurred -> a::text))::uuid[], '{}'::uuid[]);
		st := "studio"."compute_consent_status"(a, 'social', blurred);
		IF st <> 'clear' THEN
			RAISE EXCEPTION 'CONSENT_GATE: asset % is % for social use', a, st USING ERRCODE = 'P0001';
		END IF;
	END LOOP;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "trg_studio_post_channels_consent_gate" BEFORE INSERT OR UPDATE OF "status" ON "studio"."post_channels" FOR EACH ROW EXECUTE FUNCTION "studio"."enforce_consent_gate"();--> statement-breakpoint
CREATE FUNCTION "studio"."enforce_reviewer_not_author"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
	author uuid;
BEGIN
	SELECT author_id INTO author FROM "studio"."posts" WHERE id = NEW.post_id;
	IF author IS NOT NULL AND author = NEW.reviewer_id THEN
		RAISE EXCEPTION 'SOD_SELF_APPROVAL: the author of a post cannot review it' USING ERRCODE = 'P0001';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "trg_studio_reviews_not_author" BEFORE INSERT ON "studio"."reviews" FOR EACH ROW EXECUTE FUNCTION "studio"."enforce_reviewer_not_author"();
