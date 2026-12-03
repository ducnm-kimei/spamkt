-- S8-04c; CLAUDE.md invariants 1 and 9; erd.md §2.4, decision 54.
-- Stock balances are a ledger projection maintained atomically by movement-only SECURITY DEFINER triggers.
-- stock_movements_prepare validates app.tenant_id; apply runs only after prepare and remains under FORCE RLS.
-- New tenant tables and ordinary indexes; no concurrent index or enum change in the migrator's single transaction.
-- Rollback before dependent migrations: DROP TRIGGER apply ON stock_movements; DROP TRIGGER prepare ON stock_movements;
-- DROP INDEX stock_movements_stocktake_key; DROP FUNCTION stock_movements_apply(); DROP FUNCTION stock_movements_prepare();
-- DROP TABLE stock_balances; DROP TABLE stock_lots.
CREATE TABLE "stock_lots" (
	"tenant_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"lot_code" text NOT NULL,
	"expiry_date" date,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "stock_lots_pkey" PRIMARY KEY("tenant_id", "product_id", "lot_code"),
	CONSTRAINT "stock_lots_product_fk" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products"("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_lots_lot_code_nonempty" CHECK ("lot_code" <> '')
);
--> statement-breakpoint
CREATE INDEX "stock_lots_expiry_idx" ON "stock_lots" USING btree ("tenant_id", "expiry_date") WHERE "expiry_date" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "stock_lots" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stock_lots" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "stock_lots" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "stock_lots" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "stock_lots" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."stock_lots" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "stock_balances" (
	"tenant_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"lot_code" text NOT NULL,
	"quantity" numeric(14,3) NOT NULL,
	"last_movement_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_balances_pkey" PRIMARY KEY("tenant_id", "warehouse_id", "product_id", "lot_code"),
	CONSTRAINT "stock_balances_warehouse_fk" FOREIGN KEY ("tenant_id", "warehouse_id") REFERENCES "public"."warehouses"("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_balances_product_fk" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products"("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_balances_quantity_nonneg" CHECK ("quantity" >= 0)
);
--> statement-breakpoint
CREATE INDEX "stock_balances_product_idx" ON "stock_balances" USING btree ("tenant_id", "product_id");
--> statement-breakpoint
ALTER TABLE "stock_balances" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stock_balances" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "stock_balances" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "stock_balances" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "stock_balances" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."stock_balances" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE UNIQUE INDEX "stock_movements_stocktake_key" ON "public"."stock_movements"
	USING btree ("tenant_id", "document_id", "warehouse_id", "product_id", "lot_code")
	WHERE "kind" = 'stocktake';
--> statement-breakpoint
CREATE FUNCTION "public"."stock_movements_prepare"() RETURNS trigger
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	ctx uuid;
	cur numeric(14,3);
	inserted_rows integer;
	lot_expiry date;
