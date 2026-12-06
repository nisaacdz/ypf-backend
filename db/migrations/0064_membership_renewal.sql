CREATE TABLE "core"."member_renewals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid NOT NULL,
	"from_valid_until" timestamp with time zone NOT NULL,
	"to_valid_until" timestamp with time zone NOT NULL,
	"renewed_by" uuid,
	"renewed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "core"."members" ADD COLUMN "valid_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."members" ADD COLUMN "renewal_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."member_renewals" ADD CONSTRAINT "member_renewals_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "core"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."member_renewals" ADD CONSTRAINT "member_renewals_renewed_by_constituents_id_fk" FOREIGN KEY ("renewed_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_member_renewals_member" ON "core"."member_renewals" USING btree ("member_id","renewed_at");--> statement-breakpoint
-- Existing memberships keep the date their card already shows: one year from joining.
UPDATE "core"."members" SET "valid_until" = "started_at" + interval '1 year' WHERE "valid_until" IS NULL;
