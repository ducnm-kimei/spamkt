-- S32-04 P1 (Q-99, decision V1; CLAUDE.md invariants 1, 8 and 11; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot (no Drizzle schema for vouchers), only a journal entry.
-- (a) vouchers: a tenant catalogue of prepaid vouchers (face value paid for by a smaller sale price,
--     optional validity in days). FORCE RLS, column grants for spa_app only; spa_gateway, spa_platform and
--     spa_relay get nothing. No DELETE (archive instead). A voucher is sold as an order line; the face
--     value is later granted to the customer ledger (S32-01), never counted as revenue (invariant 11).
-- (b) customer_order_items gains the voucher line: voucher_id (composite FK, RESTRICT) and the sale
--     snapshot voucher_name, face_value_vnd, valid_days, so a later price or archive of the voucher never
--     changes a sold line. kind admits 'voucher'; _kind and _kind_shape (0115) are replaced; quantity
--     stays 1 for every non-product line (0115 CHECK), and a voucher line costs at least 1 VND. The new
--     columns are INSERT-only grants: lines stay immutable (append_only trigger, no UPDATE, no DELETE).
-- (c) Guard voucher_archived_guard (SECURITY INVOKER, fixed search_path, error 23514, message = constraint
--     name): an archived voucher accepts only a restore (status active, archived_at NULL, content columns
--     unchanged).
-- Safety (single migration transaction): new empty table; four nullable columns without default (no
-- rewrite); the replaced CHECKs scan the small order-items table once and every existing row (service,
-- package, product; voucher columns NULL) passes the new shapes unchanged; no backfill, no enum value.
-- The owner's SELECT on customer_order_items is revoked around FK validation because FORCE RLS hides
-- rows from it (as 0108 and 0115; every voucher_id is NULL).
-- Rollback (spa_migrator, one transaction, safe only while no 'voucher' line exists): DROP INDEX
-- customer_order_items_voucher_idx; DROP CONSTRAINT customer_order_items_voucher_fk,
-- _voucher_snapshot, _voucher_price, _kind_shape, _kind; DROP COLUMN valid_days, face_value_vnd,
-- voucher_name, voucher_id (drops their grants); restore the 0115 constraints: customer_order_items_kind
-- CHECK (kind IN ('service', 'package', 'product')) and customer_order_items_kind_shape CHECK
-- (num_nonnulls(service_id, customer_package_id, product_id) = 1 AND (kind = 'service') = (service_id IS
-- NOT NULL) AND (kind = 'package') = (customer_package_id IS NOT NULL) AND (kind = 'product') =
-- (product_id IS NOT NULL)); DROP TABLE vouchers; DROP FUNCTION public.voucher_archived_guard().
CREATE TABLE "vouchers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"face_value_vnd" bigint NOT NULL,
	"sale_price_vnd" bigint NOT NULL,
	"valid_days" integer,
	"status" text DEFAULT 'active' NOT NULL,
	"archived_at" timestamp with time zone,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vouchers_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "vouchers_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "vouchers_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "vouchers_name_text" CHECK (char_length("name") BETWEEN 1 AND 120 AND "name" = btrim("name")),
	CONSTRAINT "vouchers_face_value_range" CHECK ("face_value_vnd" BETWEEN 1 AND 2147483647),
	CONSTRAINT "vouchers_sale_price_range" CHECK ("sale_price_vnd" BETWEEN 1 AND 2147483647),
	CONSTRAINT "vouchers_valid_days_range" CHECK ("valid_days" IS NULL OR "valid_days" BETWEEN 1 AND 3650),
	CONSTRAINT "vouchers_status" CHECK ("status" IN ('active', 'archived')),
	CONSTRAINT "vouchers_archived_pair" CHECK (("status" = 'archived') = ("archived_at" IS NOT NULL)),
	CONSTRAINT "vouchers_version_positive" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "vouchers_name_key" ON "vouchers" USING btree ("tenant_id", lower("name")) WHERE "status" = 'active';
--> statement-breakpoint
CREATE INDEX "vouchers_status_idx" ON "vouchers" USING btree ("tenant_id", "status", "sort_order");
--> statement-breakpoint
ALTER TABLE "vouchers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "vouchers" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "vouchers" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "vouchers" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "vouchers" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "name", "face_value_vnd", "sale_price_vnd", "valid_days", "sort_order", "created_by", "updated_by") ON TABLE "vouchers" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("name", "face_value_vnd", "sale_price_vnd", "valid_days", "status", "archived_at", "sort_order", "version", "updated_by", "updated_at") ON TABLE "vouchers" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."vouchers" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE FUNCTION public.voucher_archived_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
BEGIN
	IF OLD.status = 'archived' AND NOT (
		NEW.status = 'active' AND NEW.archived_at IS NULL
		AND NEW.name IS NOT DISTINCT FROM OLD.name
		AND NEW.face_value_vnd IS NOT DISTINCT FROM OLD.face_value_vnd
		AND NEW.sale_price_vnd IS NOT DISTINCT FROM OLD.sale_price_vnd
		AND NEW.valid_days IS NOT DISTINCT FROM OLD.valid_days
		AND NEW.sort_order IS NOT DISTINCT FROM OLD.sort_order
	) THEN
		RAISE EXCEPTION 'voucher_archived' USING ERRCODE = '23514', CONSTRAINT = 'voucher_archived';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.voucher_archived_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "archived_guard" BEFORE UPDATE ON "public"."vouchers" FOR EACH ROW EXECUTE FUNCTION public.voucher_archived_guard();
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD COLUMN "voucher_id" uuid;
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD COLUMN "voucher_name" text;
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD COLUMN "face_value_vnd" bigint;
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD COLUMN "valid_days" integer;
--> statement-breakpoint
ALTER TABLE "customer_order_items" DROP CONSTRAINT "customer_order_items_kind_shape";
--> statement-breakpoint
ALTER TABLE "customer_order_items" DROP CONSTRAINT "customer_order_items_kind";
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_kind" CHECK ("kind" IN ('service', 'package', 'product', 'voucher'));
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_kind_shape" CHECK (num_nonnulls("service_id", "customer_package_id", "product_id", "voucher_id") = 1 AND ("kind" = 'service') = ("service_id" IS NOT NULL) AND ("kind" = 'package') = ("customer_package_id" IS NOT NULL) AND ("kind" = 'product') = ("product_id" IS NOT NULL) AND ("kind" = 'voucher') = ("voucher_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_voucher_snapshot" CHECK (("kind" = 'voucher') = ("voucher_name" IS NOT NULL AND "face_value_vnd" IS NOT NULL) AND ("voucher_name" IS NULL OR char_length("voucher_name") BETWEEN 1 AND 120) AND ("face_value_vnd" IS NULL OR "face_value_vnd" BETWEEN 1 AND 2147483647) AND ("kind" = 'voucher' OR ("voucher_name" IS NULL AND "face_value_vnd" IS NULL AND "valid_days" IS NULL)) AND ("valid_days" IS NULL OR "valid_days" BETWEEN 1 AND 3650));
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_voucher_price" CHECK ("kind" <> 'voucher' OR "unit_price_vnd" >= 1);
--> statement-breakpoint
REVOKE SELECT ON TABLE "customer_order_items" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_voucher_fk" FOREIGN KEY ("tenant_id", "voucher_id") REFERENCES "public"."vouchers" ("tenant_id", "id") ON DELETE RESTRICT;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_order_items" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "customer_order_items_voucher_idx" ON "customer_order_items" USING btree ("tenant_id", "voucher_id") WHERE "voucher_id" IS NOT NULL;
--> statement-breakpoint
GRANT INSERT ("voucher_id", "voucher_name", "face_value_vnd", "valid_days") ON TABLE "customer_order_items" TO spa_app;
