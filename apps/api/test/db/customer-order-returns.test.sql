-- S33-02a: exact owner-side catalog and ACL, CHECK / FK / unique refusals, the return guard and the
-- append-only and TRUNCATE guards of customer_order_returns (migration 0138). Runs as spa_migrator
-- (FORCE RLS applies: app.tenant_id is set per tenant), always rolled back. The concurrent case is in
-- customer-order-returns.test.ts.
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
		RAISE EXCEPTION 'customer-order-returns suite must run as spa_migrator, not %', current_user;
	END IF;
	FOR r IN SELECT * FROM (VALUES
		('customer_order_returns',
			'id:uuid:t:,tenant_id:uuid:t:,branch_id:uuid:t:,order_item_id:uuid:t:,quantity:integer:t:,value_vnd:bigint:t:,handling:text:f:,grant_id:uuid:f:,reason:text:t:,idempotency_key:text:t:,request_hash:text:t:,line_no:integer:t:,actor_user_id:uuid:t:,created_at:timestamp with time zone:t:clock_timestamp()',
			'SELECT',
			'id,tenant_id,branch_id,order_item_id,quantity,value_vnd,handling,grant_id,reason,idempotency_key,request_hash,line_no,actor_user_id',
			'',
			'append_only:refuse_update_delete,no_truncate:refuse_truncate,return_guard:customer_order_return_guard')
	) AS v(tbl, cols, tab, ins, upd, triggers) LOOP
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
		FOREACH role_name IN ARRAY ARRAY['spa_app', 'spa_platform', 'spa_gateway', 'spa_relay'] LOOP
			FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
				want := role_name = 'spa_app' AND priv = ANY (string_to_array(r.tab, ','));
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
	-- AFTER (no BEFORE bit), ROW and INSERT only: the sum must see every row of the statement.
	IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = to_regclass('public.customer_order_returns')
		AND tgname = 'return_guard' AND tgtype = 5) THEN
		RAISE EXCEPTION 'return_guard is not AFTER INSERT FOR EACH ROW';
	END IF;
	IF NOT EXISTS (SELECT FROM pg_proc p WHERE p.oid = to_regprocedure('public.customer_order_return_guard()')
			AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog, public']
			AND p.proacl IS NOT NULL)
		OR EXISTS (SELECT FROM pg_proc p, aclexplode(p.proacl) x
			WHERE p.oid = to_regprocedure('public.customer_order_return_guard()') AND x.grantee = 0) THEN
		RAISE EXCEPTION 'function customer_order_return_guard differs';
	END IF;
	SELECT pg_get_expr(indpred, indrelid) INTO got FROM pg_index
		WHERE indexrelid = to_regclass('public.customer_order_returns_grant_key') AND indisunique;
	IF got IS DISTINCT FROM '(grant_id IS NOT NULL)' THEN
		RAISE EXCEPTION 'customer_order_returns_grant_key: %', got;
	END IF;
END $catalog$;

DO $setup$
DECLARE
	t uuid;
	label text;
	v text;
