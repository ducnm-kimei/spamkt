-- S33-03a (decision V11; CLAUDE.md invariants 1, 8 and 9; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot, only a journal entry.
-- New stock kind 'sale_return': goods a customer gave back go into the very lot they were sold from,
-- on a stock document linked to the customer order. One order has at most one 'sale_issue' document
-- (stock_documents_sale_order_key, unchanged) and any number of 'sale_return' documents.
-- (a) Four CHECKs are re-created under the same name with 'sale_return' added.
-- (b) stock_documents_sale_return_idx finds the return documents of an order.
-- (c) Guard stock_movements_sale_return_guard (SECURITY INVOKER, fixed search_path, error 23514,
--     message = constraint name) holds what a CHECK cannot: the line sits on a 'sale_return' document,
--     the order is still active, and per (warehouse, product, lot) no more comes back than the order's
--     sale took out, also under concurrency. A 'sale_return' line carries no cost
--     (stock_movements_receipt_lot_meta, unchanged): the lot keeps the cost it has.
-- Lock order: a caller that posts returns locks the customer_orders row before it writes the ledger, as
-- cancel does; the guard's own lock on that row is the second line of defence.
-- No new grant: spa_app already inserts these columns, and holds the UPDATE on customer_orders that the
-- row lock needs.
-- Safety (single migration transaction): every new CHECK accepts a superset of the old one, so all
-- existing rows stay valid; each table is scanned once, no rewrite, no backfill, no enum value.
-- Rollback (spa_migrator, one transaction, only while no 'sale_return' document or movement exists):
-- DROP TRIGGER sale_return_guard ON stock_movements; DROP FUNCTION
-- public.stock_movements_sale_return_guard(); DROP INDEX stock_documents_sale_return_idx; then DROP and
-- re-ADD stock_documents_kind (from 0081), stock_documents_sale_order_rule (from 0116),
-- stock_movements_kind and stock_movements_quantity_sign (from 0082).
ALTER TABLE "stock_documents" DROP CONSTRAINT "stock_documents_kind";
--> statement-breakpoint
ALTER TABLE "stock_documents" ADD CONSTRAINT "stock_documents_kind" CHECK ("kind" IN ('receipt', 'sale_issue', 'sale_return', 'consumption', 'transfer', 'stocktake', 'disposal', 'reversal'));
--> statement-breakpoint
ALTER TABLE "stock_documents" DROP CONSTRAINT "stock_documents_sale_order_rule";
--> statement-breakpoint
ALTER TABLE "stock_documents" ADD CONSTRAINT "stock_documents_sale_order_rule" CHECK (("kind" IN ('sale_issue', 'sale_return')) = ("customer_order_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "stock_movements" DROP CONSTRAINT "stock_movements_kind";
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_kind" CHECK ("kind" IN ('receipt', 'sale_issue', 'sale_return', 'consumption', 'transfer_out', 'transfer_in', 'stocktake', 'disposal', 'reversal'));
--> statement-breakpoint
ALTER TABLE "stock_movements" DROP CONSTRAINT "stock_movements_quantity_sign";
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_quantity_sign" CHECK ("quantity" <> 0 AND CASE WHEN "kind" IN ('receipt', 'transfer_in', 'sale_return') THEN "quantity" > 0 WHEN "kind" IN ('sale_issue', 'consumption', 'transfer_out', 'disposal') THEN "quantity" < 0 ELSE true END);
--> statement-breakpoint
CREATE INDEX "stock_documents_sale_return_idx" ON "stock_documents" USING btree ("tenant_id", "customer_order_id") WHERE "kind" = 'sale_return';
--> statement-breakpoint
CREATE FUNCTION public.stock_movements_sale_return_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	return_order_id uuid;
	order_status text;
	issued numeric;
	back numeric;
BEGIN
	SELECT d.customer_order_id INTO return_order_id FROM public.stock_documents AS d
		WHERE d.tenant_id = NEW.tenant_id AND d.id = NEW.document_id AND d.kind = 'sale_return';
	IF return_order_id IS NULL THEN
		RAISE EXCEPTION 'stock_movements_sale_return_document' USING ERRCODE = '23514', CONSTRAINT = 'stock_movements_sale_return_document';
	END IF;
	-- Serializes the returns of one order, and a return with a cancel.
	SELECT o.status INTO order_status FROM public.customer_orders AS o
		WHERE o.tenant_id = NEW.tenant_id AND o.id = return_order_id FOR NO KEY UPDATE;
	IF order_status IS DISTINCT FROM 'active' THEN
		RAISE EXCEPTION 'stock_movements_sale_return_order_active' USING ERRCODE = '23514', CONSTRAINT = 'stock_movements_sale_return_order_active';
	END IF;
	-- Statements of their own, after the lock: their snapshots see the returns a concurrent transaction
	-- committed while this one waited.
	SELECT coalesce(-sum(m.quantity), 0) INTO issued
		FROM public.stock_documents AS d
		JOIN public.stock_movements AS m ON m.tenant_id = d.tenant_id AND m.document_id = d.id
		WHERE d.tenant_id = NEW.tenant_id AND d.customer_order_id = return_order_id AND d.kind = 'sale_issue'
			AND m.kind = 'sale_issue' AND m.warehouse_id = NEW.warehouse_id
			AND m.product_id = NEW.product_id AND m.lot_code = NEW.lot_code;
	SELECT coalesce(sum(m.quantity), 0) INTO back
		FROM public.stock_documents AS d
		JOIN public.stock_movements AS m ON m.tenant_id = d.tenant_id AND m.document_id = d.id
		WHERE d.tenant_id = NEW.tenant_id AND d.customer_order_id = return_order_id AND d.kind = 'sale_return'
			AND m.kind = 'sale_return' AND m.warehouse_id = NEW.warehouse_id
			AND m.product_id = NEW.product_id AND m.lot_code = NEW.lot_code;
	IF back > issued THEN
		RAISE EXCEPTION 'stock_movements_sale_return_exceeded' USING ERRCODE = '23514', CONSTRAINT = 'stock_movements_sale_return_exceeded';
	END IF;
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.stock_movements_sale_return_guard() FROM PUBLIC;
--> statement-breakpoint
-- AFTER, not BEFORE: the sum must see every row of the statement, NEW included.
CREATE TRIGGER "sale_return_guard" AFTER INSERT ON "public"."stock_movements" FOR EACH ROW WHEN (NEW."kind" = 'sale_return') EXECUTE FUNCTION public.stock_movements_sale_return_guard();
