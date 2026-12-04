CREATE TABLE "polr_provider_account" (
	"provider_id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	CONSTRAINT "polr_provider_account_account_id_unique" UNIQUE("account_id")
);
--> statement-breakpoint
DROP INDEX "polr_order_provider_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "polr_order_provider_idx" ON "polr_order" ("provider_id", "provider_transaction_id");--> statement-breakpoint
DROP INDEX "polr_refund_request_idx";--> statement-breakpoint
ALTER TABLE "polr_order" ADD COLUMN "provider_returned_at" timestamp;--> statement-breakpoint
CREATE INDEX "polr_order_page_idx" ON "polr_order" USING btree ("provider_id","created_at","id");--> statement-breakpoint
CREATE INDEX "polr_refund_page_idx" ON "polr_refund" USING btree ("provider_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "polr_refund_request_idx" ON "polr_refund" USING btree ("provider_id","idempotency_key");--> statement-breakpoint
ALTER TABLE "polr_order" ADD CONSTRAINT "polr_order_status" CHECK ("polr_order"."status" in ('pending','paid','failed','returned','cancelled','expired','partially_refunded','refunded'));--> statement-breakpoint
ALTER TABLE "polr_refund" ADD CONSTRAINT "polr_refund_status" CHECK ("polr_refund"."status" in ('pending','completed','rejected'));
--> statement-breakpoint
UPDATE polr_order SET provider_returned_at = updated_at WHERE status = 'returned';
