-- YPF Pulse: how old a backup may get before Pulse alerts. Empty = worked out from the real backup schedule; a number is a manual override.
ALTER TABLE "pulse"."heartbeats" ADD COLUMN "max_age_min" integer;--> statement-breakpoint
ALTER TABLE "pulse"."heartbeats" ADD CONSTRAINT "pulse_heartbeats_max_age" CHECK ("max_age_min" IS NULL OR "max_age_min" > 0);