BEGIN
	FOREACH label IN ARRAY ARRAY['a', 'b'] LOOP
		t := gen_random_uuid();
		PERFORM set_config('test.' || label, t::text, true);
		PERFORM set_config('app.tenant_id', t::text, true);
		FOREACH v IN ARRAY ARRAY['branch', 'user', 'customer', 'order', 'service', 'item', 'grant'] LOOP
			PERFORM set_config('test.' || v || '_' || label, gen_random_uuid()::text, true);
		END LOOP;
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S3302a ' || label, 's-' || replace(t::text, '-', ''));
		INSERT INTO branches (id, tenant_id, name)
			VALUES (current_setting('test.branch_' || label)::uuid, t, 'Branch');
		INSERT INTO users (id, tenant_id, full_name, email, status)
			VALUES (current_setting('test.user_' || label)::uuid, t, 'User', label || '-' || t || '@example.test', 'active');
		INSERT INTO customers (id, tenant_id, source) VALUES (current_setting('test.customer_' || label)::uuid, t, 'manual');
		INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes, resource_kind)
			VALUES (current_setting('test.service_' || label)::uuid, t, 'Service', 30, 15, 'room');
		INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
			VALUES (current_setting('test.order_' || label)::uuid, t, current_setting('test.customer_' || label)::uuid,
				current_setting('test.branch_' || label)::uuid, current_setting('test.user_' || label)::uuid);
		-- A service line and a service_return grant per tenant.
		INSERT INTO customer_order_items (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
			VALUES (current_setting('test.item_' || label)::uuid, t, current_setting('test.order_' || label)::uuid,
				'service', current_setting('test.service_' || label)::uuid, 200000);
		INSERT INTO customer_payments (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, reason,
				grant_source, actor_user_id)
			VALUES (current_setting('test.grant_' || label)::uuid, t, current_setting('test.customer_' || label)::uuid,
				current_setting('test.branch_' || label)::uuid, 200000, 'grant', 'grant', 'Return', 'service_return',
				current_setting('test.user_' || label)::uuid);
	END LOOP;
END $setup$;

DO $rules$
DECLARE
	a uuid := current_setting('test.a')::uuid;
	b uuid := current_setting('test.b')::uuid;
	br uuid := current_setting('test.branch_a')::uuid;
	us uuid := current_setting('test.user_a')::uuid;
	cu uuid := current_setting('test.customer_a')::uuid;
	ord uuid := current_setting('test.order_a')::uuid;
	svc uuid := current_setting('test.service_a')::uuid;
	svc_itm uuid := current_setting('test.item_a')::uuid;
	other uuid := gen_random_uuid();        -- another customer
	merged uuid := gen_random_uuid();       -- merged into cu below
	dead_order uuid := gen_random_uuid();   -- cancelled below
	prod uuid := gen_random_uuid();
	pkg uuid := gen_random_uuid();
	vou uuid := gen_random_uuid();
	itm uuid := gen_random_uuid();          -- product x 3, fully returned by the accepted rows
	itm2 uuid := gen_random_uuid();         -- product x 3, untouched while the refusals run
	svc_itm2 uuid := gen_random_uuid();     -- service, untouched while the refusals run
	pkg_itm uuid := gen_random_uuid();
	vou_itm uuid := gen_random_uuid();
	dead_itm uuid := gen_random_uuid();
	g_used uuid := gen_random_uuid();       -- product_return 500000, spent by the first accepted row
	g_free uuid := gen_random_uuid();       -- product_return 500000, never used
	g_adj uuid := gen_random_uuid();        -- adjustment 500000
	g_svc uuid := gen_random_uuid();        -- service_return 500000
	g_other uuid := gen_random_uuid();      -- product_return 500000 of the other customer
	g_merged uuid := gen_random_uuid();     -- product_return 500000 of the merged customer
	pay uuid := gen_random_uuid();          -- payment 500000
	ret_sql text;
	many_sql text;
	prod_row jsonb;
	svc_row jsonb;
	paid jsonb;
	r record;
	got text;
	got_constraint text;
BEGIN
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO customers (id, tenant_id, source) VALUES (other, a, 'manual'), (merged, a, 'manual');
	INSERT INTO products (id, tenant_id, code, name, kind, base_unit, created_by)
		VALUES (prod, a, 'SP-1', 'Retail', 'retail', 'cai', us);
	INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by) VALUES (pkg, a, cu, 'Package', us);
	INSERT INTO vouchers (id, tenant_id, name, face_value_vnd, sale_price_vnd, created_by, updated_by)
		VALUES (vou, a, 'Voucher', 1000000, 900000, us, us);
	INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by) VALUES (dead_order, a, cu, br, us);
	INSERT INTO customer_order_items (id, tenant_id, order_id, kind, product_id, unit_price_vnd, quantity)
		VALUES (itm, a, ord, 'product', prod, 250000, 3), (itm2, a, ord, 'product', prod, 250000, 3),
			(dead_itm, a, dead_order, 'product', prod, 250000, 3);
	INSERT INTO customer_order_items (id, tenant_id, order_id, kind, service_id, unit_price_vnd)
		VALUES (svc_itm2, a, ord, 'service', svc, 200000);
	INSERT INTO customer_order_items (id, tenant_id, order_id, kind, customer_package_id, unit_price_vnd)
		VALUES (pkg_itm, a, ord, 'package', pkg, 500000);
	INSERT INTO customer_order_items (id, tenant_id, order_id, kind, voucher_id, voucher_name, face_value_vnd, unit_price_vnd)
		VALUES (vou_itm, a, ord, 'voucher', vou, 'Voucher', 1000000, 900000);
	UPDATE customer_orders SET status = 'cancelled', cancel_reason = 'why' WHERE id = dead_order;
	INSERT INTO customer_payments (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, reason, grant_source, actor_user_id)
		VALUES (g_used, a, cu, br, 500000, 'grant', 'grant', 'Return', 'product_return', us),
			(g_free, a, cu, br, 500000, 'grant', 'grant', 'Return', 'product_return', us),
			(g_adj, a, cu, br, 500000, 'grant', 'grant', 'Adjust', 'adjustment', us),
			(g_svc, a, cu, br, 500000, 'grant', 'grant', 'Return', 'service_return', us),
			(g_other, a, other, br, 500000, 'grant', 'grant', 'Return', 'product_return', us),
			(g_merged, a, merged, br, 500000, 'grant', 'grant', 'Return', 'product_return', us);
	INSERT INTO customer_payments (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, actor_user_id)
		VALUES (pay, a, cu, br, 500000, 'cash', 'payment', us);
	UPDATE customers SET merged_into_id = cu, merged_at = now() WHERE id = merged;

	-- ret_sql takes one row as the keys of a jsonb object, many_sql a jsonb array of them (one
	-- statement). Each row gets its own idempotency key unless the case names one.
	ret_sql := $q$INSERT INTO customer_order_returns (id, tenant_id, branch_id, order_item_id, quantity,
		value_vnd, handling, grant_id, reason, idempotency_key, request_hash, line_no, actor_user_id)
		SELECT gen_random_uuid(), r.tenant_id, r.branch_id, r.order_item_id, r.quantity, r.value_vnd,
		r.handling, r.grant_id, r.reason, coalesce(r.idempotency_key, gen_random_uuid()::text),
		r.request_hash, r.line_no, r.actor_user_id
		FROM jsonb_populate_record(NULL::public.customer_order_returns, %L::jsonb) AS r$q$;
	many_sql := replace(ret_sql, 'jsonb_populate_record(', 'jsonb_populate_recordset(');
	prod_row := jsonb_build_object('tenant_id', a, 'branch_id', br, 'order_item_id', itm2, 'quantity', 1,
		'value_vnd', 0, 'handling', 'restock', 'reason', 'why', 'request_hash', 'hash', 'line_no', 1,
		'actor_user_id', us);
	svc_row := prod_row || jsonb_build_object('order_item_id', svc_itm2, 'handling', NULL);
	paid := prod_row || jsonb_build_object('value_vnd', 500000);

	-- Accepted: 2 of 3 restocked for a grant, then the last one discarded for nothing (same request key,
	-- next line); a service with its grant.
	EXECUTE format(ret_sql, paid || jsonb_build_object('order_item_id', itm, 'quantity', 2, 'grant_id', g_used,
		'idempotency_key', 'key'));
	EXECUTE format(ret_sql, prod_row || jsonb_build_object('order_item_id', itm, 'handling', 'discard',
		'idempotency_key', 'key', 'line_no', 2));
	EXECUTE format(ret_sql, svc_row || jsonb_build_object('order_item_id', svc_itm, 'value_vnd', 200000,
		'grant_id', current_setting('test.grant_a')));

	-- name, state, constraint (NULL: any), statement. No subquery on the table in this list: the loop's
	-- open cursor would hold it and turn the TRUNCATE refusal into 55006.
	FOR r IN SELECT * FROM (VALUES
		('one more than bought', '23514', 'customer_order_returns_quantity_exceeded',
			format(ret_sql, prod_row || jsonb_build_object('order_item_id', itm))),
		('2 + 2 of 3 in one statement', '23514', 'customer_order_returns_quantity_exceeded',
			format(many_sql, jsonb_build_array(prod_row || '{"quantity":2}', prod_row || '{"quantity":2,"line_no":2}'))),
		('a service returned twice', '23514', 'customer_order_returns_quantity_exceeded',
			format(ret_sql, svc_row || jsonb_build_object('order_item_id', svc_itm))),
		('service with handling', '23514', 'customer_order_returns_handling_kind',
			format(ret_sql, svc_row || '{"handling":"restock"}')),
		('product without handling', '23514', 'customer_order_returns_handling_kind',
			format(ret_sql, prod_row || '{"handling":null}')),
		('package line', '23514', 'customer_order_returns_item_kind',
			format(ret_sql, svc_row || jsonb_build_object('order_item_id', pkg_itm))),
		('voucher line', '23514', 'customer_order_returns_item_kind',
			format(ret_sql, svc_row || jsonb_build_object('order_item_id', vou_itm))),
		('line of a cancelled order', '23514', 'customer_order_returns_order_active',
			format(ret_sql, prod_row || jsonb_build_object('order_item_id', dead_itm))),
		('quantity 0', '23514', 'customer_order_returns_quantity_range', format(ret_sql, prod_row || '{"quantity":0}')),
		('quantity 1000', '23514', 'customer_order_returns_quantity_range', format(ret_sql, prod_row || '{"quantity":1000}')),
		('value -1', '23514', 'customer_order_returns_value_range', format(ret_sql, prod_row || '{"value_vnd":-1}')),
		('value 2147483648', '23514', 'customer_order_returns_value_range',
			format(ret_sql, prod_row || jsonb_build_object('value_vnd', 2147483648, 'grant_id', g_free))),
		('value without a grant', '23514', 'customer_order_returns_grant_pair', format(ret_sql, paid)),
		('grant without a value', '23514', 'customer_order_returns_grant_pair',
			format(ret_sql, prod_row || jsonb_build_object('grant_id', g_free))),
		('adjustment grant', '23514', 'customer_order_returns_grant_target',
			format(ret_sql, paid || jsonb_build_object('grant_id', g_adj))),
		('service grant on a product', '23514', 'customer_order_returns_grant_target',
			format(ret_sql, paid || jsonb_build_object('grant_id', g_svc))),
		('product grant on a service', '23514', 'customer_order_returns_grant_target',
			format(ret_sql, svc_row || jsonb_build_object('value_vnd', 500000, 'grant_id', g_free))),
		('grant of another amount', '23514', 'customer_order_returns_grant_target',
			format(ret_sql, paid || jsonb_build_object('value_vnd', 499999, 'grant_id', g_free))),
		('a payment as the grant', '23514', 'customer_order_returns_grant_target',
			format(ret_sql, paid || jsonb_build_object('grant_id', pay))),
		('grant of another customer', '23514', 'customer_order_returns_grant_lineage',
			format(ret_sql, paid || jsonb_build_object('grant_id', g_other))),
		('grant used twice', '23505', 'customer_order_returns_grant_key',
			format(ret_sql, paid || jsonb_build_object('grant_id', g_used))),
		('same actor, key and line', '23505', 'customer_order_returns_request_key',
			format(ret_sql, prod_row || '{"idempotency_key":"key"}')),
		('unknown handling', '23514', 'customer_order_returns_handling', format(ret_sql, prod_row || '{"handling":"gift"}')),
		('empty reason', '23514', 'customer_order_returns_reason_text', format(ret_sql, prod_row || '{"reason":""}')),
		('blank reason', '23514', 'customer_order_returns_reason_text', format(ret_sql, prod_row || '{"reason":"  "}')),
		('301 character reason', '23514', 'customer_order_returns_reason_text',
			format(ret_sql, prod_row || jsonb_build_object('reason', repeat('x', 301)))),
		('empty key', '23514', 'customer_order_returns_idempotency_key_length',
			format(ret_sql, prod_row || '{"idempotency_key":""}')),
		('101 character key', '23514', 'customer_order_returns_idempotency_key_length',
			format(ret_sql, prod_row || jsonb_build_object('idempotency_key', repeat('k', 101)))),
		('empty request hash', '23514', 'customer_order_returns_request_hash_length',
			format(ret_sql, prod_row || '{"request_hash":""}')),
		('101 character request hash', '23514', 'customer_order_returns_request_hash_length',
			format(ret_sql, prod_row || jsonb_build_object('request_hash', repeat('h', 101)))),
		('line_no 0', '23514', 'customer_order_returns_line_no_positive', format(ret_sql, prod_row || '{"line_no":0}')),
		('order line of another tenant', '23503', 'customer_order_returns_item_fk',
			format(ret_sql, svc_row || jsonb_build_object('order_item_id', current_setting('test.item_b')))),
		('branch of another tenant', '23503', 'customer_order_returns_branch_fk',
			format(ret_sql, prod_row || jsonb_build_object('branch_id', current_setting('test.branch_b')))),
		('actor of another tenant', '23503', 'customer_order_returns_actor_user_fk',
			format(ret_sql, prod_row || jsonb_build_object('actor_user_id', current_setting('test.user_b')))),
		('grant of another tenant', '23503', 'customer_order_returns_grant_fk',
			format(ret_sql, svc_row || jsonb_build_object('value_vnd', 200000, 'grant_id', current_setting('test.grant_b')))),
		('row of another tenant', '42501', NULL, format(ret_sql, prod_row || jsonb_build_object('tenant_id', b))),
		('update returns', '42501', NULL, 'UPDATE customer_order_returns SET quantity = 1'),
		('delete returns', '42501', NULL, 'DELETE FROM customer_order_returns'),
		('truncate returns', '42501', NULL, 'TRUNCATE customer_order_returns CASCADE')
	) AS v(name, state, con, stmt) LOOP
		got := 'accepted';
		got_constraint := NULL;
		BEGIN
			EXECUTE r.stmt;
		EXCEPTION WHEN OTHERS THEN
			got := SQLSTATE;
			GET STACKED DIAGNOSTICS got_constraint = CONSTRAINT_NAME;
		END;
		IF got <> r.state OR (r.con IS NOT NULL AND got_constraint IS DISTINCT FROM r.con) THEN
			RAISE EXCEPTION '%: expected % %, got % %', r.name, r.state, r.con, got, got_constraint;
		END IF;
	END LOOP;

	-- Accepted: exactly the bought quantity in one statement, paid from the grant of a customer merged into
	-- the order's customer, with the longest reason, key and hash; a service returned for nothing.
	EXECUTE format(many_sql, jsonb_build_array(
		paid || jsonb_build_object('quantity', 2, 'grant_id', g_merged, 'reason', repeat('x', 300),
			'idempotency_key', repeat('k', 100), 'request_hash', repeat('h', 100)),
		prod_row || '{"line_no":2}'));
	EXECUTE format(ret_sql, svc_row);
	SELECT string_agg(n::text, ',' ORDER BY n) INTO got
		FROM (SELECT sum(quantity) AS n FROM customer_order_returns GROUP BY order_item_id) AS s;
	IF got IS DISTINCT FROM '1,1,3,3' THEN RAISE EXCEPTION 'returned quantities: %', got; END IF;

	-- FORCE RLS: context b sees nothing of a.
	PERFORM set_config('app.tenant_id', b::text, true);
	IF EXISTS (SELECT FROM customer_order_returns) THEN
		RAISE EXCEPTION 'tenant b reads returns of tenant a';
	END IF;
END $rules$;

ROLLBACK;
