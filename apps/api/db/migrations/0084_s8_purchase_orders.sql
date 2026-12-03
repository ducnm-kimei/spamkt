-- S8-05; CLAUDE.md invariants 1 and 9; erd.md §§2.4 and 17, decisions 54, 55 and 61.
-- Adds tenant-scoped purchase orders and lines, the insert-only stock_movements.purchase_order_line_id
-- link (composite FK on the same product and warehouse), and the inventory_alert notification kind.
-- Safe in the migrator's single transaction: two new empty tables, ordinary indexes, a nullable column
-- without default (no table rewrite, append_only trigger untouched), plain validated CHECKs (no row
-- can have source purchase_receipt yet: no writer exists), no enum, no concurrent index. The owner SELECT
-- on stock_movements is briefly revoked/restored while validating the new FK, to keep FORCE RLS fail-closed.
-- No platform, gateway or relay grants. refuse_truncate() on both new tables.
-- Rollback only while no order, no linked or purchase_receipt movement and no inventory_alert
-- notification/setting exists (the ledger is append-only, so after the first linked movement fix forward):
-- BEGIN;
-- ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind",
--   ADD CONSTRAINT "notifications_kind" CHECK ("kind" IN ('mention','assigned','queue','sla','appointment_pending','appointment_pending_overdue','appointment_assigned','appointment_proposal_failed','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused','campaign_ending','campaign_ended'));
-- ALTER TABLE "user_notification_settings" DROP CONSTRAINT "user_notification_settings_kinds_disabled",
--   ADD CONSTRAINT "user_notification_settings_kinds_disabled" CHECK ("kinds_disabled" <@ ARRAY['message','queue','mention','assigned','sla','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused','campaign_ending','campaign_ended']::text[]);
-- REVOKE INSERT ("purchase_order_line_id") ON TABLE "stock_movements" FROM spa_app;
-- DROP INDEX "stock_movements_purchase_order_line_idx";
-- ALTER TABLE "stock_movements" DROP CONSTRAINT "stock_movements_purchase_link_source",
--   DROP CONSTRAINT "stock_movements_purchase_receipt_link", DROP CONSTRAINT "stock_movements_purchase_order_line_fk",
--   DROP COLUMN "purchase_order_line_id";
-- DROP TABLE "purchase_order_lines"; DROP TABLE "purchase_orders";
-- COMMIT;
CREATE TABLE "purchase_orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"supplier_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"note" text,
	"created_by" uuid NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"closed_short" boolean DEFAULT false NOT NULL,
	"close_reason" text,
	"completed_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_orders_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "purchase_orders_id_warehouse_key" UNIQUE ("tenant_id", "id", "warehouse_id"),
	CONSTRAINT "purchase_orders_code_key" UNIQUE ("tenant_id", "code"),
	CONSTRAINT "purchase_orders_supplier_fk" FOREIGN KEY ("tenant_id", "supplier_id") REFERENCES "public"."suppliers" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "purchase_orders_warehouse_fk" FOREIGN KEY ("tenant_id", "warehouse_id") REFERENCES "public"."warehouses" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "purchase_orders_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "purchase_orders_approved_by_fk" FOREIGN KEY ("tenant_id", "approved_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "purchase_orders_cancelled_by_fk" FOREIGN KEY ("tenant_id", "cancelled_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "purchase_orders_code_length" CHECK (char_length("code") BETWEEN 1 AND 30),
	CONSTRAINT "purchase_orders_status" CHECK ("status" IN ('draft', 'approved', 'partially_received', 'completed', 'cancelled')),
	CONSTRAINT "purchase_orders_note_length" CHECK (char_length("note") <= 1000),
	CONSTRAINT "purchase_orders_approved_pair" CHECK (("approved_by" IS NULL) = ("approved_at" IS NULL)),
	CONSTRAINT "purchase_orders_approved_status" CHECK ("status" IN ('draft', 'cancelled') OR "approved_at" IS NOT NULL),
	CONSTRAINT "purchase_orders_cancel_reason_length" CHECK (char_length("cancel_reason") <= 500),
	CONSTRAINT "purchase_orders_cancelled_at_matches_status" CHECK (("status" = 'cancelled') = ("cancelled_at" IS NOT NULL)),
	CONSTRAINT "purchase_orders_cancelled_fields" CHECK ("cancelled_at" IS NULL OR ("cancelled_by" IS NOT NULL AND "cancel_reason" IS NOT NULL)),
	CONSTRAINT "purchase_orders_closed_short_rule" CHECK (NOT "closed_short" OR ("status" = 'completed' AND "close_reason" IS NOT NULL)),
	CONSTRAINT "purchase_orders_close_reason_length" CHECK (char_length("close_reason") <= 500),
	CONSTRAINT "purchase_orders_completed_at_matches_status" CHECK (("status" = 'completed') = ("completed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "purchase_orders_status_idx" ON "purchase_orders" USING btree ("tenant_id", "status", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "purchase_orders_warehouse_idx" ON "purchase_orders" USING btree ("tenant_id", "warehouse_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX "purchase_orders_supplier_idx" ON "purchase_orders" USING btree ("tenant_id", "supplier_id");
--> statement-breakpoint
ALTER TABLE "purchase_orders" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "purchase_orders" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "purchase_orders" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "purchase_orders" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "purchase_orders" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("note", "status", "approved_by", "approved_at", "cancelled_by", "cancelled_at", "cancel_reason", "closed_short", "close_reason", "completed_at", "version", "updated_at") ON TABLE "purchase_orders" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."purchase_orders" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "purchase_order_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"purchase_order_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"product_id" uuid NOT NULL,
	"ordered_unit" text NOT NULL,
	"ordered_unit_factor" numeric(14,6) NOT NULL,
	"ordered_entered_quantity" numeric(14,3) NOT NULL,
	"ordered_quantity" numeric(14,3) NOT NULL,
	"received_quantity" numeric(14,3) DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_order_lines_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "purchase_order_lines_id_product_warehouse_key" UNIQUE ("tenant_id", "id", "product_id", "warehouse_id"),
	CONSTRAINT "purchase_order_lines_line_no_key" UNIQUE ("tenant_id", "purchase_order_id", "line_no"),
	CONSTRAINT "purchase_order_lines_product_key" UNIQUE ("tenant_id", "purchase_order_id", "product_id"),
	CONSTRAINT "purchase_order_lines_order_fk" FOREIGN KEY ("tenant_id", "purchase_order_id", "warehouse_id") REFERENCES "public"."purchase_orders" ("tenant_id", "id", "warehouse_id") ON DELETE RESTRICT,
	CONSTRAINT "purchase_order_lines_product_fk" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "purchase_order_lines_line_no_range" CHECK ("line_no" BETWEEN 1 AND 100),
	CONSTRAINT "purchase_order_lines_ordered_unit_length" CHECK (char_length("ordered_unit") BETWEEN 1 AND 20),
	CONSTRAINT "purchase_order_lines_ordered_unit_factor_positive" CHECK ("ordered_unit_factor" > 0),
	CONSTRAINT "purchase_order_lines_ordered_entered_quantity_positive" CHECK ("ordered_entered_quantity" > 0),
	CONSTRAINT "purchase_order_lines_ordered_quantity_positive" CHECK ("ordered_quantity" > 0),
	CONSTRAINT "purchase_order_lines_received_quantity_range" CHECK ("received_quantity" >= 0 AND "received_quantity" <= "ordered_quantity")
);
--> statement-breakpoint
CREATE INDEX "purchase_order_lines_product_idx" ON "purchase_order_lines" USING btree ("tenant_id", "product_id");
--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "purchase_order_lines" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "purchase_order_lines" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "purchase_order_lines" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "purchase_order_lines" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("ordered_unit", "ordered_unit_factor", "ordered_entered_quantity", "ordered_quantity", "received_quantity", "updated_at") ON TABLE "purchase_order_lines" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."purchase_order_lines" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD COLUMN "purchase_order_line_id" uuid;
--> statement-breakpoint
REVOKE SELECT ON TABLE "stock_movements" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_purchase_order_line_fk" FOREIGN KEY ("tenant_id", "purchase_order_line_id", "product_id", "warehouse_id") REFERENCES "public"."purchase_order_lines" ("tenant_id", "id", "product_id", "warehouse_id") ON DELETE RESTRICT;
--> statement-breakpoint
GRANT SELECT ON TABLE "stock_movements" TO spa_migrator;
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_purchase_receipt_link" CHECK ("source" <> 'purchase_receipt' OR ("kind" = 'receipt' AND "purchase_order_line_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_purchase_link_source" CHECK ("purchase_order_line_id" IS NULL OR ("source" = 'purchase_receipt' AND "kind" = 'receipt'));
--> statement-breakpoint
CREATE INDEX "stock_movements_purchase_order_line_idx" ON "stock_movements" USING btree ("tenant_id", "purchase_order_line_id") WHERE "purchase_order_line_id" IS NOT NULL;
--> statement-breakpoint
GRANT INSERT ("purchase_order_line_id") ON TABLE "stock_movements" TO spa_app;
--> statement-breakpoint
ALTER TABLE "notifications"
  DROP CONSTRAINT "notifications_kind",
  ADD CONSTRAINT "notifications_kind" CHECK ("kind" IN ('mention','assigned','queue','sla','appointment_pending','appointment_pending_overdue','appointment_assigned','appointment_proposal_failed','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused','campaign_ending','campaign_ended','inventory_alert'));
--> statement-breakpoint
ALTER TABLE "user_notification_settings"
  DROP CONSTRAINT "user_notification_settings_kinds_disabled",
  ADD CONSTRAINT "user_notification_settings_kinds_disabled" CHECK ("kinds_disabled" <@ ARRAY['message','queue','mention','assigned','sla','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused','campaign_ending','campaign_ended','inventory_alert']::text[]);
