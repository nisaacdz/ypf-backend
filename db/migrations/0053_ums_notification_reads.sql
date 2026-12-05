CREATE TABLE "app"."notification_reads" (
	"constituent_id" uuid NOT NULL,
	"key" text NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_reads_constituent_id_key_pk" PRIMARY KEY("constituent_id","key")
);
--> statement-breakpoint
ALTER TABLE "app"."notification_reads" ADD CONSTRAINT "notification_reads_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;