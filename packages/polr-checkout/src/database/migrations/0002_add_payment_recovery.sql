ALTER TABLE "polr_order" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "polr_order" ADD COLUMN "request_hash" text;--> statement-breakpoint
ALTER TABLE "polr_order" ADD COLUMN "dispatch" text;--> statement-breakpoint
ALTER TABLE "polr_order" ADD COLUMN "provider_options" jsonb;--> statement-breakpoint
ALTER TABLE "polr_order" ADD COLUMN "status_url" text;--> statement-breakpoint
ALTER TABLE "polr_order" ADD COLUMN "cancelled_at" timestamp;--> statement-breakpoint
ALTER TABLE "polr_order" ADD COLUMN "cancel_reason" text;--> statement-breakpoint
ALTER TABLE "polr_order" ADD COLUMN "paid_hook_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "polr_order" ADD COLUMN "refund_hook_id" text;--> statement-breakpoint
ALTER TABLE "polr_refund" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "polr_refund" ADD COLUMN "requested_amount" text;--> statement-breakpoint
ALTER TABLE "polr_refund" ADD COLUMN "dispatch" text;--> statement-breakpoint
ALTER TABLE "polr_refund" ADD COLUMN "status_url" text;--> statement-breakpoint
ALTER TABLE "polr_refund" ADD CONSTRAINT "polr_refund_order_id_polr_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."polr_order"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "polr_order_request_idx" ON "polr_order" USING btree ("provider_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "polr_refund_request_idx" ON "polr_refund" USING btree ("order_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "polr_refund_pending_local_idx" ON "polr_refund" USING btree ("order_id") WHERE "polr_refund"."status" = 'pending' and "polr_refund"."idempotency_key" is not null;--> statement-breakpoint
ALTER TABLE "polr_order" ADD CONSTRAINT "polr_order_amounts" CHECK ("polr_order"."amount" > 0 and "polr_order"."subtotal" > 0 and "polr_order"."refunded_amount" between 0 and "polr_order"."amount");--> statement-breakpoint
ALTER TABLE "polr_refund" ADD CONSTRAINT "polr_refund_amount" CHECK ("polr_refund"."amount" > 0);
--> statement-breakpoint
UPDATE polr_order SET cancelled_at = updated_at, cancel_reason = error WHERE status = 'cancelled';
--> statement-breakpoint
UPDATE polr_order SET provider_transaction_id = NULL
WHERE status = 'failed' AND provider_transaction_id = '0' AND paid_at IS NULL
  AND error = 'Przelewy24 reported no payment';
--> statement-breakpoint
UPDATE polr_order SET status = 'returned'
WHERE status = 'failed' AND paid_at IS NULL AND error = 'Przelewy24 reported returned payment';
--> statement-breakpoint
-- 0.0.7 recorded exceptions from refund submission as rejections, even on a lost response.
UPDATE polr_refund SET status = 'pending'
WHERE status = 'rejected' AND provider_data ? 'error';
--> statement-breakpoint
UPDATE polr_refund SET dispatch = 'legacy:' || id
WHERE status = 'pending' AND id ~ '^rfn_[0-9A-Za-z]{24}$';
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM polr_order o
    LEFT JOIN (SELECT order_id, sum(amount) AS total FROM polr_refund WHERE status = 'completed' GROUP BY order_id) r ON r.order_id = o.id
    WHERE o.refunded_amount <> coalesce(r.total, 0)
      OR (o.status IN ('paid','refunded','partially_refunded')) <> (o.paid_at IS NOT NULL)
      OR (o.status = 'refunded') <> (o.refunded_amount = o.amount)
      OR (o.status = 'partially_refunded') <> (o.refunded_amount BETWEEN 1 AND o.amount - 1)
  ) OR EXISTS (
    SELECT 1 FROM polr_refund r JOIN polr_order o ON o.id = r.order_id
    WHERE r.currency <> o.currency OR r.provider_id <> o.provider_id
      OR (r.status IN ('pending','completed') AND o.paid_at IS NULL)
  ) THEN
    RAISE EXCEPTION 'Reconcile historical order and refund balances before upgrading POLR Checkout';
  END IF;
END $$;
