-- S13-01a: exact owner-side catalog and ACL, CHECK / FK / unique refusals, the two guards,
-- append-only and TRUNCATE guards of customer_packages, customer_package_items and
-- customer_package_usages, and the order line FK of migration 0108. Runs as spa_migrator (FORCE RLS
-- applies: app.tenant_id is set per tenant), always rolled back. S31-03 (migration 0133): package kind and
-- validity days. spa_migrator cannot SET ROLE, so "spa_app never updates kind or a customer package's
-- valid_days" is asserted by the column privileges below. S31-04 (migration 0134): expiry ledger rows
-- with the forfeited sessions and the final 'expired' status; days are Asia/Ho_Chi_Minh. S31-06
-- (migration 0136): the two reminder markers, updatable and never inserted by spa_app. S33-01a
-- (migration 0142): conversion and conversion_reversal rows and the balance grant they name.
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
		RAISE EXCEPTION 'customer-packages suite must run as spa_migrator, not %', current_user;
	END IF;
	FOR r IN SELECT * FROM (VALUES
		('customer_packages',
			'id:uuid:t:,tenant_id:uuid:t:,customer_id:uuid:t:,title:text:t:,catalog_package_id:uuid:f:,branch_id:uuid:f:,expires_on:date:f:,reference_price_vnd:bigint:f:,internal_note:text:f:,status:text:t:''active''::text,cancel_reason:text:f:,version:integer:t:1,created_by:uuid:t:,created_at:timestamp with time zone:t:now(),updated_at:timestamp with time zone:t:now(),kind:text:t:''sessions''::text,valid_days:integer:f:,expiring_7_at:timestamp with time zone:f:,expiring_1_at:timestamp with time zone:f:',
			'SELECT',
			'id,tenant_id,customer_id,title,catalog_package_id,branch_id,expires_on,reference_price_vnd,internal_note,created_by,kind,valid_days',
			'title,branch_id,expires_on,reference_price_vnd,internal_note,status,cancel_reason,version,updated_at,expiring_7_at,expiring_1_at',
			'expired_guard:customer_package_expired_guard,no_truncate:refuse_truncate'),
		('customer_package_items',
			'id:uuid:t:,tenant_id:uuid:t:,package_id:uuid:t:,service_id:uuid:t:,sessions_included:smallint:f:,created_at:timestamp with time zone:t:now(),updated_at:timestamp with time zone:t:now(),price_vnd:bigint:f:',
			'SELECT,DELETE',
			'id,tenant_id,package_id,service_id,sessions_included,price_vnd',
			'sessions_included,updated_at',
			'items_guard:customer_package_items_guard,no_truncate:refuse_truncate'),
		('customer_package_usages',
			'id:uuid:t:,tenant_id:uuid:t:,package_id:uuid:t:,package_item_id:uuid:t:,kind:text:t:,appointment_id:uuid:f:,reverses_usage_id:uuid:f:,reason:text:f:,actor_user_id:uuid:f:,created_at:timestamp with time zone:t:clock_timestamp(),sessions:smallint:f:,grant_id:uuid:f:',
			'SELECT',
			'id,tenant_id,package_id,package_item_id,kind,appointment_id,reverses_usage_id,reason,actor_user_id,sessions,grant_id',
			'',
			'append_only:refuse_update_delete,no_truncate:refuse_truncate,usage_guard:customer_package_usage_guard')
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
	FOR r IN SELECT * FROM (VALUES ('customer_package_usage_guard'), ('customer_package_items_guard'),
			('customer_package_expired_guard')) AS v(fn) LOOP
		IF NOT EXISTS (SELECT FROM pg_proc p WHERE p.oid = to_regprocedure('public.' || r.fn || '()')
				AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog, public']
				AND p.proacl IS NOT NULL)
			OR EXISTS (SELECT FROM pg_proc p, aclexplode(p.proacl) x
				WHERE p.oid = to_regprocedure('public.' || r.fn || '()') AND x.grantee = 0) THEN
			RAISE EXCEPTION 'function % differs', r.fn;
		END IF;
	END LOOP;
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conname = 'customer_order_items_package_fk'
		AND conrelid = 'public.customer_order_items'::regclass AND contype = 'f' AND convalidated
		AND confrelid = 'public.customer_packages'::regclass AND confdeltype = 'r') THEN
		RAISE EXCEPTION 'customer_order_items_package_fk differs';
	END IF;
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conname = 'customer_package_usages_grant_fk'
		AND conrelid = 'public.customer_package_usages'::regclass AND contype = 'f' AND convalidated
		AND confrelid = 'public.customer_payments'::regclass AND confdeltype = 'r') THEN
		RAISE EXCEPTION 'customer_package_usages_grant_fk differs';
	END IF;
	SELECT pg_get_expr(indpred, indrelid) INTO got FROM pg_index
		WHERE indexrelid = to_regclass('public.customer_order_items_package_idx');
	IF got IS DISTINCT FROM '(customer_package_id IS NOT NULL)' THEN
		RAISE EXCEPTION 'customer_order_items_package_idx: %', got;
	END IF;
END $catalog$;

DO $setup$
DECLARE
	t uuid;
	label text;
	k text;
