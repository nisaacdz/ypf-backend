ALTER TABLE "hr"."courses" ADD COLUMN "link" text;--> statement-breakpoint
ALTER TABLE "hr"."courses" ADD COLUMN "content" text DEFAULT '' NOT NULL;