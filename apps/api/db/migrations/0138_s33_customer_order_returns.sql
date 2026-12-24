-- S33-02a (decision V11; CLAUDE.md invariants 1, 8 and 11; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot (no Drizzle schema for customer_order_returns), only a journal entry.
-- (a) customer_order_returns: the append-only ledger of what a customer gave back, one row per returned
--     order line (a product, or a single service). value_vnd is the exchange value of the whole row,
--     granted to the customer balance (grant_id, a customer_payments `grant` row; never money paid out,
--     never revenue); 0 means no grant. handling says where returned goods went and is NULL for a service.
--     The order itself stays immutable: this ledger is the source of truth for "already returned".
-- (b) FORCE RLS, column grants for spa_app only (created_at is server-stamped); no UPDATE, no DELETE, no
--     TRUNCATE. spa_gateway, spa_platform and spa_relay get nothing.
-- (c) Guard customer_order_return_guard (SECURITY INVOKER, fixed search_path, error 23514, message =
--     constraint name) holds the cross-row rules, including "never more than was bought" under concurrency.
-- Safety (single migration transaction): one new empty table whose foreign keys are part of CREATE TABLE,
-- so no existing row is scanned or rewritten; no backfill, no enum value.
-- Rollback (spa_migrator, one transaction, only while the table is empty): DROP TABLE
-- customer_order_returns; DROP FUNCTION public.customer_order_return_guard().
CREATE TABLE "customer_order_returns" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"order_item_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"value_vnd" bigint NOT NULL,
	"handling" text,
	"grant_id" uuid,
	"reason" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"line_no" integer NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "customer_order_returns_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "customer_order_returns_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_order_returns_item_fk" FOREIGN KEY ("tenant_id", "order_item_id") REFERENCES "public"."customer_order_items" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_order_returns_grant_fk" FOREIGN KEY ("tenant_id", "grant_id") REFERENCES "public"."customer_payments" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_order_returns_actor_user_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_order_returns_quantity_range" CHECK ("quantity" BETWEEN 1 AND 999),
	CONSTRAINT "customer_order_returns_value_range" CHECK ("value_vnd" BETWEEN 0 AND 2147483647),
	CONSTRAINT "customer_order_returns_handling" CHECK ("handling" IN ('restock', 'discard')),
	CONSTRAINT "customer_order_returns_grant_pair" CHECK (("value_vnd" > 0) = ("grant_id" IS NOT NULL)),
	CONSTRAINT "customer_order_returns_reason_text" CHECK (char_length("reason") <= 300 AND btrim("reason") <> ''),
	CONSTRAINT "customer_order_returns_idempotency_key_length" CHECK (char_length("idempotency_key") BETWEEN 1 AND 100),
	CONSTRAINT "customer_order_returns_request_hash_length" CHECK (char_length("request_hash") BETWEEN 1 AND 100),
	CONSTRAINT "customer_order_returns_line_no_positive" CHECK ("line_no" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_order_returns_request_key" ON "customer_order_returns" USING btree ("tenant_id", "actor_user_id", "idempotency_key", "line_no");
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_order_returns_grant_key" ON "customer_order_returns" USING btree ("tenant_id", "grant_id") WHERE "grant_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "customer_order_returns_item_idx" ON "customer_order_returns" USING btree ("tenant_id", "order_item_id");
--> statement-breakpoint
CREATE INDEX "customer_order_returns_branch_idx" ON "customer_order_returns" USING btree ("tenant_id", "branch_id", "created_at");
--> statement-breakpoint
ALTER TABLE "customer_order_returns" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_order_returns" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_order_returns" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_order_returns" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_order_returns" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "branch_id", "order_item_id", "quantity", "value_vnd", "handling", "grant_id", "reason", "idempotency_key", "request_hash", "line_no", "actor_user_id") ON TABLE "customer_order_returns" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."customer_order_returns" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_order_returns" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
-- Cross-row rules a CHECK cannot express. The trigger is AFTER INSERT so the sum sees every row of the
-- statement, NEW included. The FK triggers ("RI_...") sort before "return_guard", so a missing target
-- still fails as 23503; anything the guard cannot read after that (hidden by RLS) is refused.
CREATE FUNCTION public.customer_order_return_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
	item_kind text;
	bought integer;
	item_order uuid;
	order_status text;
	returned bigint;
	order_owner uuid;
	grant_kind text;
	source text;
	grant_amount bigint;
	grant_owner uuid;
BEGIN
	SELECT i.kind, i.quantity, i.order_id INTO item_kind, bought, item_order
		FROM public.customer_order_items AS i
		WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.order_item_id;
	-- Serializes the returns of one order, and a return with a cancel (FOR UPDATE).
	SELECT o.status INTO order_status FROM public.customer_orders AS o
		WHERE o.tenant_id = NEW.tenant_id AND o.id = item_order FOR NO KEY UPDATE;
	IF order_status IS DISTINCT FROM 'active' THEN
		RAISE EXCEPTION 'customer_order_returns_order_active' USING ERRCODE = '23514', CONSTRAINT = 'customer_order_returns_order_active';
	END IF;
	IF item_kind IS NULL OR item_kind NOT IN ('product', 'service') THEN
		RAISE EXCEPTION 'customer_order_returns_item_kind' USING ERRCODE = '23514', CONSTRAINT = 'customer_order_returns_item_kind';
	END IF;
	IF (item_kind = 'product') <> (NEW.handling IS NOT NULL) THEN
		RAISE EXCEPTION 'customer_order_returns_handling_kind' USING ERRCODE = '23514', CONSTRAINT = 'customer_order_returns_handling_kind';
	END IF;
	-- A statement of its own, after the lock: its snapshot sees the returns a concurrent transaction
	-- committed while this one waited.
	SELECT sum(r.quantity) INTO returned FROM public.customer_order_returns AS r
		WHERE r.tenant_id = NEW.tenant_id AND r.order_item_id = NEW.order_item_id;
	IF returned IS NULL OR returned > bought THEN
		RAISE EXCEPTION 'customer_order_returns_quantity_exceeded' USING ERRCODE = '23514', CONSTRAINT = 'customer_order_returns_quantity_exceeded';
	END IF;
	IF NEW.grant_id IS NOT NULL THEN
		SELECT p.kind, p.grant_source, p.amount_vnd, coalesce(c.merged_into_id, c.id)
			INTO grant_kind, source, grant_amount, grant_owner
			FROM public.customer_payments AS p
			JOIN public.customers AS c ON c.tenant_id = p.tenant_id AND c.id = p.customer_id
			WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.grant_id;
		IF grant_kind IS DISTINCT FROM 'grant' OR source IS DISTINCT FROM item_kind || '_return'
			OR grant_amount IS DISTINCT FROM NEW.value_vnd THEN
			RAISE EXCEPTION 'customer_order_returns_grant_target' USING ERRCODE = '23514', CONSTRAINT = 'customer_order_returns_grant_target';
		END IF;
		-- "Same customer" means the same merge lineage (merged customers are flattened, 0044).
		SELECT coalesce(c.merged_into_id, c.id) INTO order_owner
			FROM public.customer_orders AS o
			JOIN public.customers AS c ON c.tenant_id = o.tenant_id AND c.id = o.customer_id
			WHERE o.tenant_id = NEW.tenant_id AND o.id = item_order;
		IF order_owner IS NULL OR grant_owner IS DISTINCT FROM order_owner THEN
			RAISE EXCEPTION 'customer_order_returns_grant_lineage' USING ERRCODE = '23514', CONSTRAINT = 'customer_order_returns_grant_lineage';
		END IF;
	END IF;
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.customer_order_return_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "return_guard" AFTER INSERT ON "public"."customer_order_returns" FOR EACH ROW EXECUTE FUNCTION public.customer_order_return_guard();
