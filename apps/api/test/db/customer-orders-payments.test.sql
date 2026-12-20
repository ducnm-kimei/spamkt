-- S19-01a: exact owner-side catalog and ACL, CHECK / FK / unique refusals, append-only and TRUNCATE
-- guards of customer_orders, customer_order_items and customer_payments. Runs as spa_migrator
-- (FORCE RLS applies: app.tenant_id is set per tenant), always rolled back.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $catalog$
DECLARE
	r record;
	got text;
	col text;
	role_name text;
	priv text;
	want boolean;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'customer-orders-payments suite must run as spa_migrator, not %', current_user;
	END IF;
	FOR r IN SELECT * FROM (VALUES
		('customer_orders',
			'id:uuid:t:,tenant_id:uuid:t:,customer_id:uuid:t:,branch_id:uuid:t:,status:text:t:''active''::text,cancel_reason:text:f:,version:integer:t:1,created_by:uuid:t:,created_at:timestamp with time zone:t:now(),updated_at:timestamp with time zone:t:now(),idempotency_key:text:f:,request_hash:text:f:',
			'id,tenant_id,customer_id,branch_id,created_by,idempotency_key,request_hash',
			'status,cancel_reason,version,updated_at',
			'no_truncate:refuse_truncate'),
		('customer_order_items',
			'id:uuid:t:,tenant_id:uuid:t:,order_id:uuid:t:,kind:text:t:,service_id:uuid:f:,customer_package_id:uuid:f:,unit_price_vnd:bigint:t:,created_at:timestamp with time zone:t:now(),product_id:uuid:f:,quantity:integer:t:1,cost_total_vnd:bigint:f:',
			'id,tenant_id,order_id,kind,service_id,customer_package_id,unit_price_vnd,product_id,quantity,cost_total_vnd',
			'',
			'append_only:refuse_update_delete,no_truncate:refuse_truncate'),
		('customer_payments',
			'id:uuid:t:,tenant_id:uuid:t:,customer_id:uuid:t:,order_id:uuid:f:,branch_id:uuid:t:,amount_vnd:bigint:t:,method:text:t:,kind:text:t:,reverses_payment_id:uuid:f:,reason:text:f:,actor_user_id:uuid:t:,created_at:timestamp with time zone:t:clock_timestamp()',
			'id,tenant_id,customer_id,order_id,branch_id,amount_vnd,method,kind,reverses_payment_id,reason,actor_user_id',
			'',
			'append_only:refuse_update_delete,no_truncate:refuse_truncate')
	) AS v(tbl, cols, ins, upd, triggers) LOOP
		IF NOT EXISTS (SELECT FROM pg_class WHERE oid = to_regclass('public.' || r.tbl)
			AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
			RAISE EXCEPTION '% owner/RLS differs', r.tbl;
		END IF;
		SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' || polroles::regrole[]::text || ':' ||
				pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';') INTO got
			FROM pg_policy WHERE polrelid = to_regclass('public.' || r.tbl);
		IF got IS DISTINCT FROM 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
			RAISE EXCEPTION '% policy: %', r.tbl, got;
		END IF;
		SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text::char(1)
				|| ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), ''), ',' ORDER BY a.attnum) INTO got
			FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
			WHERE a.attrelid = to_regclass('public.' || r.tbl) AND a.attnum > 0 AND NOT a.attisdropped;
		IF got IS DISTINCT FROM r.cols THEN RAISE EXCEPTION '% columns: %', r.tbl, got; END IF;
		SELECT string_agg(t.tgname || ':' || p.proname, ',' ORDER BY t.tgname COLLATE "C") INTO got
			FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
			WHERE t.tgrelid = to_regclass('public.' || r.tbl) AND NOT t.tgisinternal AND t.tgenabled = 'O';
		IF got IS DISTINCT FROM r.triggers THEN RAISE EXCEPTION '% triggers: %', r.tbl, got; END IF;
		-- Effective privileges, direct or inherited: exactly the grants, nothing for the other roles.
		FOREACH role_name IN ARRAY ARRAY['spa_app', 'spa_platform', 'spa_gateway', 'spa_relay'] LOOP
			FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
				want := role_name = 'spa_app' AND priv = 'SELECT';
				IF has_table_privilege(role_name, 'public.' || r.tbl, priv) IS DISTINCT FROM want THEN
					RAISE EXCEPTION '% table privilege % of % differs', r.tbl, priv, role_name;
				END IF;
			END LOOP;
			FOR col IN SELECT attname::text FROM pg_attribute
				WHERE attrelid = to_regclass('public.' || r.tbl) AND attnum > 0 AND NOT attisdropped LOOP
				FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
					want := role_name = 'spa_app' AND (priv = 'SELECT'
						OR (priv = 'INSERT' AND col = ANY (string_to_array(r.ins, ',')))
						OR (priv = 'UPDATE' AND col = ANY (string_to_array(r.upd, ','))));
					IF has_column_privilege(role_name, 'public.' || r.tbl, col, priv) IS DISTINCT FROM want THEN
						RAISE EXCEPTION '%.% column privilege % of % differs', r.tbl, col, priv, role_name;
					END IF;
				END LOOP;
			END LOOP;
		END LOOP;
		IF EXISTS (SELECT FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = to_regclass('public.' || r.tbl) AND x.grantee = 0)
			OR EXISTS (SELECT FROM pg_attribute a, aclexplode(a.attacl) x
				WHERE a.attrelid = to_regclass('public.' || r.tbl) AND x.grantee = 0) THEN
			RAISE EXCEPTION '% has a PUBLIC ACL', r.tbl;
		END IF;
	END LOOP;
	-- Migration 0108 (S13-01a) added the FK once customer_packages existed.
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'public.customer_order_items'::regclass
		AND conname = 'customer_order_items_package_fk' AND contype = 'f'
		AND confrelid = 'public.customer_packages'::regclass) THEN
		RAISE EXCEPTION 'customer_package_id has no foreign key';
	END IF;
	-- Migration 0115 (S25-02a) added the product line columns and their FK.
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'public.customer_order_items'::regclass
		AND conname = 'customer_order_items_product_fk' AND contype = 'f'
		AND confrelid = 'public.products'::regclass) THEN
		RAISE EXCEPTION 'product_id has no foreign key';
	END IF;
