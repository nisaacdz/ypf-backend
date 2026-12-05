CREATE TABLE "fin"."budget_virements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"budget_id" uuid NOT NULL,
	"from_line_id" uuid NOT NULL,
	"to_line_id" uuid NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"comment" text
);
--> statement-breakpoint
ALTER TABLE "fin"."funds" ADD COLUMN "donor" text;--> statement-breakpoint
ALTER TABLE "fin"."funds" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "fin"."funds" ADD COLUMN "pledged" numeric(19, 4);--> statement-breakpoint
ALTER TABLE "fin"."budget_virements" ADD CONSTRAINT "budget_virements_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."budget_virements" ADD CONSTRAINT "budget_virements_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "fin"."budgets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "budget_virements_budget_idx" ON "fin"."budget_virements" USING btree ("budget_id","requested_at");--> statement-breakpoint
ALTER TABLE "fin"."funds" ADD CONSTRAINT "funds_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "activities"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."budget_virements" ADD CONSTRAINT "budget_virements_status_check" CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED'));--> statement-breakpoint
ALTER TABLE "fin"."budget_virements" ADD CONSTRAINT "budget_virements_decider_check" CHECK ("decided_by" IS NULL OR "decided_by" <> "requested_by");--> statement-breakpoint
ALTER TABLE "fin"."budget_virements" ADD CONSTRAINT "budget_virements_lines_check" CHECK ("from_line_id" <> "to_line_id" AND "amount" > 0);
