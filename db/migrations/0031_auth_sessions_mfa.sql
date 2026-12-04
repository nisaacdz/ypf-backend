CREATE TABLE "core"."auth_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"constituent_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"max_expires_at" timestamp with time zone NOT NULL,
	"mfa_verified_at" timestamp with time zone,
	"mfa_method" text,
	"ip" text,
	"user_agent" text,
	"revoked_at" timestamp with time zone,
	"revoke_reason" text
);
--> statement-breakpoint
CREATE TABLE "core"."mfa_attempt_state" (
	"constituent_id" uuid PRIMARY KEY NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "core"."mfa_factors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"constituent_id" uuid NOT NULL,
	"type" text NOT NULL,
	"label" text NOT NULL,
	"secret_enc" text NOT NULL,
	"last_used_step" bigint,
	"confirmed_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "core"."mfa_recovery_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"constituent_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "core"."auth_sessions" ADD CONSTRAINT "auth_sessions_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."mfa_attempt_state" ADD CONSTRAINT "mfa_attempt_state_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."mfa_factors" ADD CONSTRAINT "mfa_factors_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "core"."mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_codes_constituent_id_constituents_id_fk" FOREIGN KEY ("constituent_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_sessions_constituent_idx" ON "core"."auth_sessions" USING btree ("constituent_id") WHERE revoked_at IS NULL;--> statement-breakpoint
CREATE INDEX "auth_sessions_expires_idx" ON "core"."auth_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "mfa_factors_constituent_idx" ON "core"."mfa_factors" USING btree ("constituent_id") WHERE disabled_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "mfa_recovery_codes_hash_unique" ON "core"."mfa_recovery_codes" USING btree ("constituent_id","code_hash");--> statement-breakpoint
ALTER TABLE "core"."mfa_factors" ADD CONSTRAINT "mfa_factors_type_check" CHECK (type IN ('TOTP'));
--> statement-breakpoint
ALTER TABLE "core"."auth_sessions" ADD CONSTRAINT "auth_sessions_mfa_method_check" CHECK (mfa_method IS NULL OR mfa_method IN ('TOTP', 'RECOVERY_CODE'));
--> statement-breakpoint
ALTER TABLE "core"."auth_sessions" ADD CONSTRAINT "auth_sessions_expiry_check" CHECK (expires_at <= max_expires_at + interval '1 second');