END $catalog$;

DO $setup$
DECLARE
	t uuid;
	label text;
BEGIN
	FOREACH label IN ARRAY ARRAY['a', 'b'] LOOP
		t := gen_random_uuid();
		PERFORM set_config('test.' || label, t::text, true);
		PERFORM set_config('app.tenant_id', t::text, true);
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S1901a ' || label, 's-' || replace(t::text, '-', ''));
		PERFORM set_config('test.branch_' || label, gen_random_uuid()::text, true);
		PERFORM set_config('test.user_' || label, gen_random_uuid()::text, true);
		PERFORM set_config('test.customer_' || label, gen_random_uuid()::text, true);
		PERFORM set_config('test.order_' || label, gen_random_uuid()::text, true);
		INSERT INTO branches (id, tenant_id, name)
			VALUES (current_setting('test.branch_' || label)::uuid, t, 'Branch');
		INSERT INTO users (id, tenant_id, full_name, email, status)
			VALUES (current_setting('test.user_' || label)::uuid, t, 'User', label || '-' || t || '@example.test', 'active');
		INSERT INTO customers (id, tenant_id, source) VALUES (current_setting('test.customer_' || label)::uuid, t, 'manual');
		INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
			VALUES (current_setting('test.order_' || label)::uuid, t, current_setting('test.customer_' || label)::uuid,
				current_setting('test.branch_' || label)::uuid, current_setting('test.user_' || label)::uuid);
		-- A retail product per tenant (S25-02a product order lines).
		PERFORM set_config('test.product_' || label, gen_random_uuid()::text, true);
		INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
			VALUES (current_setting('test.product_' || label)::uuid, t, 'SP-' || label, 'Retail ' || label, 'retail', 'cai',
				current_setting('test.user_' || label)::uuid);
	END LOOP;
END $setup$;

DO $rules$
DECLARE
	a uuid := current_setting('test.a')::uuid;
	br uuid := current_setting('test.branch_a')::uuid;
	us uuid := current_setting('test.user_a')::uuid;
	cu uuid := current_setting('test.customer_a')::uuid;
	other uuid := gen_random_uuid();
	ord uuid := current_setting('test.order_a')::uuid;
	other_order uuid := gen_random_uuid();
	svc uuid := gen_random_uuid();
	pay uuid := gen_random_uuid();
	other_pay uuid := gen_random_uuid();
	pkg uuid := gen_random_uuid();
	prod uuid := current_setting('test.product_a')::uuid;
	item_sql text;
	prod_sql text;
	pay_sql text;
	order_sql text;
	r record;
	got text;