BEGIN
	FOREACH label IN ARRAY ARRAY['a', 'b'] LOOP
		t := gen_random_uuid();
		PERFORM set_config('test.' || label, t::text, true);
		PERFORM set_config('app.tenant_id', t::text, true);
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S1301a ' || label, 's-' || replace(t::text, '-', ''));
		FOREACH k IN ARRAY ARRAY['branch', 'user', 'customer', 'service', 'service2', 'appointment', 'package', 'item'] LOOP
			PERFORM set_config('test.' || k || '_' || label, gen_random_uuid()::text, true);
		END LOOP;
		INSERT INTO branches (id, tenant_id, name)
			VALUES (current_setting('test.branch_' || label)::uuid, t, 'Branch');
		INSERT INTO users (id, tenant_id, full_name, email, status)
			VALUES (current_setting('test.user_' || label)::uuid, t, 'User', label || '-' || t || '@example.test', 'active');
		INSERT INTO customers (id, tenant_id, source) VALUES (current_setting('test.customer_' || label)::uuid, t, 'manual');
		INSERT INTO services (id, tenant_id, name, duration_minutes)
			VALUES (current_setting('test.service_' || label)::uuid, t, 'Service', 30),
				(current_setting('test.service2_' || label)::uuid, t, 'Service 2', 30);
		INSERT INTO branch_services (tenant_id, branch_id, service_id)
			VALUES (t, current_setting('test.branch_' || label)::uuid, current_setting('test.service_' || label)::uuid);
		INSERT INTO branch_performers (tenant_id, branch_id, user_id)
			VALUES (t, current_setting('test.branch_' || label)::uuid, current_setting('test.user_' || label)::uuid);
		INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
				starts_at, ends_at, blocked_until, status, source, created_by)
			VALUES (current_setting('test.appointment_' || label)::uuid, t,
				current_setting('test.customer_' || label)::uuid, current_setting('test.branch_' || label)::uuid,
				current_setting('test.service_' || label)::uuid, current_setting('test.user_' || label)::uuid,
				now() - interval '1 hour', now(), now(), 'completed', 'staff', current_setting('test.user_' || label)::uuid);
		INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
			VALUES (current_setting('test.package_' || label)::uuid, t, current_setting('test.customer_' || label)::uuid,
				'Package', current_setting('test.user_' || label)::uuid);
		INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
			VALUES (current_setting('test.item_' || label)::uuid, t, current_setting('test.package_' || label)::uuid,
				current_setting('test.service_' || label)::uuid, 3);
	END LOOP;
END $setup$;

DO $rules$
DECLARE
	a uuid := current_setting('test.a')::uuid;
	br uuid := current_setting('test.branch_a')::uuid;
	us uuid := current_setting('test.user_a')::uuid;
	cu uuid := current_setting('test.customer_a')::uuid;
	svc uuid := current_setting('test.service_a')::uuid;
	svc2 uuid := current_setting('test.service2_a')::uuid;
	appt uuid := current_setting('test.appointment_a')::uuid;
	pkg uuid := current_setting('test.package_a')::uuid;
	item uuid := current_setting('test.item_a')::uuid;
	one uuid := gen_random_uuid();
	one_item uuid := gen_random_uuid();
	unused uuid := gen_random_uuid();
	unused_item uuid := gen_random_uuid();
	ord uuid := gen_random_uuid();
	used_id uuid := gen_random_uuid();
	manual_id uuid := gen_random_uuid();
	reversal_id uuid := gen_random_uuid();
	only_id uuid := gen_random_uuid();
	timed uuid := gen_random_uuid();
	timed_item uuid := gen_random_uuid();
	timed_use uuid := gen_random_uuid();
	kind_sql text;
	pkg_sql text;
	item_sql text;
	price_sql text;
	use_sql text;
	order_sql text;
	set_sql text;
	r record;
	got text;
	got_constraint text;
