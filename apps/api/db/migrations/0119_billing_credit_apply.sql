-- Billing UX fix (2026-12-20, erd.md §20 / decision 92; CLAUDE.md invariants 1, 8, 9; tenant-data
-- and db-migration skills). Hand-written, no drizzle snapshot, only a journal entry: no column,
-- permission or table changes.
-- customer_payments can record a `credit` entry: a non-cash application of the customer's existing
-- unused credit to one active order (method `credit`). It is append-only like every ledger row and
-- never changes cash-basis revenue or the customer's net balance; it only allocates credit to an
-- order. Credit rows need an order, method `credit`, no reversal link and no reason; payments and
-- reversals keep the three cash methods. A credit row cannot be reversed (cancel the order releases
-- its allocation; the reverse route still accepts only `payment` rows).
-- Safety: replaces CHECK constraints on the small ledger inside the single migration transaction;
-- every existing row passes the new shapes unchanged. Rollback (spa_migrator, one transaction, only
-- while no `credit` rows exist): restore customer_payments_method to cash/transfer/card,
-- customer_payments_kind to payment/reversal, customer_payments_payment_shape and
-- customer_payments_reversal_shape from 0106, and drop customer_payments_credit_shape.
ALTER TABLE "customer_payments" DROP CONSTRAINT "customer_payments_method";
--> statement-breakpoint
ALTER TABLE "customer_payments" DROP CONSTRAINT "customer_payments_kind";
--> statement-breakpoint
ALTER TABLE "customer_payments" DROP CONSTRAINT "customer_payments_payment_shape";
--> statement-breakpoint
ALTER TABLE "customer_payments" DROP CONSTRAINT "customer_payments_reversal_shape";
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_method" CHECK ("method" IN ('cash', 'transfer', 'card', 'credit'));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_kind" CHECK ("kind" IN ('payment', 'reversal', 'credit'));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_payment_shape" CHECK (("kind" = 'payment') = ("method" <> 'credit' AND "reverses_payment_id" IS NULL AND "reason" IS NULL));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_reversal_shape" CHECK (("kind" = 'reversal') = ("method" <> 'credit' AND "reverses_payment_id" IS NOT NULL AND "reason" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_credit_shape" CHECK (("kind" = 'credit') = ("method" = 'credit' AND "order_id" IS NOT NULL AND "reverses_payment_id" IS NULL AND "reason" IS NULL));
