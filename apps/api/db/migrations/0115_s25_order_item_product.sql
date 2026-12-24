-- S25-02a (Q-89, erd.md §2.4 / decision 91; CLAUDE.md invariants 1 and 9; tenant-data and
-- db-migration skills). Hand-written, no drizzle snapshot, only a journal entry.
-- customer_order_items can hold a retail product line: product_id (composite FK to products,
-- RESTRICT), quantity (1..999, only a product line may exceed 1) and cost_total_vnd (nullable, filled
-- by S25-03 at INSERT time, never updated). The per-kind shape CHECKs service_shape / package_shape of
-- 0106 are replaced by one customer_order_items_kind_shape; kind admits 'product'. Items stay
-- immutable: the new columns are INSERT-only grants, no UPDATE or DELETE is granted.
-- Safety: nullable columns and a constant default (no table rewrite); the CHECKs scan the (small)
-- table once inside the single migration transaction (no concurrent index build); the FK follows 0108 (SELECT revoked from
-- spa_migrator around validation because FORCE RLS hides rows from it, every product_id is NULL).
-- A line total unit_price_vnd * quantity is capped at int32 by the line_total_range CHECK; prices are
-- always capped by the API, so the bigint product cannot overflow.
-- Rollback (spa_migrator, one transaction, safe only while no product line exists): DROP INDEX
-- customer_order_items_product_idx; DROP CONSTRAINT customer_order_items_product_fk, _cost_total,
-- _line_total_range, _quantity, _kind_shape, _kind; DROP COLUMN cost_total_vnd, quantity, product_id
-- (drops their grants); restore the 0106 constraints: customer_order_items_kind CHECK (kind IN
-- ('service', 'package')), customer_order_items_service_shape CHECK ((kind = 'service') = (service_id
-- IS NOT NULL AND customer_package_id IS NULL)) and customer_order_items_package_shape CHECK ((kind =
-- 'package') = (customer_package_id IS NOT NULL AND service_id IS NULL)).
ALTER TABLE "customer_order_items" ADD COLUMN "product_id" uuid;
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD COLUMN "quantity" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD COLUMN "cost_total_vnd" bigint;
--> statement-breakpoint
ALTER TABLE "customer_order_items" DROP CONSTRAINT "customer_order_items_kind";
--> statement-breakpoint
ALTER TABLE "customer_order_items" DROP CONSTRAINT "customer_order_items_service_shape";
--> statement-breakpoint
ALTER TABLE "customer_order_items" DROP CONSTRAINT "customer_order_items_package_shape";
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_kind" CHECK ("kind" IN ('service', 'package', 'product'));
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_kind_shape" CHECK (num_nonnulls("service_id", "customer_package_id", "product_id") = 1 AND ("kind" = 'service') = ("service_id" IS NOT NULL) AND ("kind" = 'package') = ("customer_package_id" IS NOT NULL) AND ("kind" = 'product') = ("product_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_quantity" CHECK ("quantity" BETWEEN 1 AND 999 AND ("kind" = 'product' OR "quantity" = 1));
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_line_total_range" CHECK ("unit_price_vnd" * "quantity" <= 2147483647);
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_cost_total" CHECK ("cost_total_vnd" IS NULL OR ("kind" = 'product' AND "cost_total_vnd" >= 0));
--> statement-breakpoint
REVOKE SELECT ON TABLE "customer_order_items" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_product_fk" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products" ("tenant_id", "id") ON DELETE RESTRICT;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_order_items" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "customer_order_items_product_idx" ON "customer_order_items" USING btree ("tenant_id", "product_id") WHERE "product_id" IS NOT NULL;
--> statement-breakpoint
GRANT INSERT ("product_id", "quantity", "cost_total_vnd") ON TABLE "customer_order_items" TO spa_app;
