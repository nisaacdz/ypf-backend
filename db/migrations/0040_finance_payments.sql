CREATE TABLE "fin"."payment_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"number" text,
	"rail" text NOT NULL,
	"source_account" text NOT NULL,
	"total" numeric(19, 4) NOT NULL,
	"count" integer NOT NULL,
	"batch_hash" text NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"created_by" uuid NOT NULL,
	"released_by" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"required_releasers" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	CONSTRAINT "payment_batches_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "fin"."payment_voucher_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"voucher_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"gross" numeric(19, 4) NOT NULL,
	"wht" numeric(19, 4) DEFAULT '0' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fin"."payment_vouchers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"number" text,
	"vendor_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"gross" numeric(19, 4) NOT NULL,
	"wht" numeric(19, 4) DEFAULT '0' NOT NULL,
	"net" numeric(19, 4) NOT NULL,
	"purpose" text NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"workflow_instance_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	CONSTRAINT "payment_vouchers_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "fin"."payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"voucher_id" uuid NOT NULL,
	"vendor_id" uuid NOT NULL,
	"payment_method_id" uuid,
	"amount" numeric(19, 4) NOT NULL,
	"currency" text NOT NULL,
	"rail" text NOT NULL,
	"provider_reference" text NOT NULL,
	"provider_transfer_code" text,
	"status" text DEFAULT 'QUEUED' NOT NULL,
	"hold_reason" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"manual_reference" text,
	"journal_entry_id" uuid,
	"sent_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_provider_reference_unique" UNIQUE("provider_reference")
);
--> statement-breakpoint
CREATE TABLE "fin"."payout_recipients" (
	"payment_method_id" uuid PRIMARY KEY NOT NULL,
	"recipient_code" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fin"."payment_batches" ADD CONSTRAINT "payment_batches_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."payment_voucher_items" ADD CONSTRAINT "payment_voucher_items_voucher_id_payment_vouchers_id_fk" FOREIGN KEY ("voucher_id") REFERENCES "fin"."payment_vouchers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."payment_voucher_items" ADD CONSTRAINT "payment_voucher_items_bill_id_bills_id_fk" FOREIGN KEY ("bill_id") REFERENCES "fin"."bills"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."payment_vouchers" ADD CONSTRAINT "payment_vouchers_entity_id_legal_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "core"."legal_entities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."payment_vouchers" ADD CONSTRAINT "payment_vouchers_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "fin"."vendors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."payments" ADD CONSTRAINT "payments_batch_id_payment_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "fin"."payment_batches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."payments" ADD CONSTRAINT "payments_voucher_id_payment_vouchers_id_fk" FOREIGN KEY ("voucher_id") REFERENCES "fin"."payment_vouchers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."payments" ADD CONSTRAINT "payments_payment_method_id_vendor_payment_methods_id_fk" FOREIGN KEY ("payment_method_id") REFERENCES "fin"."vendor_payment_methods"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fin"."payout_recipients" ADD CONSTRAINT "payout_recipients_payment_method_id_vendor_payment_methods_id_fk" FOREIGN KEY ("payment_method_id") REFERENCES "fin"."vendor_payment_methods"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_voucher_items_unique" ON "fin"."payment_voucher_items" USING btree ("voucher_id","bill_id");--> statement-breakpoint
CREATE INDEX "payment_vouchers_status_idx" ON "fin"."payment_vouchers" USING btree ("entity_id","status");--> statement-breakpoint
CREATE INDEX "payments_status_idx" ON "fin"."payments" USING btree ("status","sent_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_one_live_per_voucher" ON "fin"."payments" USING btree ("voucher_id") WHERE status IN ('QUEUED', 'SENT', 'SUCCESS');--> statement-breakpoint
ALTER TABLE "fin"."payment_vouchers" ADD CONSTRAINT "payment_vouchers_status_check" CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'IN_BATCH', 'PAID', 'REJECTED', 'CANCELLED'));
--> statement-breakpoint
ALTER TABLE "fin"."payment_vouchers" ADD CONSTRAINT "payment_vouchers_amounts_check" CHECK (gross > 0 AND wht >= 0 AND net > 0 AND net = gross - wht);
--> statement-breakpoint
ALTER TABLE "fin"."payment_voucher_items" ADD CONSTRAINT "payment_voucher_items_amounts_check" CHECK (gross > 0 AND wht >= 0 AND wht < gross);
--> statement-breakpoint
ALTER TABLE "fin"."payment_batches" ADD CONSTRAINT "payment_batches_status_check" CHECK (status IN ('OPEN', 'RELEASED', 'CANCELLED'));
--> statement-breakpoint
ALTER TABLE "fin"."payment_batches" ADD CONSTRAINT "payment_batches_rail_check" CHECK ((rail = 'PAYSTACK' AND source_account = 'PAYSTACK_BALANCE') OR (rail = 'MANUAL' AND source_account IN ('BANK', 'MOMO')));
--> statement-breakpoint
-- Segregation of duties in the database: whoever builds a batch can't release it.
ALTER TABLE "fin"."payment_batches" ADD CONSTRAINT "payment_batches_creator_not_releaser_check" CHECK (NOT (created_by = ANY (released_by)));
--> statement-breakpoint
ALTER TABLE "fin"."payment_batches" ADD CONSTRAINT "payment_batches_released_check" CHECK (status <> 'RELEASED' OR (cardinality(released_by) >= required_releasers AND released_at IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "fin"."payments" ADD CONSTRAINT "payments_status_check" CHECK (status IN ('QUEUED', 'HELD', 'SENT', 'SUCCESS', 'FAILED', 'REVERSED', 'CANCELLED'));
--> statement-breakpoint
ALTER TABLE "fin"."payments" ADD CONSTRAINT "payments_amount_check" CHECK (amount > 0);
--> statement-breakpoint
ALTER TABLE "fin"."payments" ADD CONSTRAINT "payments_success_check" CHECK (status NOT IN ('SUCCESS', 'REVERSED') OR (journal_entry_id IS NOT NULL AND completed_at IS NOT NULL AND (rail <> 'MANUAL' OR manual_reference IS NOT NULL)));
--> statement-breakpoint
-- Payments are never deleted or re-pointed, and finished ones don't change
-- (except a successful transfer the provider later reverses).
CREATE OR REPLACE FUNCTION fin.payments_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'APPEND_ONLY: payments cannot be deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.amount, NEW.voucher_id, NEW.batch_id, NEW.vendor_id, NEW.payment_method_id, NEW.provider_reference, NEW.rail, NEW.currency)
     IS DISTINCT FROM (OLD.amount, OLD.voucher_id, OLD.batch_id, OLD.vendor_id, OLD.payment_method_id, OLD.provider_reference, OLD.rail, OLD.currency) THEN
    RAISE EXCEPTION 'PAYMENT_IMMUTABLE: a payment''s amount, payee and reference never change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status IN ('HELD', 'FAILED', 'CANCELLED', 'REVERSED') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'PAYMENT_FINISHED: a % payment cannot change', lower(OLD.status) USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status = 'SUCCESS' AND NEW.status NOT IN ('SUCCESS', 'REVERSED') THEN
    RAISE EXCEPTION 'PAYMENT_FINISHED: a successful payment can only be reversed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payments_guard
BEFORE UPDATE OR DELETE ON fin.payments
FOR EACH ROW EXECUTE FUNCTION fin.payments_guard();
--> statement-breakpoint
CREATE TRIGGER payment_vouchers_no_delete
BEFORE DELETE ON fin.payment_vouchers
FOR EACH ROW EXECUTE FUNCTION core.block_mutation();
--> statement-breakpoint
CREATE TRIGGER payment_batches_no_delete
BEFORE DELETE ON fin.payment_batches
FOR EACH ROW EXECUTE FUNCTION core.block_mutation();
--> statement-breakpoint
-- Voucher items are fixed once the voucher leaves draft.
CREATE OR REPLACE FUNCTION fin.payment_voucher_items_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM fin.payment_vouchers WHERE id = COALESCE(NEW.voucher_id, OLD.voucher_id);
  IF st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'VOUCHER_LOCKED: items of a % payment voucher cannot be changed', lower(coalesce(st, 'missing')) USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$;
--> statement-breakpoint
CREATE TRIGGER payment_voucher_items_guard
BEFORE INSERT OR UPDATE OR DELETE ON fin.payment_voucher_items
FOR EACH ROW EXECUTE FUNCTION fin.payment_voucher_items_guard();
