CREATE TABLE "fin"."approval_reminders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"sent_by" uuid NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fin"."notification_reads" (
	"constituent_id" uuid NOT NULL,
	"key" text NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_reads_constituent_id_key_pk" PRIMARY KEY("constituent_id","key")
);
--> statement-breakpoint
CREATE INDEX "approval_reminders_instance_idx" ON "fin"."approval_reminders" USING btree ("instance_id","sent_at");