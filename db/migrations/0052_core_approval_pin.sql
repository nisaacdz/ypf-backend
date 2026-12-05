CREATE TABLE "core"."approval_pins" (
	"constituent_id" uuid PRIMARY KEY NOT NULL,
	"pin_hash_enc" text NOT NULL,
	"length" integer NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "core"."auth_sessions" ADD COLUMN "approval_pin_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."approval_pins" ADD CONSTRAINT "approval_pins_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."approval_pins" ADD CONSTRAINT "approval_pins_length_check" CHECK ("length" IN (4, 6));