BEGIN
	ctx := nullif(current_setting('app.tenant_id', true), '')::uuid;
	IF ctx IS NULL OR NEW."tenant_id" IS DISTINCT FROM ctx THEN
		RAISE EXCEPTION 'stock movement outside tenant context' USING ERRCODE = '42501';
	END IF;
	IF NEW."kind" IS DISTINCT FROM 'stocktake' THEN
		RETURN NEW;
	END IF;
	-- Let the ledger CHECK report a NULL counted_quantity before arithmetic can assign NULL to quantity.
	IF NEW."counted_quantity" IS NULL THEN
		RETURN NEW;
	END IF;
	-- Let the relation's NOT NULL constraints handle missing required inputs without preparing state.
	IF NEW."id" IS NULL OR NEW."document_id" IS NULL OR NEW."line_no" IS NULL OR
	   NEW."warehouse_id" IS NULL OR NEW."product_id" IS NULL OR NEW."source" IS NULL OR
	   NEW."lot_code" IS NULL OR NEW."entered_unit" IS NULL OR NEW."entered_quantity" IS NULL OR
	   NEW."unit_factor" IS NULL THEN
		RETURN NEW;
	END IF;
	-- A zero-delta row is suppressed by this trigger, so reproduce its stock_movements checks here.
	IF NEW."line_no" NOT BETWEEN 1 AND 200 THEN
		RAISE EXCEPTION 'stock movement line number invalid' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_line_no_range';
	END IF;
	IF NEW."source" NOT IN ('manual', 'auto_deduct', 'auto_retry', 'purchase_receipt') THEN
		RAISE EXCEPTION 'stock movement source invalid' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_source';
	END IF;
	IF NEW."counted_quantity" < 0 THEN
		RAISE EXCEPTION 'stocktake count must be nonnegative' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_counted_nonneg';
	END IF;
	IF char_length(NEW."lot_code") > 40 THEN
		RAISE EXCEPTION 'stock movement lot code too long' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_lot_code_length';
	END IF;
	IF NEW."expiry_date" IS NOT NULL AND NEW."lot_code" = '' THEN
		RAISE EXCEPTION 'stock movement expiry requires a lot' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_expiry_needs_lot';
	END IF;
	IF char_length(NEW."entered_unit") NOT BETWEEN 1 AND 20 THEN
		RAISE EXCEPTION 'stock movement entered unit invalid' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_entered_unit_length';
	END IF;
	IF NEW."unit_factor" <= 0 THEN
		RAISE EXCEPTION 'stock movement unit factor invalid' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_unit_factor_positive';
	END IF;
	IF NEW."reverses_movement_id" IS NOT NULL THEN
		RAISE EXCEPTION 'stocktake cannot reverse a movement' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_reversal_rule';
	END IF;
	IF NEW."source" IN ('auto_deduct', 'auto_retry') THEN
		RAISE EXCEPTION 'automatic movement must be consumption' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_auto_source';
	END IF;
	IF (NEW."pending_issue_id" IS NOT NULL) IS DISTINCT FROM (NEW."source" = 'auto_retry') THEN
		RAISE EXCEPTION 'pending issue requires auto retry' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_movements_pending_issue_source';
	END IF;
	PERFORM 1 FROM public.stock_documents
	 WHERE tenant_id = NEW."tenant_id" AND id = NEW."document_id";
	IF NOT FOUND THEN
		RAISE EXCEPTION 'stock document does not exist' USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'stock_movements_document_fk';
	END IF;
	PERFORM 1 FROM public.warehouses
	 WHERE tenant_id = NEW."tenant_id" AND id = NEW."warehouse_id";
	IF NOT FOUND THEN
		RAISE EXCEPTION 'stock warehouse does not exist' USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'stock_movements_warehouse_fk';
	END IF;
	PERFORM 1 FROM public.products
	 WHERE tenant_id = NEW."tenant_id" AND id = NEW."product_id";
	IF NOT FOUND THEN
		RAISE EXCEPTION 'stock product does not exist' USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'stock_movements_product_fk';
	END IF;
	IF NEW."pending_issue_id" IS NOT NULL THEN
		PERFORM 1 FROM public.stock_pending_issues
		 WHERE tenant_id = NEW."tenant_id" AND id = NEW."pending_issue_id";
		IF NOT FOUND THEN
			RAISE EXCEPTION 'pending stock issue does not exist' USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'stock_movements_pending_issue_fk';
		END IF;
	END IF;
	IF NEW."created_by" IS NOT NULL THEN
		PERFORM 1 FROM public.users
		 WHERE tenant_id = NEW."tenant_id" AND id = NEW."created_by";
		IF NOT FOUND THEN
			RAISE EXCEPTION 'stock movement creator does not exist' USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'stock_movements_created_by_fk';
		END IF;
	END IF;
	-- Trigger names fire alphabetically, so lock the product before preparing any stocktake keys.
	PERFORM 1 FROM public.products
	 WHERE tenant_id = NEW."tenant_id" AND id = NEW."product_id" FOR SHARE;
	INSERT INTO public.stock_balances (tenant_id, warehouse_id, product_id, lot_code, quantity)
	VALUES (NEW."tenant_id", NEW."warehouse_id", NEW."product_id", NEW."lot_code", 0)
	ON CONFLICT (tenant_id, warehouse_id, product_id, lot_code) DO NOTHING;
	GET DIAGNOSTICS inserted_rows = ROW_COUNT;
	SELECT quantity INTO cur FROM public.stock_balances
	 WHERE tenant_id = NEW."tenant_id" AND warehouse_id = NEW."warehouse_id"
	   AND product_id = NEW."product_id" AND lot_code = NEW."lot_code" FOR UPDATE;
	NEW."quantity" := NEW."counted_quantity" - cur;
	IF NEW."quantity" = 0 THEN
		IF inserted_rows = 1 THEN
			DELETE FROM public.stock_balances
			 WHERE tenant_id = NEW."tenant_id" AND warehouse_id = NEW."warehouse_id"
			   AND product_id = NEW."product_id" AND lot_code = NEW."lot_code"
			   AND quantity = 0 AND last_movement_id IS NULL;
		END IF;
		RETURN NULL;
	END IF;
	IF NEW."lot_code" <> '' THEN
		INSERT INTO public.stock_lots (tenant_id, product_id, lot_code, expiry_date)
		VALUES (NEW."tenant_id", NEW."product_id", NEW."lot_code", NEW."expiry_date")
		ON CONFLICT DO NOTHING;
		SELECT expiry_date INTO lot_expiry FROM public.stock_lots
		 WHERE tenant_id = NEW."tenant_id" AND product_id = NEW."product_id" AND lot_code = NEW."lot_code";
		IF lot_expiry IS DISTINCT FROM NEW."expiry_date" THEN
			RAISE EXCEPTION 'lot expiry mismatch' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_lots_expiry_match';
		END IF;
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."stock_movements_prepare"() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "public"."stock_movements_apply"() RETURNS trigger
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	lot_expiry date;
BEGIN
	IF NEW."quantity" > 0 THEN
		INSERT INTO public.stock_balances (tenant_id, warehouse_id, product_id, lot_code, quantity, last_movement_id, updated_at)
		VALUES (NEW."tenant_id", NEW."warehouse_id", NEW."product_id", NEW."lot_code", NEW."quantity", NEW."id", now())
		ON CONFLICT (tenant_id, warehouse_id, product_id, lot_code) DO UPDATE
		SET quantity = stock_balances.quantity + EXCLUDED.quantity,
		    last_movement_id = EXCLUDED.last_movement_id, updated_at = EXCLUDED.updated_at;
	ELSE
		UPDATE public.stock_balances
		   SET quantity = quantity + NEW."quantity", last_movement_id = NEW."id", updated_at = now()
		 WHERE tenant_id = NEW."tenant_id" AND warehouse_id = NEW."warehouse_id"
		   AND product_id = NEW."product_id" AND lot_code = NEW."lot_code"
		   AND quantity + NEW."quantity" >= 0;
		IF NOT FOUND THEN
			RAISE EXCEPTION 'insufficient stock' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_balances_quantity_nonneg', DETAIL = 'line_no=' || NEW."line_no";
		END IF;
	END IF;
	IF NEW."lot_code" <> '' THEN
		IF NEW."quantity" > 0 THEN
			INSERT INTO public.stock_lots (tenant_id, product_id, lot_code, expiry_date)
			VALUES (NEW."tenant_id", NEW."product_id", NEW."lot_code", NEW."expiry_date")
			ON CONFLICT DO NOTHING;
		END IF;
		SELECT expiry_date INTO lot_expiry FROM public.stock_lots
		 WHERE tenant_id = NEW."tenant_id" AND product_id = NEW."product_id" AND lot_code = NEW."lot_code";
		IF NOT FOUND THEN
			RAISE EXCEPTION 'insufficient stock' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_balances_quantity_nonneg', DETAIL = 'line_no=' || NEW."line_no";
		END IF;
		IF lot_expiry IS DISTINCT FROM NEW."expiry_date" THEN
			RAISE EXCEPTION 'lot expiry mismatch' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_lots_expiry_match';
		END IF;
	END IF;
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."stock_movements_apply"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "prepare" BEFORE INSERT ON "public"."stock_movements" FOR EACH ROW EXECUTE FUNCTION "public"."stock_movements_prepare"();
--> statement-breakpoint
CREATE TRIGGER "apply" AFTER INSERT ON "public"."stock_movements" FOR EACH ROW EXECUTE FUNCTION "public"."stock_movements_apply"();
