-- YPF Studio: AI budget (monthly and personal limits, price history, usage), the monthly spend report sent to Finance,
-- and the assistant's conversations.
CREATE TABLE "studio"."ai_budgets" (
	"month" text PRIMARY KEY NOT NULL,
	"cap_ghs" numeric(12, 2) NOT NULL,
	"per_user_cap_ghs" numeric(12, 2) NOT NULL,
	"raised_by" uuid,
	"reason" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_ai_budgets_month" CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "studio_ai_budgets_caps" CHECK ("cap_ghs" >= 0 AND "per_user_cap_ghs" >= 0 AND "per_user_cap_ghs" <= "cap_ghs")
);
--> statement-breakpoint
CREATE TABLE "studio"."ai_person_limits" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"limit_ghs" numeric(12, 2) NOT NULL,
	"set_by" uuid,
	"reason" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_ai_person_limits_limit" CHECK ("limit_ghs" >= 0)
);
--> statement-breakpoint
CREATE TABLE "studio"."ai_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"feature_key" text NOT NULL,
	"units" numeric(12, 3) DEFAULT '1' NOT NULL,
	"cost_ghs" numeric(12, 2) NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"ref_kind" text,
	"ref_id" text,
	"month" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_ai_usage_cost" CHECK ("cost_ghs" >= 0 AND "units" > 0)
);
--> statement-breakpoint
CREATE TABLE "studio"."ai_prices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"feature_key" text NOT NULL,
	"unit" text NOT NULL,
	"price_ghs" numeric(12, 2) NOT NULL,
	"valid_from" timestamp with time zone DEFAULT now() NOT NULL,
	"set_by" uuid,
	"reason" text NOT NULL,
	CONSTRAINT "studio_ai_prices_price" CHECK ("price_ghs" >= 0)
);
--> statement-breakpoint
CREATE TABLE "studio"."ai_spend_reports" (
	"month" text PRIMARY KEY NOT NULL,
	"total_ghs" numeric(12, 2) NOT NULL,
	"uses" integer NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."ai_chats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"title" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studio"."ai_chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"role" text NOT NULL,
	"text" text NOT NULL,
	"cards" jsonb,
	"follow_ups" jsonb,
	"attachments" jsonb,
	"docs" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_ai_chat_messages_role" CHECK ("role" IN ('user', 'assistant'))
);
--> statement-breakpoint
CREATE TABLE "studio"."ai_chat_shares" (
	"chat_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"shared_by" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_chat_shares_chat_id_user_id_pk" PRIMARY KEY("chat_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "studio"."ai_budgets" ADD CONSTRAINT "ai_budgets_raised_by_constituents_id_fk" FOREIGN KEY ("raised_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."ai_person_limits" ADD CONSTRAINT "ai_person_limits_user_id_constituents_id_fk" FOREIGN KEY ("user_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."ai_person_limits" ADD CONSTRAINT "ai_person_limits_set_by_constituents_id_fk" FOREIGN KEY ("set_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."ai_usage" ADD CONSTRAINT "ai_usage_user_id_constituents_id_fk" FOREIGN KEY ("user_id") REFERENCES "core"."constituents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."ai_prices" ADD CONSTRAINT "ai_prices_set_by_constituents_id_fk" FOREIGN KEY ("set_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."ai_chats" ADD CONSTRAINT "ai_chats_owner_id_constituents_id_fk" FOREIGN KEY ("owner_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."ai_chat_messages" ADD CONSTRAINT "ai_chat_messages_chat_id_ai_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "studio"."ai_chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."ai_chat_shares" ADD CONSTRAINT "ai_chat_shares_chat_id_ai_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "studio"."ai_chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."ai_chat_shares" ADD CONSTRAINT "ai_chat_shares_user_id_constituents_id_fk" FOREIGN KEY ("user_id") REFERENCES "core"."constituents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio"."ai_chat_shares" ADD CONSTRAINT "ai_chat_shares_shared_by_constituents_id_fk" FOREIGN KEY ("shared_by") REFERENCES "core"."constituents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_studio_ai_usage_month" ON "studio"."ai_usage" USING btree ("month","user_id");--> statement-breakpoint
CREATE INDEX "idx_studio_ai_usage_at" ON "studio"."ai_usage" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_ai_prices_feature_from" ON "studio"."ai_prices" USING btree ("feature_key","valid_from");--> statement-breakpoint
CREATE INDEX "idx_studio_ai_chats_owner" ON "studio"."ai_chats" USING btree ("owner_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_studio_ai_chat_messages_seq" ON "studio"."ai_chat_messages" USING btree ("chat_id","seq");--> statement-breakpoint
CREATE INDEX "idx_studio_ai_chat_shares_user" ON "studio"."ai_chat_shares" USING btree ("user_id");
