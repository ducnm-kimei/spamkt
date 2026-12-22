-- S32-01: grant balance rows in the customer ledger (owner decisions V1, V12; CLAUDE.md invariants
-- 1, 8; tenant-data and db-migration skills). Hand-written, no drizzle snapshot, only a journal entry.
-- customer_payments gains `grant` (balance given to a customer, not money collected) and
-- `grant_close` (that grant ends: `expired` or `voided`), both method `grant`. A `credit` row may name
-- the grant it spends (grant_id). Only an expiry may have no actor (the system closes it). The ledger
-- stays append-only; spa_app gets INSERT on the new columns only, no UPDATE or DELETE.
-- Safety: replaces CHECK constraints and adds nullable columns, two FKs, indexes and an invoker-rights
-- guard on the small ledger inside the single migration transaction. Every existing row (all new
-- columns NULL, actor set, payments/reversals/credits as before) passes the new shapes unchanged; no
-- backfill. The owner's SELECT is revoked and restored around FK validation, as in 0108.
-- Rollback (spa_migrator, one transaction, only while no `grant`/`grant_close` row exists and no row
-- has grant_id): DROP TRIGGER "ledger_guard" and the guard function; DROP the five new columns (their
-- FKs, indexes and CHECKs go with them); SET actor_user_id NOT NULL; restore the method, kind and
-- payment/reversal/credit shape CHECKs from 0119 and drop customer_payments_actor_required.
ALTER TABLE "customer_payments" DROP CONSTRAINT "customer_payments_method";
--> statement-breakpoint
ALTER TABLE "customer_payments" DROP CONSTRAINT "customer_payments_kind";
--> statement-breakpoint
ALTER TABLE "customer_payments" DROP CONSTRAINT "customer_payments_payment_shape";
--> statement-breakpoint
ALTER TABLE "customer_payments" DROP CONSTRAINT "customer_payments_reversal_shape";
--> statement-breakpoint
ALTER TABLE "customer_payments" DROP CONSTRAINT "customer_payments_credit_shape";
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD COLUMN "grant_source" text;
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD COLUMN "expires_on" date;
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD COLUMN "grant_id" uuid;
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD COLUMN "order_item_id" uuid;
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD COLUMN "close_reason" text;
--> statement-breakpoint
ALTER TABLE "customer_payments" ALTER COLUMN "actor_user_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_method" CHECK ("method" IN ('cash', 'transfer', 'card', 'credit', 'grant'));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_kind" CHECK ("kind" IN ('payment', 'reversal', 'credit', 'grant', 'grant_close'));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_grant_source" CHECK ("grant_source" IN ('voucher', 'session_conversion', 'service_return', 'product_return', 'adjustment'));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_close_reason" CHECK ("close_reason" IN ('expired', 'voided'));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_payment_shape" CHECK (("kind" = 'payment') = ("method" IN ('cash', 'transfer', 'card') AND "reverses_payment_id" IS NULL AND "reason" IS NULL AND "grant_source" IS NULL AND "expires_on" IS NULL AND "grant_id" IS NULL AND "order_item_id" IS NULL AND "close_reason" IS NULL));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_reversal_shape" CHECK (("kind" = 'reversal') = ("method" IN ('cash', 'transfer', 'card') AND "reverses_payment_id" IS NOT NULL AND "reason" IS NOT NULL AND "grant_source" IS NULL AND "expires_on" IS NULL AND "grant_id" IS NULL AND "order_item_id" IS NULL AND "close_reason" IS NULL));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_credit_shape" CHECK (("kind" = 'credit') = ("method" = 'credit' AND "order_id" IS NOT NULL AND "reverses_payment_id" IS NULL AND "reason" IS NULL AND "grant_source" IS NULL AND "expires_on" IS NULL AND "order_item_id" IS NULL AND "close_reason" IS NULL));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_grant_shape" CHECK (("kind" = 'grant') = ("method" = 'grant' AND "order_id" IS NULL AND "reverses_payment_id" IS NULL AND "reason" IS NOT NULL AND "grant_source" IS NOT NULL AND "grant_id" IS NULL AND (("grant_source" IS NOT DISTINCT FROM 'voucher') = ("order_item_id" IS NOT NULL)) AND "close_reason" IS NULL));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_grant_close_shape" CHECK (("kind" = 'grant_close') = ("method" = 'grant' AND "order_id" IS NULL AND "reverses_payment_id" IS NULL AND "grant_source" IS NULL AND "expires_on" IS NULL AND "order_item_id" IS NULL AND "grant_id" IS NOT NULL AND "close_reason" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_actor_required" CHECK ("actor_user_id" IS NOT NULL OR ("kind" = 'grant_close' AND "close_reason" IS NOT DISTINCT FROM 'expired'));
--> statement-breakpoint
REVOKE SELECT ON TABLE "customer_payments" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_grant_fk" FOREIGN KEY ("tenant_id", "grant_id") REFERENCES "public"."customer_payments" ("tenant_id", "id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_order_item_fk" FOREIGN KEY ("tenant_id", "order_item_id") REFERENCES "public"."customer_order_items" ("tenant_id", "id") ON DELETE RESTRICT;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_payments" TO spa_migrator;
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_payments_grant_close_key" ON "customer_payments" USING btree ("tenant_id", "grant_id") WHERE "kind" = 'grant_close';
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_payments_grant_item_key" ON "customer_payments" USING btree ("tenant_id", "order_item_id") WHERE "order_item_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "customer_payments_grant_idx" ON "customer_payments" USING btree ("tenant_id", "grant_id") WHERE "grant_id" IS NOT NULL;
--> statement-breakpoint
GRANT INSERT ("grant_source", "expires_on", "grant_id", "order_item_id", "close_reason") ON TABLE "customer_payments" TO spa_app;
--> statement-breakpoint
-- Cross-row rules a CHECK cannot express. "Same customer" means the same merge lineage (merged
-- customers are flattened onto the survivor, 0044). The trigger is AFTER INSERT so every row of the
-- statement exists when it reads: a BEFORE trigger cannot see the row itself or a later one. The FK
-- triggers ("RI_...") sort before "ledger_guard", so a missing target still fails as 23503; anything
-- the guard cannot read after that (hidden by RLS) is refused.
CREATE FUNCTION public.customer_payment_ledger_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
	owner_id uuid;
	target_kind text;
	target_owner uuid;
BEGIN
	SELECT coalesce(c.merged_into_id, c.id) INTO owner_id FROM public.customers AS c
		WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.customer_id;
	IF NEW.grant_id IS NOT NULL THEN
		SELECT p.kind, coalesce(c.merged_into_id, c.id) INTO target_kind, target_owner
			FROM public.customer_payments AS p
			JOIN public.customers AS c ON c.tenant_id = p.tenant_id AND c.id = p.customer_id
			WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.grant_id;
		IF target_kind IS DISTINCT FROM 'grant' THEN
			RAISE EXCEPTION 'customer_payments_grant_target' USING ERRCODE = '23514', CONSTRAINT = 'customer_payments_grant_target';
		END IF;
		IF owner_id IS NULL OR target_owner IS DISTINCT FROM owner_id THEN
			RAISE EXCEPTION 'customer_payments_grant_lineage' USING ERRCODE = '23514', CONSTRAINT = 'customer_payments_grant_lineage';
		END IF;
	END IF;
	IF NEW.order_item_id IS NOT NULL THEN
		SELECT coalesce(c.merged_into_id, c.id) INTO target_owner
			FROM public.customer_order_items AS i
			JOIN public.customer_orders AS o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
			JOIN public.customers AS c ON c.tenant_id = o.tenant_id AND c.id = o.customer_id
			WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.order_item_id;
		IF owner_id IS NULL OR target_owner IS DISTINCT FROM owner_id THEN
			RAISE EXCEPTION 'customer_payments_order_item_lineage' USING ERRCODE = '23514', CONSTRAINT = 'customer_payments_order_item_lineage';
		END IF;
	END IF;
	-- Only a collected payment can be reversed; a grant ends through grant_close.
	IF NEW.kind = 'reversal' AND NOT EXISTS (SELECT FROM public.customer_payments AS p
		WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.reverses_payment_id AND p.kind = 'payment') THEN
		RAISE EXCEPTION 'customer_payments_reversal_target' USING ERRCODE = '23514', CONSTRAINT = 'customer_payments_reversal_target';
	END IF;
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.customer_payment_ledger_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "ledger_guard" AFTER INSERT ON "public"."customer_payments" FOR EACH ROW EXECUTE FUNCTION public.customer_payment_ledger_guard();
