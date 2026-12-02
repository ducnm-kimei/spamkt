-- S8-04b; CLAUDE.md invariants 1, 8 and 9; erd.md §§2.4 and 17, decisions 54-58.
-- Adds tenant-scoped append-only stock ledger lines, deferred transfer pairing and the base-unit guard.
-- Safe in the migrator's single transaction: new empty table, ordinary indexes and invoker triggers.
-- Rollback before dependent migrations: BEGIN; DROP TRIGGER base_unit_guard ON products;
-- DROP FUNCTION products_base_unit_guard(); DROP TABLE stock_movements;
-- DROP FUNCTION stock_transfer_pair_check(); COMMIT.
CREATE TABLE "stock_movements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"quantity" numeric(14,3) NOT NULL,
	"counted_quantity" numeric(14,3),
	"lot_code" text DEFAULT '' NOT NULL,
	"expiry_date" date,
	"entered_unit" text NOT NULL,
	"entered_quantity" numeric(14,3) NOT NULL,
	"unit_factor" numeric(14,6) NOT NULL,
	"appointment_id" uuid,
	"pending_issue_id" uuid,
	"reverses_movement_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "stock_movements_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "stock_movements_document_line_key" UNIQUE ("tenant_id", "document_id", "line_no", "kind"),
	CONSTRAINT "stock_movements_document_fk" FOREIGN KEY ("tenant_id", "document_id") REFERENCES "public"."stock_documents" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_movements_warehouse_fk" FOREIGN KEY ("tenant_id", "warehouse_id") REFERENCES "public"."warehouses" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_movements_product_fk" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_movements_pending_issue_fk" FOREIGN KEY ("tenant_id", "pending_issue_id") REFERENCES "public"."stock_pending_issues" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_movements_reverses_fk" FOREIGN KEY ("tenant_id", "reverses_movement_id") REFERENCES "public"."stock_movements" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_movements_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_movements_line_no_range" CHECK ("line_no" BETWEEN 1 AND 200),
	CONSTRAINT "stock_movements_kind" CHECK ("kind" IN ('receipt', 'sale_issue', 'consumption', 'transfer_out', 'transfer_in', 'stocktake', 'disposal', 'reversal')),
	CONSTRAINT "stock_movements_source" CHECK ("source" IN ('manual', 'auto_deduct', 'auto_retry', 'purchase_receipt')),
	CONSTRAINT "stock_movements_quantity_sign" CHECK ("quantity" <> 0 AND CASE WHEN "kind" IN ('receipt', 'transfer_in') THEN "quantity" > 0 WHEN "kind" IN ('sale_issue', 'consumption', 'transfer_out', 'disposal') THEN "quantity" < 0 ELSE true END),
	CONSTRAINT "stock_movements_counted_rule" CHECK (("kind" = 'stocktake') = ("counted_quantity" IS NOT NULL)),
	CONSTRAINT "stock_movements_counted_nonneg" CHECK ("counted_quantity" >= 0),
	CONSTRAINT "stock_movements_lot_code_length" CHECK (char_length("lot_code") <= 40),
	CONSTRAINT "stock_movements_expiry_needs_lot" CHECK ("expiry_date" IS NULL OR "lot_code" <> ''),
	CONSTRAINT "stock_movements_entered_unit_length" CHECK (char_length("entered_unit") BETWEEN 1 AND 20),
	CONSTRAINT "stock_movements_unit_factor_positive" CHECK ("unit_factor" > 0),
	CONSTRAINT "stock_movements_reversal_rule" CHECK (("kind" = 'reversal') = ("reverses_movement_id" IS NOT NULL)),
	CONSTRAINT "stock_movements_auto_source" CHECK ("source" NOT IN ('auto_deduct', 'auto_retry') OR ("kind" = 'consumption' AND "appointment_id" IS NOT NULL)),
	CONSTRAINT "stock_movements_pending_issue_source" CHECK ("pending_issue_id" IS NULL OR "source" = 'auto_retry')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "auto_deduct_key" ON "stock_movements" USING btree ("tenant_id", "appointment_id", "product_id", "lot_code") WHERE "source" = 'auto_deduct';
--> statement-breakpoint
CREATE UNIQUE INDEX "retry_key" ON "stock_movements" USING btree ("tenant_id", "pending_issue_id", "lot_code") WHERE "pending_issue_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "reverses_key" ON "stock_movements" USING btree ("tenant_id", "reverses_movement_id") WHERE "reverses_movement_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "warehouse_idx" ON "stock_movements" USING btree ("tenant_id", "warehouse_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "product_idx" ON "stock_movements" USING btree ("tenant_id", "product_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "kind_idx" ON "stock_movements" USING btree ("tenant_id", "kind", "created_at" DESC);
--> statement-breakpoint
ALTER TABLE "stock_movements" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stock_movements" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "stock_movements" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "stock_movements" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "stock_movements" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("appointment_id", "counted_quantity", "created_by", "document_id", "entered_quantity", "entered_unit", "expiry_date", "id", "kind", "line_no", "lot_code", "pending_issue_id", "product_id", "quantity", "reverses_movement_id", "source", "tenant_id", "unit_factor", "warehouse_id") ON TABLE "stock_movements" TO spa_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "stock_movements" FROM spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."stock_movements" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."stock_movements" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE FUNCTION "public"."stock_transfer_pair_check"() RETURNS trigger
	LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	line_count integer;
	out_count integer;
	in_count integer;
	line_quantity numeric;
	product_count integer;
	lot_count integer;
	expiry_count integer;
BEGIN
	SELECT count(*), count(*) FILTER (WHERE "kind" = 'transfer_out'),
	       count(*) FILTER (WHERE "kind" = 'transfer_in'), coalesce(sum("quantity"), 0),
	       count(DISTINCT "product_id"), count(DISTINCT "lot_code"),
	       count(DISTINCT coalesce("expiry_date", 'infinity'::date))
	  INTO line_count, out_count, in_count, line_quantity, product_count, lot_count, expiry_count
	  FROM "public"."stock_movements"
	 WHERE "tenant_id" = NEW."tenant_id" AND "document_id" = NEW."document_id"
	   AND "line_no" = NEW."line_no" AND "kind" IN ('transfer_out', 'transfer_in');
	IF line_count <> 2 OR out_count <> 1 OR in_count <> 1 OR line_quantity <> 0 OR
	   product_count <> 1 OR lot_count <> 1 OR expiry_count <> 1 THEN
		RAISE EXCEPTION 'transfer pair invalid' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_transfer_pair';
	END IF;
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."stock_transfer_pair_check"() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "transfer_pair" AFTER INSERT ON "public"."stock_movements" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW."kind" IN ('transfer_out', 'transfer_in')) EXECUTE FUNCTION "public"."stock_transfer_pair_check"();
--> statement-breakpoint
CREATE FUNCTION "public"."products_base_unit_guard"() RETURNS trigger
	LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	IF EXISTS (
		SELECT 1 FROM "public"."stock_movements"
		 WHERE "tenant_id" = NEW."tenant_id" AND "product_id" = NEW."id"
	) THEN
		RAISE EXCEPTION 'base unit locked' USING ERRCODE = 'check_violation', CONSTRAINT = 'products_base_unit_locked';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."products_base_unit_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "base_unit_guard" BEFORE UPDATE OF "base_unit" ON "public"."products" FOR EACH ROW WHEN (OLD."base_unit" IS DISTINCT FROM NEW."base_unit") EXECUTE FUNCTION "public"."products_base_unit_guard"();
