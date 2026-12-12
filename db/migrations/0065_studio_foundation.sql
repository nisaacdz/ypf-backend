CREATE SCHEMA "studio";
--> statement-breakpoint
-- Files (photos, video, consent evidence, exports) live in Postgres, so they back up and restore with everything else
-- and need no paid storage. Access is always checked through the row that owns the file, never by the file id alone.
CREATE TABLE "studio"."blobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sha256" text NOT NULL,
	"mime" text NOT NULL,
	"bytes" integer NOT NULL,
	"data" bytea NOT NULL,
	"uploaded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_blobs_bytes" CHECK ("bytes" > 0 AND "bytes" = octet_length("data"))
);
--> statement-breakpoint
ALTER TABLE "studio"."blobs" ADD CONSTRAINT "blobs_uploaded_by_constituents_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_studio_blobs_sha" ON "studio"."blobs" USING btree ("sha256");
