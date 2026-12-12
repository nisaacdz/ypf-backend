-- YPF Studio: media library and consent.
-- Face regions are boxes only (no biometric data). Originals never change; edits are asset_versions rows.
-- studio.compute_consent_status mirrors modules/studio/domain/consent.ts (the service is the source of truth; a test keeps them equal).
CREATE TABLE "studio"."consent_people" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"display_name" text NOT NULL,
	"is_minor" boolean DEFAULT false NOT NULL,
	"guardian_name" text,
	"is_group_sheet" boolean DEFAULT false NOT NULL,
	"ums_member_id" uuid,
	"contact_encrypted" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_consent_people_minor_sheet" CHECK (NOT ("is_minor" AND "is_group_sheet"))
);
--> statement-breakpoint
CREATE TABLE "studio"."consents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"scopes" text[] NOT NULL,
	"valid_from" date NOT NULL,
	"valid_to" date NOT NULL,
	"method" text NOT NULL,
	"evidence_blob_id" uuid,
	"evidence_note" text,
	"witness" text,
	"recorded_by" uuid,
	"sign_sheet_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_by" uuid,
	"withdraw_reason" text,
	CONSTRAINT "studio_consents_scopes" CHECK (cardinality("scopes") > 0 AND "scopes" <@ ARRAY['internal','social','website','print','press']::text[]),
	CONSTRAINT "studio_consents_method" CHECK ("method" IN ('signed_form','verbal_witnessed','event_sheet')),
	CONSTRAINT "studio_consents_dates" CHECK ("valid_to" >= "valid_from"),
	CONSTRAINT "studio_consents_verbal_witness" CHECK ("method" <> 'verbal_witnessed' OR length(btrim(coalesce("witness", ''))) > 0),
	CONSTRAINT "studio_consents_withdrawn" CHECK ("withdrawn_at" IS NULL OR "withdraw_reason" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "studio"."drop_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" text NOT NULL,
	"token_encrypted" text NOT NULL,
	"event_id" uuid,
	"label" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "studio"."drop_uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"link_id" uuid NOT NULL,
	"uploader_name" text NOT NULL,
	"contact_encrypted" text,
	"consent_claim" text NOT NULL,
	"minors" boolean DEFAULT false NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"files" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."sign_sheets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" text NOT NULL,
	"token_encrypted" text NOT NULL,
	"event_id" uuid,
	"label" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"signed" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"blob_original" uuid NOT NULL,
	"blob_poster" uuid,
	"mime" text NOT NULL,
	"bytes" integer NOT NULL,
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"sha256" text NOT NULL,
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL,
	"place_text" text DEFAULT '' NOT NULL,
	"credit" text DEFAULT '' NOT NULL,
	"credit_person_id" uuid,
	"ums_event_id" uuid,
	"chapter_id" uuid,
	"project_id" uuid,
	"consent_status" text DEFAULT 'needs_consent' NOT NULL,
	"faces_checked" boolean DEFAULT false NOT NULL,
	"group_consent_person_id" uuid,
	"legacy_no_form" boolean DEFAULT false NOT NULL,
	"unreviewed" boolean DEFAULT false NOT NULL,
	"ai_touched" boolean DEFAULT false NOT NULL,
	"drop_upload_id" uuid,
	"archived_at" timestamp with time zone,
	"uploaded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_assets_kind" CHECK ("kind" IN ('photo','video','graphic')),
	CONSTRAINT "studio_assets_status" CHECK ("consent_status" IN ('clear','needs_blur','needs_consent','not_for_publication')),
	CONSTRAINT "studio_assets_size" CHECK ("bytes" > 0)
);
--> statement-breakpoint
CREATE TABLE "studio"."asset_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref_id" uuid NOT NULL,
	CONSTRAINT "uq_studio_asset_links" UNIQUE("asset_id","kind","ref_id"),
	CONSTRAINT "studio_asset_links_kind" CHECK ("kind" IN ('programme','project','chapter','campaign'))
);
--> statement-breakpoint
CREATE TABLE "studio"."asset_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"parent_version_id" uuid,
	"blob_id" uuid,
	"op_stack" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"label" text NOT NULL,
	"ai" text[] DEFAULT '{}'::text[] NOT NULL,
	"c2pa" boolean DEFAULT false NOT NULL,
	"scopes_cleared" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_studio_asset_versions_seq" UNIQUE("asset_id","seq")
);
--> statement-breakpoint
CREATE TABLE "studio"."asset_tags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"tag" text NOT NULL,
	"source" text DEFAULT 'person' NOT NULL,
	"confidence" integer DEFAULT 100 NOT NULL,
	CONSTRAINT "uq_studio_asset_tags" UNIQUE("asset_id","tag"),
	CONSTRAINT "studio_asset_tags_conf" CHECK ("confidence" BETWEEN 0 AND 100)
);
--> statement-breakpoint
CREATE TABLE "studio"."face_regions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"version_id" uuid,
	"box" jsonb NOT NULL,
	"possible_minor" boolean DEFAULT false NOT NULL,
	"source" text DEFAULT 'person' NOT NULL,
	"decision" text DEFAULT 'undecided' NOT NULL,
	"consent_person_id" uuid,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_face_regions_decision" CHECK ("decision" IN ('consented','blur','not_identifiable','undecided')),
	CONSTRAINT "studio_face_regions_person" CHECK (("decision" = 'consented') = ("consent_person_id" IS NOT NULL)),
	CONSTRAINT "studio_face_regions_decided" CHECK ("decision" = 'undecided' OR "decided_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "studio"."collections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"owner_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."collection_items" (
	"collection_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_items_collection_id_asset_id_pk" PRIMARY KEY("collection_id","asset_id")
);
--> statement-breakpoint
CREATE TABLE "studio"."asset_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"used_in_kind" text NOT NULL,
	"used_in_id" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	CONSTRAINT "uq_studio_asset_usage" UNIQUE("asset_id","used_in_kind","used_in_id"),
	CONSTRAINT "studio_asset_usage_kind" CHECK ("used_in_kind" IN ('design','video','post'))
);
--> statement-breakpoint
CREATE TABLE "studio"."attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"blob_id" uuid NOT NULL,
	"file_name" text NOT NULL,
	"uploaded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "studio"."consent_people" ADD CONSTRAINT "consent_people_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."consents" ADD CONSTRAINT "consents_person_id_consent_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "studio"."consent_people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."consents" ADD CONSTRAINT "consents_evidence_blob_id_blobs_id_fk" FOREIGN KEY ("evidence_blob_id") REFERENCES "studio"."blobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."consents" ADD CONSTRAINT "consents_recorded_by_constituents_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."consents" ADD CONSTRAINT "consents_withdrawn_by_constituents_id_fk" FOREIGN KEY ("withdrawn_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."drop_links" ADD CONSTRAINT "drop_links_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."drop_uploads" ADD CONSTRAINT "drop_uploads_link_id_drop_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "studio"."drop_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."sign_sheets" ADD CONSTRAINT "sign_sheets_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."assets" ADD CONSTRAINT "assets_blob_original_blobs_id_fk" FOREIGN KEY ("blob_original") REFERENCES "studio"."blobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."assets" ADD CONSTRAINT "assets_blob_poster_blobs_id_fk" FOREIGN KEY ("blob_poster") REFERENCES "studio"."blobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."assets" ADD CONSTRAINT "assets_credit_person_id_constituents_id_fk" FOREIGN KEY ("credit_person_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."assets" ADD CONSTRAINT "assets_group_consent_person_id_consent_people_id_fk" FOREIGN KEY ("group_consent_person_id") REFERENCES "studio"."consent_people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."assets" ADD CONSTRAINT "assets_drop_upload_id_drop_uploads_id_fk" FOREIGN KEY ("drop_upload_id") REFERENCES "studio"."drop_uploads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."assets" ADD CONSTRAINT "assets_uploaded_by_constituents_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."asset_links" ADD CONSTRAINT "asset_links_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "studio"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."asset_versions" ADD CONSTRAINT "asset_versions_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "studio"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."asset_versions" ADD CONSTRAINT "asset_versions_parent_version_id_asset_versions_id_fk" FOREIGN KEY ("parent_version_id") REFERENCES "studio"."asset_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."asset_versions" ADD CONSTRAINT "asset_versions_blob_id_blobs_id_fk" FOREIGN KEY ("blob_id") REFERENCES "studio"."blobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."asset_versions" ADD CONSTRAINT "asset_versions_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."asset_tags" ADD CONSTRAINT "asset_tags_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "studio"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."face_regions" ADD CONSTRAINT "face_regions_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "studio"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."face_regions" ADD CONSTRAINT "face_regions_version_id_asset_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "studio"."asset_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."face_regions" ADD CONSTRAINT "face_regions_consent_person_id_consent_people_id_fk" FOREIGN KEY ("consent_person_id") REFERENCES "studio"."consent_people"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."face_regions" ADD CONSTRAINT "face_regions_decided_by_constituents_id_fk" FOREIGN KEY ("decided_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."face_regions" ADD CONSTRAINT "face_regions_created_by_constituents_id_fk" FOREIGN KEY ("created_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."collections" ADD CONSTRAINT "collections_owner_id_constituents_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."collection_items" ADD CONSTRAINT "collection_items_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "studio"."collections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."collection_items" ADD CONSTRAINT "collection_items_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "studio"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."asset_usage" ADD CONSTRAINT "asset_usage_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "studio"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."attachments" ADD CONSTRAINT "attachments_blob_id_blobs_id_fk" FOREIGN KEY ("blob_id") REFERENCES "studio"."blobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."attachments" ADD CONSTRAINT "attachments_uploaded_by_constituents_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_studio_consent_people_name" ON "studio"."consent_people" USING btree ("display_name");--> statement-breakpoint
CREATE INDEX "idx_studio_consents_person" ON "studio"."consents" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "idx_studio_consents_valid_to" ON "studio"."consents" USING btree ("valid_to");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_drop_links_token" ON "studio"."drop_links" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "idx_studio_drop_uploads_link" ON "studio"."drop_uploads" USING btree ("link_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_sign_sheets_token" ON "studio"."sign_sheets" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_assets_sha" ON "studio"."assets" USING btree ("sha256");--> statement-breakpoint
CREATE INDEX "idx_studio_assets_created" ON "studio"."assets" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_studio_assets_event" ON "studio"."assets" USING btree ("ums_event_id");--> statement-breakpoint
CREATE INDEX "idx_studio_assets_chapter" ON "studio"."assets" USING btree ("chapter_id");--> statement-breakpoint
CREATE INDEX "idx_studio_assets_project" ON "studio"."assets" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_studio_assets_status" ON "studio"."assets" USING btree ("consent_status");--> statement-breakpoint
CREATE INDEX "idx_studio_asset_tags_tag" ON "studio"."asset_tags" USING btree ("tag");--> statement-breakpoint
CREATE INDEX "idx_studio_face_regions_asset" ON "studio"."face_regions" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "idx_studio_face_regions_person" ON "studio"."face_regions" USING btree ("consent_person_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_collections_name" ON "studio"."collections" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "idx_studio_collection_items_asset" ON "studio"."collection_items" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "idx_studio_attachments_uploader" ON "studio"."attachments" USING btree ("uploaded_by");--> statement-breakpoint
-- Does this person hold a current, not-withdrawn consent covering the use?
CREATE FUNCTION "studio"."person_covers"(p_person uuid, p_scope text) RETURNS boolean
LANGUAGE sql STABLE AS $$
	SELECT EXISTS (
		SELECT 1 FROM "studio"."consents" c
		WHERE c.person_id = p_person AND c.withdrawn_at IS NULL AND p_scope = ANY (c.scopes)
			AND c.valid_from <= (now() AT TIME ZONE 'UTC')::date AND c.valid_to >= (now() AT TIME ZONE 'UTC')::date
	);
$$;
--> statement-breakpoint
-- Consent status of an asset for one use: clear, needs_blur, needs_consent or not_for_publication.
-- Faces listed in p_blurred count as blurred (the derivative being published).
CREATE FUNCTION "studio"."compute_consent_status"(p_asset uuid, p_scope text, p_blurred uuid[] DEFAULT '{}') RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
	a "studio"."assets"%ROWTYPE;
	f record;
	worst integer := 0;
	sev integer;
BEGIN
	SELECT * INTO a FROM "studio"."assets" WHERE id = p_asset;
	IF NOT FOUND THEN RETURN 'not_for_publication'; END IF;
	IF a.kind = 'graphic' THEN RETURN 'clear'; END IF;
	IF a.group_consent_person_id IS NOT NULL AND NOT "studio"."person_covers"(a.group_consent_person_id, p_scope) THEN
		RETURN 'not_for_publication';
	END IF;
	IF NOT a.faces_checked AND a.group_consent_person_id IS NULL THEN
		RETURN CASE WHEN a.legacy_no_form THEN 'not_for_publication' ELSE 'needs_consent' END;
	END IF;
	FOR f IN
		SELECT r.id, r.decision, r.possible_minor, r.decided_by, r.consent_person_id,
			p.is_minor, p.is_group_sheet, p.guardian_name
		FROM "studio"."face_regions" r
		LEFT JOIN "studio"."consent_people" p ON p.id = r.consent_person_id
		WHERE r.asset_id = p_asset AND r.version_id IS NULL AND NOT (r.id = ANY (p_blurred))
	LOOP
		IF f.decision = 'not_identifiable' THEN
			sev := CASE WHEN f.possible_minor OR f.decided_by IS NULL THEN 2 ELSE 0 END;
		ELSIF f.decision = 'blur' THEN
			sev := 1;
		ELSIF f.decision = 'consented' THEN
			IF NOT "studio"."person_covers"(f.consent_person_id, p_scope) THEN sev := 3;
			ELSIF f.is_minor AND coalesce(btrim(f.guardian_name), '') = '' THEN sev := 2;
			ELSIF f.possible_minor AND f.is_group_sheet THEN sev := 2;
			ELSE sev := 0;
			END IF;
		ELSE
			sev := CASE WHEN a.legacy_no_form THEN 3 ELSE 2 END;
		END IF;
		IF sev > worst THEN worst := sev; END IF;
	END LOOP;
	RETURN CASE worst WHEN 0 THEN 'clear' WHEN 1 THEN 'needs_blur' WHEN 2 THEN 'needs_consent' ELSE 'not_for_publication' END;
END;
$$;
