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
			'id:uuid:t:,tenant_id:uuid:t:,order_id:uuid:t:,kind:text:t:,service_id:uuid:f:,customer_package_id:uuid:f:,unit_price_vnd:bigint:t:,created_at:timestamp with time zone:t:now(),product_id:uuid:f:,quantity:integer:t:1,cost_total_vnd:bigint:f:,voucher_id:uuid:f:,voucher_name:text:f:,face_value_vnd:bigint:f:,valid_days:integer:f:',
			'id,tenant_id,order_id,kind,service_id,customer_package_id,unit_price_vnd,product_id,quantity,cost_total_vnd,voucher_id,voucher_name,face_value_vnd,valid_days',
			'',
			'append_only:refuse_update_delete,no_truncate:refuse_truncate'),
		('customer_payments',
			'id:uuid:t:,tenant_id:uuid:t:,customer_id:uuid:t:,order_id:uuid:f:,branch_id:uuid:t:,amount_vnd:bigint:t:,method:text:t:,kind:text:t:,reverses_payment_id:uuid:f:,reason:text:f:,actor_user_id:uuid:f:,created_at:timestamp with time zone:t:clock_timestamp(),grant_source:text:f:,expires_on:date:f:,grant_id:uuid:f:,order_item_id:uuid:f:,close_reason:text:f:',
			'id,tenant_id,customer_id,order_id,branch_id,amount_vnd,method,kind,reverses_payment_id,reason,actor_user_id,grant_source,expires_on,grant_id,order_item_id,close_reason',
			'',
			'append_only:refuse_update_delete,ledger_guard:customer_payment_ledger_guard,no_truncate:refuse_truncate')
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
	-- Migration 0130 (S32-01) cross-row ledger rules: invoker rights, fixed search_path, no PUBLIC.
	IF NOT EXISTS (SELECT FROM pg_proc p WHERE p.oid = to_regprocedure('public.customer_payment_ledger_guard()')
			AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog, public']
			AND p.proacl IS NOT NULL)
		OR EXISTS (SELECT FROM pg_proc p, aclexplode(p.proacl) x
			WHERE p.oid = to_regprocedure('public.customer_payment_ledger_guard()') AND x.grantee = 0) THEN
		RAISE EXCEPTION 'function customer_payment_ledger_guard differs';
	END IF;
	-- AFTER ROW INSERT (ROW 1 | INSERT 4): every row of the statement exists when the guard reads.
	IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'public.customer_payments'::regclass
		AND tgname = 'ledger_guard' AND tgtype = 5) THEN
		RAISE EXCEPTION 'ledger_guard is not an AFTER ROW INSERT trigger';
	END IF;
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
	-- Migration 0131 (S32-04) added the voucher line columns and their FK.
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'public.customer_order_items'::regclass
		AND conname = 'customer_order_items_voucher_fk' AND contype = 'f' AND convalidated
		AND confrelid = 'public.vouchers'::regclass AND confdeltype = 'r') THEN
		RAISE EXCEPTION 'voucher_id has no foreign key';
	END IF;
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'public.customer_order_items'::regclass
		AND conname IN ('customer_order_items_voucher_snapshot', 'customer_order_items_voucher_price')
		AND contype = 'c' HAVING count(*) = 2) THEN
		RAISE EXCEPTION 'voucher line CHECKs are missing';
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
		-- A voucher per tenant (S32-04 voucher order lines).
		PERFORM set_config('test.voucher_' || label, gen_random_uuid()::text, true);
		INSERT INTO vouchers (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days, created_by, updated_by)
			VALUES (current_setting('test.voucher_' || label)::uuid, t, 'Voucher ' || label, 10000000, 7000000, 365,
				current_setting('test.user_' || label)::uuid, current_setting('test.user_' || label)::uuid);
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
	vou uuid := current_setting('test.voucher_a')::uuid;
	vou_sql text;
	item_sql text;
	prod_sql text;
	pay_sql text;
	order_sql text;
	r record;
	got text;
	con text;
	itm uuid := gen_random_uuid();
	other_itm uuid := gen_random_uuid();
	pay2 uuid := gen_random_uuid();
	rev2 uuid := gen_random_uuid();
	grant_adj uuid := gen_random_uuid();
	grant_vou uuid := gen_random_uuid();
	grant_exp uuid := gen_random_uuid();
	grant_other uuid := gen_random_uuid();
	led_sql text;
	many_sql text;
	self_close uuid := gen_random_uuid();
	self_rev uuid := gen_random_uuid();
	later uuid := gen_random_uuid();
	later_itm uuid := gen_random_uuid();
	pay_row jsonb;
	rev_row jsonb;
	credit_row jsonb;
	grant_row jsonb;
	close_row jsonb;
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
	-- kind, service_id, voucher_id, voucher_name, face_value_vnd, valid_days, unit_price_vnd, quantity
	vou_sql := format('INSERT INTO customer_order_items (id, tenant_id, order_id, kind, service_id, voucher_id, voucher_name, face_value_vnd, valid_days, unit_price_vnd, quantity)
		VALUES (gen_random_uuid(), %L, %L, %%L, %%L, %%L, %%L, %%L, %%L, %%s, %%s)', a, ord);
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
	-- A voucher line: sale price below the face value, validity snapshot, or none.
	EXECUTE format(vou_sql, 'voucher', NULL, vou, 'Voucher a', 10000000, 365, 7000000, 1);
	EXECUTE format(vou_sql, 'voucher', NULL, vou, 'Voucher a', 2147483647, NULL, 1, 1);
	-- Selling a voucher is a snapshot: a later price change or archive leaves the sold line alone.
	UPDATE vouchers SET sale_price_vnd = 1, name = 'Renamed' WHERE id = vou;
	UPDATE vouchers SET status = 'archived', archived_at = now() WHERE id = vou;
	IF (SELECT count(*) FROM customer_order_items WHERE voucher_id = vou AND unit_price_vnd = 7000000
		AND voucher_name = 'Voucher a' AND face_value_vnd = 10000000 AND valid_days = 365) <> 1 THEN
		RAISE EXCEPTION 'a voucher line changed with its voucher';
	END IF;
	UPDATE vouchers SET status = 'active', archived_at = NULL WHERE id = vou;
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
		('voucher without voucher_id', '23514', format(vou_sql, 'voucher', NULL, NULL, 'Voucher a', 10000000, 365, 7000000, 1)),
		('voucher without name', '23514', format(vou_sql, 'voucher', NULL, vou, NULL, 10000000, 365, 7000000, 1)),
		('voucher without face value', '23514', format(vou_sql, 'voucher', NULL, vou, 'Voucher a', NULL, 365, 7000000, 1)),
		('voucher blank name', '23514', format(vou_sql, 'voucher', NULL, vou, '', 10000000, 365, 7000000, 1)),
		('voucher face value 0', '23514', format(vou_sql, 'voucher', NULL, vou, 'Voucher a', 0, 365, 7000000, 1)),
		('voucher face value 2147483648', '23514', format(vou_sql, 'voucher', NULL, vou, 'Voucher a', 2147483648, 365, 7000000, 1)),
		('voucher valid days 0', '23514', format(vou_sql, 'voucher', NULL, vou, 'Voucher a', 10000000, 0, 7000000, 1)),
		('voucher valid days 3651', '23514', format(vou_sql, 'voucher', NULL, vou, 'Voucher a', 10000000, 3651, 7000000, 1)),
		('voucher quantity 2', '23514', format(vou_sql, 'voucher', NULL, vou, 'Voucher a', 10000000, 365, 7000000, 2)),
		('voucher price 0', '23514', format(vou_sql, 'voucher', NULL, vou, 'Voucher a', 10000000, 365, 0, 1)),
		('voucher with service', '23514', format(vou_sql, 'voucher', svc, vou, 'Voucher a', 10000000, 365, 7000000, 1)),
		('voucher_id on a service line', '23514', format(vou_sql, 'service', svc, vou, NULL, NULL, NULL, 1000, 1)),
		('voucher name on a service line', '23514', format(vou_sql, 'service', svc, NULL, 'Voucher a', 10000000, NULL, 1000, 1)),
		('valid days on a service line', '23514', format(vou_sql, 'service', svc, NULL, NULL, NULL, 30, 1000, 1)),
		('unknown voucher', '23503', format(vou_sql, 'voucher', NULL, gen_random_uuid(), 'Voucher a', 10000000, 365, 7000000, 1)),
		('voucher of another tenant', '23503', format(vou_sql, 'voucher', NULL, current_setting('test.voucher_b'), 'Voucher b', 10000000, 365, 7000000, 1)),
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

	-- S32-01: grant / grant_close ledger rows. led_sql takes every column, actor included, as the
	-- keys of one jsonb row; each case below is a valid base row with the wrong cells overridden.
	INSERT INTO customer_order_items (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
		VALUES (itm, a, ord, 'service', svc, 1000), (other_itm, a, other_order, 'service', svc, 1000);
	led_sql := format($q$INSERT INTO customer_payments (id, tenant_id, branch_id, customer_id, order_id,
		amount_vnd, method, kind, reverses_payment_id, reason, grant_source, expires_on, grant_id,
		order_item_id, close_reason, actor_user_id)
		SELECT coalesce(r.id, gen_random_uuid()), %L, %L, r.customer_id, r.order_id, r.amount_vnd, r.method,
		r.kind, r.reverses_payment_id, r.reason, r.grant_source, r.expires_on, r.grant_id, r.order_item_id,
		r.close_reason, r.actor_user_id
		FROM jsonb_populate_record(NULL::public.customer_payments, %%L::jsonb) AS r$q$, a, br);
	pay_row := jsonb_build_object('customer_id', cu, 'amount_vnd', 1000, 'method', 'cash', 'kind', 'payment',
		'actor_user_id', us);
	rev_row := pay_row || jsonb_build_object('kind', 'reversal', 'reverses_payment_id', pay2, 'reason', 'why');
	credit_row := pay_row || jsonb_build_object('order_id', ord, 'method', 'credit', 'kind', 'credit');
	grant_row := pay_row || jsonb_build_object('method', 'grant', 'kind', 'grant', 'reason', 'why',
		'grant_source', 'adjustment');
	close_row := pay_row || jsonb_build_object('method', 'grant', 'kind', 'grant_close', 'grant_id', grant_adj,
		'close_reason', 'voided');

	-- Accepted: the targets of the cases below, a voucher grant with an expiry, a credit spending a
	-- grant and an overpayment credit without one.
	EXECUTE format(led_sql, pay_row || jsonb_build_object('id', pay2));
	EXECUTE format(led_sql, rev_row || jsonb_build_object('id', rev2));
	EXECUTE format(led_sql, grant_row || jsonb_build_object('id', grant_adj));
	EXECUTE format(led_sql, grant_row || jsonb_build_object('id', grant_vou, 'grant_source', 'voucher',
		'order_item_id', itm, 'expires_on', '2027-12-31'));
	EXECUTE format(led_sql, grant_row || jsonb_build_object('id', grant_exp));
	EXECUTE format(led_sql, grant_row || jsonb_build_object('id', grant_other, 'customer_id', other));
	EXECUTE format(led_sql, credit_row || jsonb_build_object('grant_id', grant_adj));
	EXECUTE format(led_sql, credit_row);

	-- con is checked only where the ledger guard (not a CHECK) must be the one refusing.
	FOR r IN SELECT * FROM (VALUES
		('payment method credit', '23514', NULL, pay_row || '{"method":"credit"}'),
		('payment method grant', '23514', NULL, pay_row || '{"method":"grant"}'),
		('payment with reversal link', '23514', NULL, pay_row || jsonb_build_object('reverses_payment_id', pay2)),
		('payment with grant_source', '23514', NULL, pay_row || '{"grant_source":"adjustment"}'),
		('payment with expires_on', '23514', NULL, pay_row || '{"expires_on":"2027-12-31"}'),
		('payment with grant_id', '23514', NULL, pay_row || jsonb_build_object('grant_id', grant_adj)),
		('payment with order_item_id', '23514', NULL, pay_row || jsonb_build_object('order_item_id', itm)),
		('payment with close_reason', '23514', NULL, pay_row || '{"close_reason":"voided"}'),
		('payment without actor', '23514', NULL, pay_row || '{"actor_user_id":null}'),
		('reversal method credit', '23514', NULL, rev_row || '{"method":"credit"}'),
		('reversal method grant', '23514', NULL, rev_row || '{"method":"grant"}'),
		('reversal with grant_source', '23514', NULL, rev_row || '{"grant_source":"adjustment"}'),
		('reversal with expires_on', '23514', NULL, rev_row || '{"expires_on":"2027-12-31"}'),
		('reversal with grant_id', '23514', NULL, rev_row || jsonb_build_object('grant_id', grant_adj)),
		('reversal with order_item_id', '23514', NULL, rev_row || jsonb_build_object('order_item_id', itm)),
		('reversal with close_reason', '23514', NULL, rev_row || '{"close_reason":"voided"}'),
		('reversal without actor', '23514', NULL, rev_row || '{"actor_user_id":null}'),
		('credit method grant', '23514', NULL, credit_row || '{"method":"grant"}'),
		('credit with grant_source', '23514', NULL, credit_row || '{"grant_source":"adjustment"}'),
		('credit with expires_on', '23514', NULL, credit_row || '{"expires_on":"2027-12-31"}'),
		('credit with order_item_id', '23514', NULL, credit_row || jsonb_build_object('order_item_id', itm)),
		('credit with close_reason', '23514', NULL, credit_row || '{"close_reason":"voided"}'),
		('credit without actor', '23514', NULL, credit_row || '{"actor_user_id":null}'),
		('grant method cash', '23514', NULL, grant_row || '{"method":"cash"}'),
		('grant method credit', '23514', NULL, grant_row || '{"method":"credit"}'),
		('grant amount 0', '23514', NULL, grant_row || '{"amount_vnd":0}'),
		('grant without reason', '23514', NULL, grant_row || '{"reason":null}'),
		('grant without source', '23514', NULL, grant_row || '{"grant_source":null}'),
		('grant unknown source', '23514', NULL, grant_row || '{"grant_source":"gift"}'),
		('grant with order_id', '23514', NULL, grant_row || jsonb_build_object('order_id', ord)),
		('grant with reversal link', '23514', NULL, grant_row || jsonb_build_object('reverses_payment_id', pay2)),
		('grant with grant_id', '23514', NULL, grant_row || jsonb_build_object('grant_id', grant_adj)),
		('grant with close_reason', '23514', NULL, grant_row || '{"close_reason":"voided"}'),
		('voucher grant without item', '23514', NULL, grant_row || '{"grant_source":"voucher"}'),
		('adjustment grant with item', '23514', NULL, grant_row || jsonb_build_object('order_item_id', itm)),
		('grant without actor', '23514', NULL, grant_row || '{"actor_user_id":null}'),
		('close method cash', '23514', NULL, close_row || '{"method":"cash"}'),
		('close without grant_id', '23514', NULL, close_row || '{"grant_id":null}'),
		('close without close_reason', '23514', NULL, close_row || '{"close_reason":null}'),
		('close unknown reason', '23514', NULL, close_row || '{"close_reason":"lost"}'),
		('close with order_id', '23514', NULL, close_row || jsonb_build_object('order_id', ord)),
		('close with reversal link', '23514', NULL, close_row || jsonb_build_object('reverses_payment_id', pay2)),
		('close with grant_source', '23514', NULL, close_row || '{"grant_source":"adjustment"}'),
		('close with expires_on', '23514', NULL, close_row || '{"expires_on":"2027-12-31"}'),
		('close with order_item_id', '23514', NULL, close_row || jsonb_build_object('order_item_id', itm)),
		('voided close without actor', '23514', NULL, close_row || '{"actor_user_id":null}'),
		('credit spending a payment', '23514', 'customer_payments_grant_target',
			credit_row || jsonb_build_object('grant_id', pay2)),
		('credit spending another customer''s grant', '23514', 'customer_payments_grant_lineage',
			credit_row || jsonb_build_object('grant_id', grant_other)),
		('close of another customer''s grant', '23514', 'customer_payments_grant_lineage',
			close_row || jsonb_build_object('grant_id', grant_other)),
		('grant for another customer''s order item', '23514', 'customer_payments_order_item_lineage',
			grant_row || jsonb_build_object('grant_source', 'voucher', 'order_item_id', other_itm)),
		('reversal of a grant', '23514', 'customer_payments_reversal_target',
			rev_row || jsonb_build_object('reverses_payment_id', grant_adj)),
		('reversal of a reversal', '23514', 'customer_payments_reversal_target',
			rev_row || jsonb_build_object('reverses_payment_id', rev2)),
		('close of itself', '23514', 'customer_payments_grant_target',
			close_row || jsonb_build_object('id', self_close, 'grant_id', self_close)),
		('reversal of itself', '23514', 'customer_payments_reversal_target',
			rev_row || jsonb_build_object('id', self_rev, 'reverses_payment_id', self_rev)),
		('unknown grant_id', '23503', NULL, credit_row || jsonb_build_object('grant_id', gen_random_uuid())),
		('unknown order_item_id', '23503', NULL,
			grant_row || jsonb_build_object('grant_source', 'voucher', 'order_item_id', gen_random_uuid()))
	) AS v(name, state, constraint_name, payload) LOOP
		got := 'accepted';
		BEGIN
			EXECUTE format(led_sql, r.payload);
		EXCEPTION WHEN OTHERS THEN
			got := SQLSTATE;
			GET STACKED DIAGNOSTICS con = CONSTRAINT_NAME;
		END;
		IF got <> r.state THEN RAISE EXCEPTION '%: expected %, got %', r.name, r.state, got; END IF;
		IF r.constraint_name IS NOT NULL AND con IS DISTINCT FROM r.constraint_name THEN
			RAISE EXCEPTION '%: expected constraint %, got %', r.name, r.constraint_name, con;
		END IF;
	END LOOP;

	-- The guard also holds when the target is written later in the same statement. many_sql takes a
	-- jsonb array of rows, inserted in array order.
	many_sql := replace(led_sql, 'jsonb_populate_record(', 'jsonb_populate_recordset(');
	EXECUTE format(many_sql, jsonb_build_array(
		credit_row || jsonb_build_object('grant_id', later),
		grant_row || jsonb_build_object('id', later)));
	-- The accepted pair stays; the refused cases below need an id that is still free.
	later := gen_random_uuid();
	FOR r IN SELECT * FROM (VALUES
		('credit spending a later payment', 'customer_payments_grant_target',
			format(many_sql, jsonb_build_array(
				credit_row || jsonb_build_object('grant_id', later),
				pay_row || jsonb_build_object('id', later)))),
		('credit spending a later grant of another customer', 'customer_payments_grant_lineage',
			format(many_sql, jsonb_build_array(
				credit_row || jsonb_build_object('grant_id', later),
				grant_row || jsonb_build_object('id', later, 'customer_id', other)))),
		('reversal of a later grant', 'customer_payments_reversal_target',
			format(many_sql, jsonb_build_array(
				rev_row || jsonb_build_object('reverses_payment_id', later),
				grant_row || jsonb_build_object('id', later)))),
		('grant for a later order item of another customer', 'customer_payments_order_item_lineage',
			format('WITH p AS (%s RETURNING order_item_id)
				INSERT INTO customer_order_items (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
				SELECT p.order_item_id, %L, %L, ''service'', %L, 1000 FROM p',
				format(led_sql, grant_row || jsonb_build_object('grant_source', 'voucher',
					'order_item_id', later_itm)), a, other_order, svc)),
		-- A target the guard can no longer read (tenant context switched mid-statement) is refused.
		('target hidden before the guard runs', 'customer_payments_grant_target',
			format('WITH p AS (%s RETURNING id) SELECT set_config(''app.tenant_id'', %L, true) FROM p',
				format(led_sql, credit_row || jsonb_build_object('grant_id', grant_other)),
				current_setting('test.b')))
	) AS v(name, constraint_name, stmt) LOOP
		got := 'accepted';
		con := NULL;
		BEGIN
			EXECUTE r.stmt;
		EXCEPTION WHEN OTHERS THEN
			got := SQLSTATE;
			GET STACKED DIAGNOSTICS con = CONSTRAINT_NAME;
		END;
		IF got <> '23514' OR con IS DISTINCT FROM r.constraint_name THEN
			RAISE EXCEPTION '%: expected 23514 %, got % %', r.name, r.constraint_name, got, con;
		END IF;
	END LOOP;

	-- Accepted: a voided close with its actor; an expiry by the system (no actor) or by a person.
	EXECUTE format(led_sql, close_row);
	EXECUTE format(led_sql, close_row || jsonb_build_object('grant_id', grant_vou, 'close_reason', 'expired',
		'actor_user_id', NULL));
	EXECUTE format(led_sql, close_row || jsonb_build_object('grant_id', grant_exp, 'close_reason', 'expired',
		'reason', 'why'));
	FOR r IN SELECT * FROM (VALUES
		('second close of a grant', '23505', format(led_sql, close_row)),
		('second grant for one order item', '23505', format(led_sql,
			grant_row || jsonb_build_object('grant_source', 'voucher', 'order_item_id', itm))),
		('update grant', '42501', 'UPDATE customer_payments SET expires_on = NULL WHERE kind = ''grant'''),
		('delete grant', '42501', 'DELETE FROM customer_payments WHERE kind = ''grant''')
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
