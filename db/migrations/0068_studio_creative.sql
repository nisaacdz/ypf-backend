CREATE TABLE "studio"."brand_kits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer NOT NULL,
	"colors" jsonb NOT NULL,
	"fonts" jsonb NOT NULL,
	"tone" text NOT NULL,
	"banned_terms" text[] DEFAULT '{}'::text[] NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."brand_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kit" jsonb NOT NULL,
	"base" jsonb NOT NULL,
	"base_version" integer NOT NULL,
	"reason" text NOT NULL,
	"proposed_by" uuid NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_brand_proposals_status" CHECK ("status" IN ('PENDING','APPROVED','DECLINED','WITHDRAWN','OUTDATED'))
);
--> statement-breakpoint
CREATE TABLE "studio"."fonts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"blob_id" uuid NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."creative_media" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"blob_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"uploaded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_creative_media_kind" CHECK ("kind" IN ('image','audio'))
);
--> statement-breakpoint
CREATE TABLE "studio"."templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"layouts" jsonb NOT NULL,
	"locks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_by" uuid,
	"published_at" timestamp with time zone,
	CONSTRAINT "studio_templates_status" CHECK ("status" IN ('draft','published','retired'))
);
--> statement-breakpoint
CREATE TABLE "studio"."designs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"template_ref" text,
	"title" text NOT NULL,
	"variants" jsonb NOT NULL,
	"copy" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"campaign" text,
	"request_id" uuid,
	"ai_used" text[] DEFAULT '{}'::text[] NOT NULL,
	"ai_touched" boolean DEFAULT false NOT NULL,
	"content_hash" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."design_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"design_id" uuid NOT NULL,
	"title" text NOT NULL,
	"variants" jsonb NOT NULL,
	"hash" text NOT NULL,
	"saved_by" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."design_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"design_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"body" text NOT NULL,
	"x" numeric(6, 2) NOT NULL,
	"y" numeric(6, 2) NOT NULL,
	"format" text NOT NULL,
	"page" integer DEFAULT 0 NOT NULL,
	"resolved" boolean DEFAULT false NOT NULL,
	"resolved_by" uuid,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_design_comments_body" CHECK (length("body") BETWEEN 1 AND 2000)
);
--> statement-breakpoint
CREATE TABLE "studio"."brand_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"subject_hash" text NOT NULL,
	"results" jsonb NOT NULL,
	"checked_by" uuid,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_brand_checks_kind" CHECK ("subject_kind" IN ('design','video'))
);
--> statement-breakpoint
CREATE TABLE "studio"."video_projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"doc" jsonb NOT NULL,
	"campaign" text,
	"request_id" uuid,
	"ai_used" text[] DEFAULT '{}'::text[] NOT NULL,
	"ai_touched" boolean DEFAULT false NOT NULL,
	"content_hash" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."video_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"doc" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "studio"."brand_kits" ADD CONSTRAINT "brand_kits_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."brand_proposals" ADD CONSTRAINT "brand_proposals_proposed_by_constituents_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."brand_proposals" ADD CONSTRAINT "brand_proposals_decided_by_constituents_id_fk" FOREIGN KEY ("decided_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."fonts" ADD CONSTRAINT "fonts_blob_id_blobs_id_fk" FOREIGN KEY ("blob_id") REFERENCES "studio"."blobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."fonts" ADD CONSTRAINT "fonts_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."creative_media" ADD CONSTRAINT "creative_media_blob_id_blobs_id_fk" FOREIGN KEY ("blob_id") REFERENCES "studio"."blobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."creative_media" ADD CONSTRAINT "creative_media_uploaded_by_constituents_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."templates" ADD CONSTRAINT "templates_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."templates" ADD CONSTRAINT "templates_published_by_constituents_id_fk" FOREIGN KEY ("published_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."designs" ADD CONSTRAINT "designs_owner_id_constituents_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."design_versions" ADD CONSTRAINT "design_versions_design_id_designs_id_fk" FOREIGN KEY ("design_id") REFERENCES "studio"."designs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."design_versions" ADD CONSTRAINT "design_versions_saved_by_constituents_id_fk" FOREIGN KEY ("saved_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."design_comments" ADD CONSTRAINT "design_comments_design_id_designs_id_fk" FOREIGN KEY ("design_id") REFERENCES "studio"."designs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."design_comments" ADD CONSTRAINT "design_comments_author_id_constituents_id_fk" FOREIGN KEY ("author_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."design_comments" ADD CONSTRAINT "design_comments_resolved_by_constituents_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."brand_checks" ADD CONSTRAINT "brand_checks_checked_by_constituents_id_fk" FOREIGN KEY ("checked_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."video_projects" ADD CONSTRAINT "video_projects_owner_id_constituents_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."video_templates" ADD CONSTRAINT "video_templates_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_brand_kits_version" ON "studio"."brand_kits" USING btree ("version");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_brand_kits_active" ON "studio"."brand_kits" USING btree ("active") WHERE "studio"."brand_kits"."active";--> statement-breakpoint
CREATE INDEX "idx_studio_brand_proposals_status" ON "studio"."brand_proposals" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_fonts_name" ON "studio"."fonts" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "idx_studio_templates_status" ON "studio"."templates" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_studio_designs_owner" ON "studio"."designs" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "idx_studio_designs_updated" ON "studio"."designs" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "idx_studio_designs_request" ON "studio"."designs" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "idx_studio_design_versions_design" ON "studio"."design_versions" USING btree ("design_id","at");--> statement-breakpoint
CREATE INDEX "idx_studio_design_comments_design" ON "studio"."design_comments" USING btree ("design_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_studio_brand_checks_subject" ON "studio"."brand_checks" USING btree ("subject_kind","subject_id","checked_at");--> statement-breakpoint
CREATE INDEX "idx_studio_video_projects_owner" ON "studio"."video_projects" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "idx_studio_video_projects_updated" ON "studio"."video_projects" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "idx_studio_video_projects_request" ON "studio"."video_projects" USING btree ("request_id");--> statement-breakpoint
-- YPF's own brand kit (from ypfafrica.org) is the first active version, so designs always have a kit to check against.
INSERT INTO "studio"."brand_kits" ("version", "colors", "fonts", "tone", "banned_terms", "active", "reason") VALUES (
	1,
	'[{"name":"YPF purple","hex":"#4c1f78"},{"name":"Deep purple","hex":"#2c0e4a"},{"name":"Orange","hex":"#ff7f0b"},{"name":"Teal","hex":"#005f56"},{"name":"Cream","hex":"#fff7ee"},{"name":"Ink","hex":"#1c1917"},{"name":"White","hex":"#ffffff"}]'::jsonb,
	'[{"role":"Headings","family":"Playfair Display"},{"role":"Text","family":"Inter"}]'::jsonb,
	'Warm, hopeful and specific. Lead with young people''s own words and real numbers. Say "young people", not "kids". Thank partners by their full name.',
	ARRAY['beneficiaries','poor children','helpless','kids','third world'],
	true,
	'YPF brand kit'
);