BEGIN
	PERFORM set_config('app.tenant_id', a::text, true);
	-- customer_id, title, branch_id, price, note, created_by
	pkg_sql := format('INSERT INTO customer_packages (id, tenant_id, customer_id, title, branch_id, reference_price_vnd, internal_note, created_by)
		VALUES (gen_random_uuid(), %L, %%L, %%L, %%L, %%L, %%L, %%L)', a);
	-- kind, valid_days, expires_on
	kind_sql := format('INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by, kind, valid_days, expires_on)
		VALUES (gen_random_uuid(), %L, %L, ''kind'', %L, %%L, %%L, %%L)', a, cu, us);
	-- package_id, service_id, sessions
	item_sql := format('INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
		VALUES (gen_random_uuid(), %L, %%L, %%L, %%s)', a);
	-- package_id, service_id, line price
	price_sql := format('INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included, price_vnd)
		VALUES (gen_random_uuid(), %L, %%L, %%L, 1, %%s)', a);
	-- id, package_id, item_id, kind, appointment_id, reverses_usage_id, reason, actor
	use_sql := format('INSERT INTO customer_package_usages (tenant_id, id, package_id, package_item_id, kind, appointment_id, reverses_usage_id, reason, actor_user_id)
		VALUES (%L, %%L, %%L, %%L, %%L, %%L, %%L, %%L, %%L)', a);
	order_sql := format('INSERT INTO customer_order_items (id, tenant_id, order_id, kind, customer_package_id, unit_price_vnd)
		VALUES (gen_random_uuid(), %L, %L, ''package'', %%L, 1)', a, ord);
	set_sql := format('UPDATE customer_packages SET %%s WHERE id = %L', pkg);

	INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
		VALUES (one, a, cu, repeat('x', 120), us), (unused, a, cu, 'Unused', us);
	INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
		VALUES (one_item, a, one, svc, 1), (unused_item, a, unused, svc, 100);
	-- A time package has lines without a session count; 1 and 3650 validity days are the bounds.
	INSERT INTO customer_packages (id, tenant_id, customer_id, title, kind, valid_days, expires_on, created_by)
		VALUES (timed, a, cu, 'Timed', 'time', 1, current_date + 1, us);
	INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
		VALUES (timed_item, a, timed, svc, NULL);
	EXECUTE format(kind_sql, 'time', 3650, current_date + 3650);
	EXECUTE format(kind_sql, 'sessions', 1, NULL);
	EXECUTE format(kind_sql, 'sessions', 3650, NULL);
	INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by) VALUES (ord, a, cu, br, us);
	EXECUTE format(order_sql, pkg);
	-- pkg (3 sessions): one auto use, two manual uses, one of them reversed. one (1 session): used up.
	EXECUTE format(use_sql, used_id, pkg, item, 'auto', appt, NULL, NULL, NULL);
	EXECUTE format(use_sql, manual_id, pkg, item, 'manual_use', NULL, NULL, repeat('x', 300), us);
	EXECUTE format(use_sql, gen_random_uuid(), pkg, item, 'manual_use', NULL, NULL, 'why', us);
	EXECUTE format(use_sql, reversal_id, pkg, item, 'manual_reversal', NULL, manual_id, 'why', us);
	EXECUTE format(use_sql, only_id, one, one_item, 'manual_use', NULL, NULL, 'why', us);

	-- name, state, constraint (NULL: any), statement. No subquery on a package table in this list: the loop's
	-- open cursor would hold the table and turn the TRUNCATE refusals into 55006.
	FOR r IN SELECT * FROM (VALUES
		('blank title', '23514', NULL, format(pkg_sql, cu, '  ', NULL, NULL, NULL, us)),
		('long title', '23514', NULL, format(pkg_sql, cu, repeat('x', 121), NULL, NULL, NULL, us)),
		('negative price', '23514', NULL, format(pkg_sql, cu, 't', NULL, -1, NULL, us)),
		('long note', '23514', NULL, format(pkg_sql, cu, 't', NULL, NULL, repeat('x', 501), us)),
		('unknown status', '23514', NULL, format(set_sql, 'status = ''paid''')),
		('cancelled without reason', '23514', NULL, format(set_sql, 'status = ''cancelled''')),
		('active with reason', '23514', NULL, format(set_sql, 'cancel_reason = ''why''')),
		('blank cancel reason', '23514', NULL, format(set_sql, 'status = ''cancelled'', cancel_reason = '' ''')),
		('long cancel reason', '23514', NULL, format(set_sql, 'status = ''cancelled'', cancel_reason = repeat(''x'', 301)')),
		('version 0', '23514', NULL, format(set_sql, 'version = 0')),
		('customer of another tenant', '23503', NULL, format(pkg_sql, current_setting('test.customer_b'), 't', NULL, NULL, NULL, us)),
		('branch of another tenant', '23503', NULL, format(pkg_sql, cu, 't', current_setting('test.branch_b'), NULL, NULL, us)),
		('creator of another tenant', '23503', NULL, format(pkg_sql, cu, 't', NULL, NULL, NULL, current_setting('test.user_b'))),
		('unknown package kind', '23514', 'customer_packages_kind', format(kind_sql, 'monthly', NULL, NULL)),
		('0 valid days', '23514', 'customer_packages_valid_days_range', format(kind_sql, 'sessions', 0, NULL)),
		('3651 valid days', '23514', 'customer_packages_valid_days_range', format(kind_sql, 'sessions', 3651, NULL)),
		('time package without an expiry date', '23514', 'customer_packages_time_expiry', format(kind_sql, 'time', 30, NULL)),
		('time package without valid days', '23514', 'customer_packages_time_expiry', format(kind_sql, 'time', NULL, current_date)),
		('session count on a time line', '23514', 'customer_package_items_sessions_kind', format(item_sql, timed, svc2, 1)),
		('session count set on a time line', '23514', 'customer_package_items_sessions_kind', format('UPDATE customer_package_items SET sessions_included = 1 WHERE id = %L', timed_item)),
		('sessions line without a count', '23514', 'customer_package_items_sessions_kind', format(item_sql, unused, svc2, 'NULL')),
		('count removed from a sessions line', '23514', 'customer_package_items_sessions_kind', format('UPDATE customer_package_items SET sessions_included = NULL WHERE id = %L', unused_item)),
		('0 sessions', '23514', NULL, format(item_sql, unused, svc2, 0)),
		('101 sessions', '23514', NULL, format(item_sql, unused, svc2, 101)),
		('negative line price', '23514', 'customer_package_items_price_check', format(price_sql, unused, svc2, -1)),
		('line price over the cap', '23514', 'customer_package_items_price_check', format(price_sql, unused, svc2, 2147483648)),
		('duplicate service', '23505', NULL, format(item_sql, unused, svc, 1)),
		('service of another tenant', '23503', NULL, format(item_sql, unused, current_setting('test.service_b'), 1)),
		('package of another tenant', '23503', NULL, format(item_sql, current_setting('test.package_b'), svc2, 1)),
		('unknown kind', '23514', NULL, format(use_sql, gen_random_uuid(), unused, unused_item, 'refund', NULL, NULL, 'why', us)),
		('auto without appointment', '23514', NULL, format(use_sql, gen_random_uuid(), pkg, item, 'auto', NULL, NULL, NULL, NULL)),
		('auto with actor', '23514', NULL, format(use_sql, gen_random_uuid(), pkg, item, 'auto', appt, NULL, NULL, us)),
		('auto with reason', '23514', NULL, format(use_sql, gen_random_uuid(), pkg, item, 'auto', appt, NULL, 'why', NULL)),
		('manual without actor', '23514', NULL, format(use_sql, gen_random_uuid(), pkg, item, 'manual_use', NULL, NULL, 'why', NULL)),
		('manual without reason', '23514', NULL, format(use_sql, gen_random_uuid(), pkg, item, 'manual_use', NULL, NULL, NULL, us)),
		('manual with appointment', '23514', NULL, format(use_sql, gen_random_uuid(), pkg, item, 'manual_use', appt, NULL, 'why', us)),
		('manual with reverses', '23514', NULL, format(use_sql, gen_random_uuid(), pkg, item, 'manual_use', NULL, used_id, 'why', us)),
		('reversal without original', '23514', NULL, format(use_sql, gen_random_uuid(), pkg, item, 'manual_reversal', NULL, NULL, 'why', us)),
		('blank reason', '23514', NULL, format(use_sql, gen_random_uuid(), pkg, item, 'manual_use', NULL, NULL, '  ', us)),
		('long reason', '23514', NULL, format(use_sql, gen_random_uuid(), pkg, item, 'manual_use', NULL, NULL, repeat('x', 301), us)),
		('item of another package', '23503', NULL, format(use_sql, gen_random_uuid(), pkg, one_item, 'manual_use', NULL, NULL, 'why', us)),
		('second auto of an appointment', '23505', 'customer_package_usages_auto_key', format(use_sql, gen_random_uuid(), pkg, item, 'auto', appt, NULL, NULL, NULL)),
		('second reversal', '23505', 'customer_package_usages_reverses_key', format(use_sql, gen_random_uuid(), pkg, item, 'manual_reversal', NULL, manual_id, 'again', us)),
		('over the cap', '23514', 'customer_package_usage_cap', format(use_sql, gen_random_uuid(), one, one_item, 'manual_use', NULL, NULL, 'why', us)),
		('reversal with nothing used', '23514', 'customer_package_usage_cap', format(use_sql, gen_random_uuid(), unused, unused_item, 'manual_reversal', NULL, only_id, 'why', us)),
		('reversal of a reversal', '23514', 'customer_package_reversal_of_reversal', format(use_sql, gen_random_uuid(), pkg, item, 'manual_reversal', NULL, reversal_id, 'why', us)),
		('update lines in use', '23514', 'customer_package_items_in_use', format('UPDATE customer_package_items SET sessions_included = 9 WHERE id = %L', item)),
		('delete lines in use', '23514', 'customer_package_items_in_use', format('DELETE FROM customer_package_items WHERE id = %L', item)),
		('add a line in use', '23514', 'customer_package_items_in_use', format(item_sql, pkg, svc2, 1)),
		('unknown order package', '23503', 'customer_order_items_package_fk', format(order_sql, gen_random_uuid())),
		('order package of another tenant', '23503', 'customer_order_items_package_fk', format(order_sql, current_setting('test.package_b'))),
		('update usages', '42501', NULL, 'UPDATE customer_package_usages SET reason = ''x'''),
		('delete usages', '42501', NULL, 'DELETE FROM customer_package_usages'),
		('truncate packages', '42501', NULL, 'TRUNCATE customer_packages CASCADE'),
		('truncate items', '42501', NULL, 'TRUNCATE customer_package_items CASCADE'),
		('truncate usages', '42501', NULL, 'TRUNCATE customer_package_usages')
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

	-- A time line has no cap: uses are still counted and one can be given back.
	EXECUTE format(use_sql, timed_use, timed, timed_item, 'manual_use', NULL, NULL, 'why', us);
	EXECUTE format(use_sql, gen_random_uuid(), timed, timed_item, 'manual_use', NULL, NULL, 'why', us);
	EXECUTE format(use_sql, gen_random_uuid(), timed, timed_item, 'manual_reversal', NULL, timed_use, 'why', us);
	-- A free line is a valid price.
	EXECUTE format(price_sql, unused, svc2, 0);
	-- Unused lines stay editable; a completed or cancelled package takes no new use.
	UPDATE customer_package_items SET sessions_included = 2, updated_at = now() WHERE package_id = unused;
	DELETE FROM customer_package_items WHERE package_id = unused;
	UPDATE customer_packages SET status = 'completed' WHERE id = pkg;
	BEGIN
		EXECUTE format(use_sql, gen_random_uuid(), pkg, item, 'manual_use', NULL, NULL, 'why', us);
		RAISE EXCEPTION 'completed package took a use';
	EXCEPTION WHEN check_violation THEN
		GET STACKED DIAGNOSTICS got_constraint = CONSTRAINT_NAME;
		IF got_constraint <> 'customer_package_not_active' THEN RAISE; END IF;
	END;
	-- A completed package still gives a session back.
	EXECUTE format(use_sql, gen_random_uuid(), pkg, item, 'manual_reversal', NULL, used_id, 'why', us);
	UPDATE customer_packages SET status = 'cancelled', cancel_reason = 'why' WHERE id = one;
	BEGIN
		EXECUTE format(use_sql, gen_random_uuid(), one, one_item, 'manual_reversal', NULL, only_id, 'why', us);
		RAISE EXCEPTION 'cancelled package took a reversal';
	EXCEPTION WHEN check_violation THEN
		GET STACKED DIAGNOSTICS got_constraint = CONSTRAINT_NAME;
		IF got_constraint <> 'customer_package_not_active' THEN RAISE; END IF;
	END;

	-- FORCE RLS: context b sees nothing of a.
	PERFORM set_config('app.tenant_id', current_setting('test.b'), true);
	IF EXISTS (SELECT FROM customer_packages WHERE tenant_id = a)
		OR EXISTS (SELECT FROM customer_package_items WHERE tenant_id = a)
		OR EXISTS (SELECT FROM customer_package_usages WHERE tenant_id = a) THEN
		RAISE EXCEPTION 'tenant b reads rows of tenant a';
	END IF;
END $rules$;

DO $expiry$
DECLARE
	a uuid := current_setting('test.a')::uuid;
	us uuid := current_setting('test.user_a')::uuid;
	cu uuid := current_setting('test.customer_a')::uuid;
	svc uuid := current_setting('test.service_a')::uuid;
	svc2 uuid := current_setting('test.service2_a')::uuid;
	appt uuid := current_setting('test.appointment_a')::uuid;
	-- The same clock and zone as the guards.
	today date := (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
	due uuid := gen_random_uuid();
	due_item uuid := gen_random_uuid();
	full_item uuid := gen_random_uuid();
	timed uuid := gen_random_uuid();
	timed_item uuid := gen_random_uuid();
	same_day uuid := gen_random_uuid();
	same_day_item uuid := gen_random_uuid();
	later uuid := gen_random_uuid();
	later_item uuid := gen_random_uuid();
	undated uuid := gen_random_uuid();
	undated_item uuid := gen_random_uuid();
	done uuid := gen_random_uuid();
	done_item uuid := gen_random_uuid();
	spare uuid := gen_random_uuid();
	spare_item uuid := gen_random_uuid();
	due_use uuid := gen_random_uuid();
	due_expiry uuid := gen_random_uuid();
	use_sql text;
	set_sql text;
	r record;
	got text;
	got_constraint text;
	n integer;
BEGIN
	PERFORM set_config('app.tenant_id', a::text, true);
	-- id, package_id, item_id, kind, appointment_id, reverses_usage_id, reason, actor, sessions
	use_sql := format('INSERT INTO customer_package_usages (tenant_id, id, package_id, package_item_id, kind, appointment_id, reverses_usage_id, reason, actor_user_id, sessions)
		VALUES (%L, %%L, %%L, %%L, %%L, %%L, %%L, %%L, %%L, %%L)', a);
	-- assignments, package id
	set_sql := 'UPDATE customer_packages SET %s WHERE id = %L';

	INSERT INTO customer_packages (id, tenant_id, customer_id, title, expires_on, created_by)
		VALUES (due, a, cu, 'Due', today - 1, us), (same_day, a, cu, 'Same day', today, us),
			(later, a, cu, 'Later', today + 1, us), (undated, a, cu, 'Undated', NULL, us),
			(done, a, cu, 'Done', today - 1, us), (spare, a, cu, 'Spare', today - 30, us);
	INSERT INTO customer_packages (id, tenant_id, customer_id, title, kind, valid_days, expires_on, created_by)
		VALUES (timed, a, cu, 'Timed due', 'time', 1, today - 1, us);
	INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
		VALUES (due_item, a, due, svc, 3), (full_item, a, due, svc2, 1), (timed_item, a, timed, svc, NULL),
			(same_day_item, a, same_day, svc, 1), (later_item, a, later, svc, 1),
			(undated_item, a, undated, svc, 1), (done_item, a, done, svc, 1), (spare_item, a, spare, svc, 1);
	UPDATE customer_packages SET status = 'completed' WHERE id = done;
	-- due_item: 1 of 3 used; full_item and the time line: used once.
	EXECUTE format(use_sql, due_use, due, due_item, 'manual_use', NULL, NULL, 'why', us, NULL);
	EXECUTE format(use_sql, gen_random_uuid(), due, full_item, 'manual_use', NULL, NULL, 'why', us, NULL);
	EXECUTE format(use_sql, gen_random_uuid(), timed, timed_item, 'manual_use', NULL, NULL, 'why', us, NULL);

	-- Run in order. name, state ('accepted' or SQLSTATE), constraint (NULL: any), statement.
	FOR r IN SELECT * FROM (VALUES
		('expiry of more than what is left', '23514', 'customer_package_expiry_sessions', format(use_sql, gen_random_uuid(), due, due_item, 'expiry', NULL, NULL, NULL, NULL, 3)),
		('expiry of less than what is left', '23514', 'customer_package_expiry_sessions', format(use_sql, gen_random_uuid(), due, due_item, 'expiry', NULL, NULL, NULL, NULL, 1)),
		('expiry without sessions', '23514', 'customer_package_expiry_sessions', format(use_sql, gen_random_uuid(), due, due_item, 'expiry', NULL, NULL, NULL, NULL, NULL)),
		('expiry of a used up line with a session', '23514', 'customer_package_expiry_sessions', format(use_sql, gen_random_uuid(), due, full_item, 'expiry', NULL, NULL, NULL, NULL, 1)),
		('expiry of a time line with a session', '23514', 'customer_package_expiry_sessions', format(use_sql, gen_random_uuid(), timed, timed_item, 'expiry', NULL, NULL, NULL, NULL, 1)),
		('expiry on the last day', '23514', 'customer_package_not_expired', format(use_sql, gen_random_uuid(), same_day, same_day_item, 'expiry', NULL, NULL, NULL, NULL, 1)),
		('expiry before the last day', '23514', 'customer_package_not_expired', format(use_sql, gen_random_uuid(), later, later_item, 'expiry', NULL, NULL, NULL, NULL, 1)),
		('expiry without an expiry date', '23514', 'customer_package_not_expired', format(use_sql, gen_random_uuid(), undated, undated_item, 'expiry', NULL, NULL, NULL, NULL, 1)),
		('expiry of a completed package', '23514', 'customer_package_not_active', format(use_sql, gen_random_uuid(), done, done_item, 'expiry', NULL, NULL, NULL, NULL, 1)),
		('manual use with sessions', '23514', 'customer_package_usages_sessions_shape', format(use_sql, gen_random_uuid(), later, later_item, 'manual_use', NULL, NULL, 'why', us, 1)),
		('auto with sessions', '23514', 'customer_package_usages_sessions_shape', format(use_sql, gen_random_uuid(), later, later_item, 'auto', appt, NULL, NULL, NULL, 1)),
		('101 forfeited sessions', '23514', 'customer_package_usages_sessions_range', format(use_sql, gen_random_uuid(), later, later_item, 'manual_use', NULL, NULL, 'why', us, 101)),
		('negative forfeited sessions', '23514', 'customer_package_usages_sessions_range', format(use_sql, gen_random_uuid(), later, later_item, 'manual_use', NULL, NULL, 'why', us, -1)),
		('expiry with an actor', '23514', 'customer_package_usages_actor_shape', format(use_sql, gen_random_uuid(), due, due_item, 'expiry', NULL, NULL, NULL, us, 2)),
		('expiry with a reason', '23514', 'customer_package_usages_reason_shape', format(use_sql, gen_random_uuid(), due, due_item, 'expiry', NULL, NULL, 'why', NULL, 2)),
		('expire on the last day', '23514', 'customer_package_expire_invalid', format(set_sql, 'status = ''expired''', same_day)),
		('expire before the last day', '23514', 'customer_package_expire_invalid', format(set_sql, 'status = ''expired''', later)),
		('expire without an expiry date', '23514', 'customer_package_expire_invalid', format(set_sql, 'status = ''expired''', undated)),
		('expire a completed package', '23514', 'customer_package_expire_invalid', format(set_sql, 'status = ''expired''', done)),
		('expiry of what is left', 'accepted', NULL, format(use_sql, due_expiry, due, due_item, 'expiry', NULL, NULL, NULL, NULL, 2)),
		('expiry of a used up line', 'accepted', NULL, format(use_sql, gen_random_uuid(), due, full_item, 'expiry', NULL, NULL, NULL, NULL, 0)),
		('expiry of a time line', 'accepted', NULL, format(use_sql, gen_random_uuid(), timed, timed_item, 'expiry', NULL, NULL, NULL, NULL, 0)),
		-- An expiry row is not a use: what is left is still 2, so only the unique index refuses.
		('second expiry of a line', '23505', 'customer_package_usages_expiry_key', format(use_sql, gen_random_uuid(), due, due_item, 'expiry', NULL, NULL, NULL, NULL, 2)),
		('reversal of an expiry', '23514', 'customer_package_reversal_of_expiry', format(use_sql, gen_random_uuid(), due, due_item, 'manual_reversal', NULL, due_expiry, 'why', us, NULL)),
		('update an expiry row', '42501', NULL, format('UPDATE customer_package_usages SET sessions = 1 WHERE id = %L', due_expiry)),
		('delete an expiry row', '42501', NULL, format('DELETE FROM customer_package_usages WHERE id = %L', due_expiry)),
		('expire a package past its last day', 'accepted', NULL, format(set_sql, 'status = ''expired''', due)),
		('expire a time package past its last day', 'accepted', NULL, format(set_sql, 'status = ''expired''', timed)),
		('reopen an expired package', '23514', 'customer_package_expired_final', format(set_sql, 'status = ''active''', due)),
		('complete an expired package', '23514', 'customer_package_expired_final', format(set_sql, 'status = ''completed''', due)),
		('cancel an expired package', '23514', 'customer_package_expired_final', format(set_sql, 'status = ''cancelled'', cancel_reason = ''why''', due)),
		('extend an expired package', '23514', 'customer_package_expired_final', format(set_sql, format('expires_on = %L', today + 30), due)),
		('remove the expiry date of an expired package', '23514', 'customer_package_expired_final', format(set_sql, 'expires_on = NULL', due)),
		('rename an expired package', 'accepted', NULL, format(set_sql, 'title = ''Renamed''', due)),
		('manual use of an expired package', '23514', 'customer_package_not_active', format(use_sql, gen_random_uuid(), due, due_item, 'manual_use', NULL, NULL, 'why', us, NULL)),
		('auto use of an expired package', '23514', 'customer_package_not_active', format(use_sql, gen_random_uuid(), due, due_item, 'auto', appt, NULL, NULL, NULL, NULL)),
		('reversal of a use in an expired package', '23514', 'customer_package_not_active', format(use_sql, gen_random_uuid(), due, due_item, 'manual_reversal', NULL, due_use, 'why', us, NULL)),
		('reversal of an expiry in an expired package', '23514', 'customer_package_not_active', format(use_sql, gen_random_uuid(), due, due_item, 'manual_reversal', NULL, due_expiry, 'why', us, NULL))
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

	-- FORCE RLS: context b neither sees, expires nor writes an expirable package of a.
	PERFORM set_config('app.tenant_id', current_setting('test.b'), true);
	IF EXISTS (SELECT FROM customer_packages WHERE tenant_id = a)
		OR EXISTS (SELECT FROM customer_package_usages WHERE tenant_id = a) THEN
		RAISE EXCEPTION 'tenant b reads expiry rows of tenant a';
	END IF;
	UPDATE customer_packages SET status = 'expired' WHERE id = spare;
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 0 THEN RAISE EXCEPTION 'tenant b expired a package of tenant a'; END IF;
	BEGIN
		EXECUTE format(use_sql, gen_random_uuid(), spare, spare_item, 'expiry', NULL, NULL, NULL, NULL, 1);
		RAISE EXCEPTION 'tenant b wrote an expiry row of tenant a';
	EXCEPTION WHEN insufficient_privilege THEN
		NULL;
	END;
END $expiry$;

DO $conversion$
DECLARE
	a uuid := current_setting('test.a')::uuid;
	br uuid := current_setting('test.branch_a')::uuid;
	us uuid := current_setting('test.user_a')::uuid;
	cu uuid := current_setting('test.customer_a')::uuid;
	svc uuid := current_setting('test.service_a')::uuid;
	svc2 uuid := current_setting('test.service2_a')::uuid;
	-- The same clock and zone as the guard.
	today date := (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
	merged uuid := gen_random_uuid();
	stranger uuid := gen_random_uuid();
	pkg uuid := gen_random_uuid();
	item uuid := gen_random_uuid();
	item2 uuid := gen_random_uuid();
	timed uuid := gen_random_uuid();
	timed_item uuid := gen_random_uuid();
	late uuid := gen_random_uuid();
	late_item uuid := gen_random_uuid();
	last_day uuid := gen_random_uuid();
	last_day_item uuid := gen_random_uuid();
	done uuid := gen_random_uuid();
	done_item uuid := gen_random_uuid();
	good uuid := gen_random_uuid();
	merged_grant uuid := gen_random_uuid();
	other_source uuid := gen_random_uuid();
	foreign_grant uuid := gen_random_uuid();
	paid uuid := gen_random_uuid();
	conv uuid := gen_random_uuid();
	conv_free uuid := gen_random_uuid();
	conv_merged uuid := gen_random_uuid();
	conv_back uuid := gen_random_uuid();
	manual uuid := gen_random_uuid();
	conv_sql text;
	close_sql text;
	r record;
	got text;
	got_constraint text;
BEGIN
	PERFORM set_config('app.tenant_id', a::text, true);
	-- id, package_id, item_id, kind, reverses_usage_id, sessions, grant_id
	conv_sql := format('INSERT INTO customer_package_usages (tenant_id, reason, actor_user_id, id, package_id, package_item_id, kind, reverses_usage_id, sessions, grant_id)
		VALUES (%L, ''why'', %L, %%L, %%L, %%L, %%L, %%L, %%L, %%L)', a, us);
	-- grant_id, close_reason
	close_sql := format('INSERT INTO customer_payments (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, grant_id, close_reason, actor_user_id)
		VALUES (gen_random_uuid(), %L, %L, %L, 100, ''grant'', ''grant_close'', %%L, %%L, %L)', a, cu, br, us);

	INSERT INTO customers (id, tenant_id, source) VALUES (merged, a, 'manual'), (stranger, a, 'manual');
	UPDATE customers SET merged_into_id = cu, merged_at = now() WHERE id = merged;
	INSERT INTO customer_packages (id, tenant_id, customer_id, title, expires_on, created_by)
		VALUES (pkg, a, cu, 'Convert', NULL, us), (late, a, cu, 'Late', today - 1, us),
			(last_day, a, cu, 'Last day', today, us), (done, a, cu, 'Done', NULL, us);
	INSERT INTO customer_packages (id, tenant_id, customer_id, title, kind, valid_days, expires_on, created_by)
		VALUES (timed, a, cu, 'Timed convert', 'time', 30, today + 30, us);
	INSERT INTO customer_package_items (id, tenant_id, package_id, service_id, sessions_included)
		VALUES (item, a, pkg, svc, 5), (item2, a, pkg, svc2, 4), (timed_item, a, timed, svc, NULL),
			(late_item, a, late, svc, 5), (last_day_item, a, last_day, svc, 5), (done_item, a, done, svc, 5);
	UPDATE customer_packages SET status = 'completed' WHERE id = done;
	INSERT INTO customer_payments (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, grant_source, reason, actor_user_id)
		VALUES (good, a, cu, br, 100, 'grant', 'grant', 'session_conversion', 'why', us),
			(merged_grant, a, merged, br, 100, 'grant', 'grant', 'session_conversion', 'why', us),
			(other_source, a, cu, br, 100, 'grant', 'grant', 'adjustment', 'why', us),
			(foreign_grant, a, stranger, br, 100, 'grant', 'grant', 'session_conversion', 'why', us),
			(paid, a, cu, br, 100, 'cash', 'payment', NULL, NULL, us);

	-- Run in order. name, state ('accepted' or SQLSTATE), constraint (NULL: any), statement.
	FOR r IN SELECT * FROM (VALUES
		('manual use before converting', 'accepted', NULL, format(conv_sql, manual, pkg, item, 'manual_use', NULL, NULL, NULL)),
		('conversion without sessions', '23514', 'customer_package_usages_sessions_shape', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion', NULL, NULL, NULL)),
		('conversion of 0 sessions', '23514', 'customer_package_usages_conversion_sessions', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion', NULL, 0, NULL)),
		('conversion with an original', '23514', 'customer_package_usages_reversal_shape', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion', manual, 1, NULL)),
		('manual use with a grant', '23514', 'customer_package_usages_grant_shape', format(conv_sql, gen_random_uuid(), pkg, item, 'manual_use', NULL, NULL, good)),
		('conversion without an actor', '23514', 'customer_package_usages_actor_shape', format('INSERT INTO customer_package_usages (id, tenant_id, package_id, package_item_id, kind, sessions, reason) VALUES (gen_random_uuid(), %L, %L, %L, ''conversion'', 1, ''why'')', a, pkg, item)),
		('conversion without a reason', '23514', 'customer_package_usages_reason_shape', format('INSERT INTO customer_package_usages (id, tenant_id, package_id, package_item_id, kind, sessions, actor_user_id) VALUES (gen_random_uuid(), %L, %L, %L, ''conversion'', 1, %L)', a, pkg, item, us)),
		('conversion of a time line', '23514', 'customer_package_not_convertible', format(conv_sql, gen_random_uuid(), timed, timed_item, 'conversion', NULL, 1, NULL)),
		('conversion of a completed package', '23514', 'customer_package_not_active', format(conv_sql, gen_random_uuid(), done, done_item, 'conversion', NULL, 1, NULL)),
		('conversion after the last day', '23514', 'customer_package_not_active', format(conv_sql, gen_random_uuid(), late, late_item, 'conversion', NULL, 1, NULL)),
		('conversion on the last day', 'accepted', NULL, format(conv_sql, gen_random_uuid(), last_day, last_day_item, 'conversion', NULL, 1, NULL)),
		('conversion of more than what is left', '23514', 'customer_package_usage_cap', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion', NULL, 5, NULL)),
		('unknown grant', '23514', 'customer_package_conversion_grant', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion', NULL, 1, gen_random_uuid())),
		('grant of another source', '23514', 'customer_package_conversion_grant', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion', NULL, 1, other_source)),
		('grant of another customer', '23514', 'customer_package_conversion_grant', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion', NULL, 1, foreign_grant)),
		('a payment as the grant', '23514', 'customer_package_conversion_grant', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion', NULL, 1, paid)),
		('conversion with a grant', 'accepted', NULL, format(conv_sql, conv, pkg, item, 'conversion', NULL, 2, good)),
		('second conversion on a grant', '23505', 'customer_package_usages_grant_key', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion', NULL, 1, good)),
		('grant of a merged profile', 'accepted', NULL, format(conv_sql, conv_merged, pkg, item2, 'conversion', NULL, 1, merged_grant)),
		('conversion without a grant', 'accepted', NULL, format(conv_sql, conv_free, pkg, item, 'conversion', NULL, 2, NULL)),
		('manual use of a converted line', '23514', 'customer_package_usage_cap', format(conv_sql, gen_random_uuid(), pkg, item, 'manual_use', NULL, NULL, NULL)),
		('conversion of a converted line', '23514', 'customer_package_usage_cap', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion', NULL, 1, NULL)),
		('conversion reversal of a manual use', '23514', 'customer_package_reversal_target', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion_reversal', manual, 1, NULL)),
		('conversion reversal without an original', '23514', 'customer_package_reversal_target', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion_reversal', NULL, 1, NULL)),
		('manual reversal of a conversion', '23514', 'customer_package_reversal_target', format(conv_sql, gen_random_uuid(), pkg, item, 'manual_reversal', conv_free, NULL, NULL)),
		-- item2 has no use: the target is refused before the count.
		('manual reversal of a conversion on an unused line', '23514', 'customer_package_reversal_target', format(conv_sql, gen_random_uuid(), pkg, item2, 'manual_reversal', conv_merged, NULL, NULL)),
		('conversion reversal of fewer sessions', '23514', 'customer_package_conversion_sessions', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion_reversal', conv_free, 1, NULL)),
		('conversion reversal without sessions', '23514', 'customer_package_conversion_sessions', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion_reversal', conv_free, NULL, NULL)),
		('conversion reversal on another line', '23503', 'customer_package_usages_reverses_fk', format(conv_sql, gen_random_uuid(), pkg, item2, 'conversion_reversal', conv_free, 2, NULL)),
		('conversion reversal with a grant', '23514', 'customer_package_usages_grant_shape', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion_reversal', conv_free, 2, merged_grant)),
		('conversion reversal while the grant is open', '23514', 'customer_package_conversion_grant_open', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion_reversal', conv, 2, NULL)),
		('expire the merged grant', 'accepted', NULL, format(close_sql, merged_grant, 'expired')),
		('conversion reversal of an expired grant', '23514', 'customer_package_conversion_grant_open', format(conv_sql, gen_random_uuid(), pkg, item2, 'conversion_reversal', conv_merged, 1, NULL)),
		('void the grant', 'accepted', NULL, format(close_sql, good, 'voided')),
		('conversion reversal of a voided grant', 'accepted', NULL, format(conv_sql, conv_back, pkg, item, 'conversion_reversal', conv, 2, NULL)),
		('second reversal of a conversion', '23505', 'customer_package_usages_reverses_key', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion_reversal', conv, 2, NULL)),
		('manual reversal of a conversion reversal', '23514', 'customer_package_reversal_target', format(conv_sql, gen_random_uuid(), pkg, item, 'manual_reversal', conv_back, NULL, NULL)),
		('conversion reversal of a conversion reversal', '23514', 'customer_package_reversal_target', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion_reversal', conv_back, 2, NULL)),
		('use of a session given back', 'accepted', NULL, format(conv_sql, gen_random_uuid(), pkg, item, 'manual_use', NULL, NULL, NULL)),
		('pass the last day', 'accepted', NULL, format('UPDATE customer_packages SET expires_on = %L WHERE id = %L', today - 1, pkg)),
		-- 5 sessions: 2 used, 2 still converted.
		('expiry that ignores the conversion', '23514', 'customer_package_expiry_sessions', format('INSERT INTO customer_package_usages (id, tenant_id, package_id, package_item_id, kind, sessions) VALUES (gen_random_uuid(), %L, %L, %L, ''expiry'', 3)', a, pkg, item)),
		('expiry of what is left after converting', 'accepted', NULL, format('INSERT INTO customer_package_usages (id, tenant_id, package_id, package_item_id, kind, sessions) VALUES (gen_random_uuid(), %L, %L, %L, ''expiry'', 1)', a, pkg, item)),
		('expire the converted package', 'accepted', NULL, format('UPDATE customer_packages SET status = ''expired'' WHERE id = %L', pkg)),
		('conversion reversal in an expired package', '23514', 'customer_package_not_active', format(conv_sql, gen_random_uuid(), pkg, item, 'conversion_reversal', conv_free, 2, NULL))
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

	-- FORCE RLS: context b cannot write a conversion of tenant a.
	PERFORM set_config('app.tenant_id', current_setting('test.b'), true);
	BEGIN
		EXECUTE format(conv_sql, gen_random_uuid(), last_day, last_day_item, 'conversion', NULL, 1, NULL);
		RAISE EXCEPTION 'tenant b wrote a conversion of tenant a';
	EXCEPTION WHEN insufficient_privilege THEN
		NULL;
	END;
END $conversion$;

ROLLBACK;