BEGIN
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO customers (id, tenant_id, source) VALUES (other, a, 'manual');
	INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes, resource_kind)
		VALUES (svc, a, 'Service', 30, 15, 'room');
	INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by) VALUES (other_order, a, other, br, us);
	INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
		VALUES (pkg, a, cu, 'Package', us);
	-- kind, service_id, customer_package_id, unit_price_vnd
	item_sql := format('INSERT INTO customer_order_items (id, tenant_id, order_id, kind, service_id, customer_package_id, unit_price_vnd)
		VALUES (gen_random_uuid(), %L, %L, %%L, %%L, %%L, %%s)', a, ord);
	-- kind, service_id, customer_package_id, product_id, unit_price_vnd, quantity, cost_total_vnd
	prod_sql := format('INSERT INTO customer_order_items (id, tenant_id, order_id, kind, service_id, customer_package_id, product_id, unit_price_vnd, quantity, cost_total_vnd)
		VALUES (gen_random_uuid(), %L, %L, %%L, %%L, %%L, %%L, %%s, %%s, %%L)', a, ord);
	-- id, customer_id, order_id, amount_vnd, method, kind, reverses_payment_id, reason
	pay_sql := format('INSERT INTO customer_payments (tenant_id, branch_id, actor_user_id,
		id, customer_id, order_id, amount_vnd, method, kind, reverses_payment_id, reason)
		VALUES (%L, %L, %L, %%L, %%L, %%L, %%s, %%L, %%L, %%L, %%L)', a, br, us);

	-- Accepted: price 0, a package line, a payment with no order.
	EXECUTE format(item_sql, 'service', svc, NULL, 0);
	EXECUTE format(item_sql, 'package', NULL, pkg, 500000);
	EXECUTE format(prod_sql, 'product', NULL, NULL, prod, 1000, 1, NULL);
	EXECUTE format(prod_sql, 'product', NULL, NULL, prod, 0, 999, 0);
	EXECUTE format(prod_sql, 'product', NULL, NULL, prod, 1000, 3, 4500);
	EXECUTE format(pay_sql, pay, cu, NULL, 1000, 'cash', 'payment', NULL, NULL);
	EXECUTE format(pay_sql, other_pay, other, other_order, 1000, 'transfer', 'payment', NULL, NULL);
	EXECUTE format(pay_sql, gen_random_uuid(), cu, ord, 1000, 'credit', 'credit', NULL, NULL);

	order_sql := format('UPDATE customer_orders SET %%s WHERE id = %L', ord);
	FOR r IN SELECT * FROM (VALUES
		('service without service_id', '23514', format(item_sql, 'service', NULL, NULL, 1)),
		('service with package', '23514', format(item_sql, 'service', svc, gen_random_uuid(), 1)),
		('package without package', '23514', format(item_sql, 'package', NULL, NULL, 1)),
		('package with service', '23514', format(item_sql, 'package', svc, gen_random_uuid(), 1)),
		('unknown order package', '23503', format(item_sql, 'package', NULL, gen_random_uuid(), 1)),
		('unknown item kind', '23514', format(item_sql, 'gift', NULL, NULL, 1)),
		('product without product_id', '23514', format(prod_sql, 'product', NULL, NULL, NULL, 1000, 1, NULL)),
		('product with service', '23514', format(prod_sql, 'product', svc, NULL, prod, 1000, 1, NULL)),
		('product with package', '23514', format(prod_sql, 'product', NULL, gen_random_uuid(), prod, 1000, 1, NULL)),
		('service with product', '23514', format(prod_sql, 'service', svc, NULL, prod, 1000, 1, NULL)),
		('package with product', '23514', format(prod_sql, 'package', NULL, pkg, prod, 1000, 1, NULL)),
		('service quantity 2', '23514', format(prod_sql, 'service', svc, NULL, NULL, 1000, 2, NULL)),
		('package quantity 2', '23514', format(prod_sql, 'package', NULL, pkg, NULL, 1000, 2, NULL)),
		('product quantity 0', '23514', format(prod_sql, 'product', NULL, NULL, prod, 1000, 0, NULL)),
		('product quantity 1000', '23514', format(prod_sql, 'product', NULL, NULL, prod, 1000, 1000, NULL)),
		('product quantity -1', '23514', format(prod_sql, 'product', NULL, NULL, prod, 1000, -1, NULL)),
		('line total overflow', '23514', format(prod_sql, 'product', NULL, NULL, prod, 2147483647, 2, NULL)),
		('cost on a service line', '23514', format(prod_sql, 'service', svc, NULL, NULL, 1000, 1, 1)),
		('negative product cost', '23514', format(prod_sql, 'product', NULL, NULL, prod, 1000, 1, -1)),
		('unknown product', '23503', format(prod_sql, 'product', NULL, NULL, gen_random_uuid(), 1000, 1, NULL)),
		('product of another tenant', '23503', format(prod_sql, 'product', NULL, NULL, current_setting('test.product_b'), 1000, 1, NULL)),
		('negative price', '23514', format(item_sql, 'service', svc, NULL, -1)),
		('amount 0', '23514', format(pay_sql, gen_random_uuid(), cu, NULL, 0, 'cash', 'payment', NULL, NULL)),
		('amount -1', '23514', format(pay_sql, gen_random_uuid(), cu, NULL, -1, 'cash', 'payment', NULL, NULL)),
		('bad method', '23514', format(pay_sql, gen_random_uuid(), cu, NULL, 1, 'online', 'payment', NULL, NULL)),
		('unknown payment kind', '23514', format(pay_sql, gen_random_uuid(), cu, NULL, 1, 'cash', 'refund', NULL, NULL)),
		('reversal without reason', '23514', format(pay_sql, gen_random_uuid(), cu, NULL, 1000, 'cash', 'reversal', pay, NULL)),
		('reversal blank reason', '23514', format(pay_sql, gen_random_uuid(), cu, NULL, 1000, 'cash', 'reversal', pay, '   ')),
		('reversal long reason', '23514', format(pay_sql, gen_random_uuid(), cu, NULL, 1000, 'cash', 'reversal', pay, repeat('x', 301))),
		('reversal without original', '23514', format(pay_sql, gen_random_uuid(), cu, NULL, 1000, 'cash', 'reversal', NULL, 'why')),
		('payment with reason', '23514', format(pay_sql, gen_random_uuid(), cu, NULL, 1, 'cash', 'payment', NULL, 'why')),
		('credit with cash method', '23514', format(pay_sql, gen_random_uuid(), cu, ord, 1000, 'cash', 'credit', NULL, NULL)),
		('credit without order', '23514', format(pay_sql, gen_random_uuid(), cu, NULL, 1000, 'credit', 'credit', NULL, NULL)),
		('credit with reason', '23514', format(pay_sql, gen_random_uuid(), cu, ord, 1000, 'credit', 'credit', NULL, 'why')),
		('credit with reversal link', '23514', format(pay_sql, gen_random_uuid(), cu, ord, 1000, 'credit', 'credit', pay, NULL)),
		('payment with credit method', '23514', format(pay_sql, gen_random_uuid(), cu, ord, 1000, 'credit', 'payment', NULL, NULL)),
		('cancelled without reason', '23514', format(order_sql, 'status = ''cancelled''')),
		('active with reason', '23514', format(order_sql, 'cancel_reason = ''why''')),
		('blank cancel reason', '23514', format(order_sql, 'status = ''cancelled'', cancel_reason = '' ''')),
		('long cancel reason', '23514', format(order_sql, 'status = ''cancelled'', cancel_reason = repeat(''x'', 301)')),
		('unknown status', '23514', format(order_sql, 'status = ''paid''')),
		('version 0', '23514', format(order_sql, 'version = 0')),
		('order of another customer', '23503', format(pay_sql, gen_random_uuid(), cu, other_order, 1, 'cash', 'payment', NULL, NULL)),
		('reversal of another customer', '23503', format(pay_sql, gen_random_uuid(), cu, NULL, 1000, 'cash', 'reversal', other_pay, 'why')),
		('order of another tenant', '23503', format(pay_sql, gen_random_uuid(), cu, current_setting('test.order_b'), 1, 'cash', 'payment', NULL, NULL))
	) AS v(name, state, stmt) LOOP
		got := 'accepted';
		BEGIN
			EXECUTE r.stmt;
		EXCEPTION WHEN OTHERS THEN got := SQLSTATE;
		END;
		IF got <> r.state THEN RAISE EXCEPTION '%: expected %, got %', r.name, r.state, got; END IF;
	END LOOP;

	EXECUTE format(pay_sql, gen_random_uuid(), cu, NULL, 1000, 'cash', 'reversal', pay, repeat('x', 300));
	FOR r IN SELECT * FROM (VALUES
		('second reversal', '23505', format(pay_sql, gen_random_uuid(), cu, NULL, 1000, 'cash', 'reversal', pay, 'again')),
		('update items', '42501', 'UPDATE customer_order_items SET unit_price_vnd = 1'),
		('update item quantity', '42501', 'UPDATE customer_order_items SET quantity = 2'),
		('delete items', '42501', 'DELETE FROM customer_order_items'),
		('update payments', '42501', 'UPDATE customer_payments SET amount_vnd = 1'),
		('delete payments', '42501', 'DELETE FROM customer_payments'),
		('truncate orders', '42501', 'TRUNCATE customer_orders CASCADE'),
		('truncate items', '42501', 'TRUNCATE customer_order_items CASCADE'),
		('truncate payments', '42501', 'TRUNCATE customer_payments CASCADE')
	) AS v(name, state, stmt) LOOP
		got := 'accepted';
		BEGIN
			EXECUTE r.stmt;
		EXCEPTION WHEN OTHERS THEN got := SQLSTATE;
		END;
		IF got <> r.state THEN RAISE EXCEPTION '%: expected %, got %', r.name, r.state, got; END IF;
	END LOOP;
END $rules$;

ROLLBACK;
