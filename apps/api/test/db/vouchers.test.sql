-- S32-04 P1: exact owner-side catalog and ACL, CHECK / FK / unique refusals, the archived guard and the
-- TRUNCATE guard of vouchers (migration 0131). Runs as spa_migrator (FORCE RLS applies: app.tenant_id is
-- set per tenant), always rolled back. The voucher columns of customer_order_items are checked in
-- customer-orders-payments.test.sql.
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
		RAISE EXCEPTION 'vouchers suite must run as spa_migrator, not %', current_user;
	END IF;
	FOR r IN SELECT * FROM (VALUES
		('vouchers',
			'id:uuid:t:,tenant_id:uuid:t:,name:text:t:,face_value_vnd:bigint:t:,sale_price_vnd:bigint:t:,valid_days:integer:f:,status:text:t:''active''::text,archived_at:timestamp with time zone:f:,sort_order:integer:t:0,version:integer:t:1,created_by:uuid:t:,updated_by:uuid:t:,created_at:timestamp with time zone:t:now(),updated_at:timestamp with time zone:t:now()',
			'SELECT',
			'id,tenant_id,name,face_value_vnd,sale_price_vnd,valid_days,sort_order,created_by,updated_by',
			'name,face_value_vnd,sale_price_vnd,valid_days,status,archived_at,sort_order,version,updated_by,updated_at',
			'archived_guard:voucher_archived_guard,no_truncate:refuse_truncate')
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
	IF NOT EXISTS (SELECT FROM pg_proc p WHERE p.oid = to_regprocedure('public.voucher_archived_guard()')
			AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog, public']
			AND p.proacl IS NOT NULL)
		OR EXISTS (SELECT FROM pg_proc p, aclexplode(p.proacl) x
			WHERE p.oid = to_regprocedure('public.voucher_archived_guard()') AND x.grantee = 0) THEN
		RAISE EXCEPTION 'function voucher_archived_guard differs';
	END IF;
	SELECT pg_get_expr(indpred, indrelid) INTO got FROM pg_index
		WHERE indexrelid = to_regclass('public.vouchers_name_key') AND indisunique;
	IF got IS DISTINCT FROM '(status = ''active''::text)' THEN
		RAISE EXCEPTION 'vouchers_name_key: %', got;
	END IF;
	IF NOT EXISTS (SELECT FROM pg_index WHERE indexrelid = to_regclass('public.vouchers_name_key')
		AND pg_get_indexdef(indexrelid) LIKE '%(tenant_id, lower(name))%') THEN
		RAISE EXCEPTION 'vouchers_name_key is not on (tenant_id, lower(name))';
	END IF;
	SELECT pg_get_expr(indpred, indrelid) INTO got FROM pg_index
		WHERE indexrelid = to_regclass('public.customer_order_items_voucher_idx');
	IF got IS DISTINCT FROM '(voucher_id IS NOT NULL)' THEN
		RAISE EXCEPTION 'customer_order_items_voucher_idx: %', got;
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
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S3204 ' || label, 's-' || replace(t::text, '-', ''));
		PERFORM set_config('test.user_' || label, gen_random_uuid()::text, true);
		INSERT INTO users (id, tenant_id, full_name, email, status)
			VALUES (current_setting('test.user_' || label)::uuid, t, 'User', label || '-' || t || '@example.test', 'active');
	END LOOP;
END $setup$;

DO $rules$
DECLARE
	a uuid := current_setting('test.a')::uuid;
	b uuid := current_setting('test.b')::uuid;
	us uuid := current_setting('test.user_a')::uuid;
	vou uuid := gen_random_uuid();      -- 'Voucher One', active, valid 365 days
	arch uuid := gen_random_uuid();     -- 'Taken Name', archived; an active 'Taken Name' exists
	arch2 uuid := gen_random_uuid();    -- 'Restore Me', archived, name free
	taken uuid := gen_random_uuid();
	vou_sql text;
	set_sql text;
	r record;
	got text;
	got_constraint text;
BEGIN
	PERFORM set_config('app.tenant_id', a::text, true);
	-- name, face_value_vnd, sale_price_vnd, valid_days, status, archived_at, created_by, updated_by
	vou_sql := format('INSERT INTO vouchers (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days, status, archived_at, created_by, updated_by)
		VALUES (gen_random_uuid(), %L, %%L, %%L, %%L, %%L, %%L, %%L, %%L, %%L)', a);
	set_sql := format('UPDATE vouchers SET %%s WHERE id = %L', vou);

	-- Valid rows: the longest name, the largest values and validity, the smallest values, no validity.
	INSERT INTO vouchers (id, tenant_id, name, face_value_vnd, sale_price_vnd, valid_days, created_by, updated_by)
		VALUES (vou, a, 'Voucher One', 10000000, 7000000, 365, us, us),
			(gen_random_uuid(), a, repeat('y', 120), 2147483647, 2147483647, 3650, us, us),
			(gen_random_uuid(), a, 'Smallest', 1, 1, 1, us, us),
			(gen_random_uuid(), a, 'No validity', 500000, 500000, NULL, us, us),
			(arch, a, 'Taken Name', 1000000, 900000, NULL, us, us),
			(arch2, a, 'Restore Me', 1000000, 900000, 30, us, us);
	UPDATE vouchers SET status = 'archived', archived_at = now() WHERE id IN (arch, arch2);
	INSERT INTO vouchers (id, tenant_id, name, face_value_vnd, sale_price_vnd, created_by, updated_by)
		VALUES (taken, a, 'taken name', 1000000, 900000, us, us);

	-- name, state, constraint (NULL: any), statement. No subquery on vouchers in this list: the loop's
	-- open cursor would hold the table and turn the TRUNCATE refusal into 55006.
	FOR r IN SELECT * FROM (VALUES
		('blank name', '23514', 'vouchers_name_text', format(vou_sql, '  ', 1000, 900, NULL, 'active', NULL, us, us)),
		('empty name', '23514', 'vouchers_name_text', format(vou_sql, '', 1000, 900, NULL, 'active', NULL, us, us)),
		('padded name', '23514', 'vouchers_name_text', format(vou_sql, ' x ', 1000, 900, NULL, 'active', NULL, us, us)),
		('121 character name', '23514', 'vouchers_name_text', format(vou_sql, repeat('x', 121), 1000, 900, NULL, 'active', NULL, us, us)),
		('face value 0', '23514', 'vouchers_face_value_range', format(vou_sql, 'n1', 0, 900, NULL, 'active', NULL, us, us)),
		('face value 2147483648', '23514', 'vouchers_face_value_range', format(vou_sql, 'n2', 2147483648, 900, NULL, 'active', NULL, us, us)),
		('sale price 0', '23514', 'vouchers_sale_price_range', format(vou_sql, 'n3', 1000, 0, NULL, 'active', NULL, us, us)),
		('sale price 2147483648', '23514', 'vouchers_sale_price_range', format(vou_sql, 'n4', 1000, 2147483648, NULL, 'active', NULL, us, us)),
		('valid days 0', '23514', 'vouchers_valid_days_range', format(vou_sql, 'n5', 1000, 900, 0, 'active', NULL, us, us)),
		('valid days 3651', '23514', 'vouchers_valid_days_range', format(vou_sql, 'n6', 1000, 900, 3651, 'active', NULL, us, us)),
		('unknown status', '23514', 'vouchers_status', format(vou_sql, 'n7', 1000, 900, NULL, 'paused', NULL, us, us)),
		('archived without a date', '23514', 'vouchers_archived_pair', format(vou_sql, 'n8', 1000, 900, NULL, 'archived', NULL, us, us)),
		('active with an archive date', '23514', 'vouchers_archived_pair', format(vou_sql, 'n9', 1000, 900, NULL, 'active', '2026-12-01', us, us)),
		('version 0', '23514', 'vouchers_version_positive', format(set_sql, 'version = 0')),
		('creator of another tenant', '23503', 'vouchers_created_by_fk', format(vou_sql, 'n10', 1000, 900, NULL, 'active', NULL, current_setting('test.user_b'), us)),
		('updater of another tenant', '23503', 'vouchers_updated_by_fk', format(vou_sql, 'n11', 1000, 900, NULL, 'active', NULL, us, current_setting('test.user_b'))),
		('same active name in another case', '23505', 'vouchers_name_key', format(vou_sql, 'VOUCHER ONE', 1000, 900, NULL, 'active', NULL, us, us)),
		('voucher row of another tenant', '42501', NULL, format('INSERT INTO vouchers (id, tenant_id, name, face_value_vnd, sale_price_vnd, created_by, updated_by) VALUES (gen_random_uuid(), %L, ''x1'', 1000, 900, %L, %L)', b, us, us)),
		('restore into a taken name', '23505', 'vouchers_name_key', format('UPDATE vouchers SET status = ''active'', archived_at = NULL WHERE id = %L', arch)),
		('rename an archived voucher', '23514', 'voucher_archived', format('UPDATE vouchers SET name = ''Renamed'' WHERE id = %L', arch)),
		('re-price an archived voucher', '23514', 'voucher_archived', format('UPDATE vouchers SET sale_price_vnd = 1 WHERE id = %L', arch2)),
		('change the face value of an archived voucher', '23514', 'voucher_archived', format('UPDATE vouchers SET face_value_vnd = 1 WHERE id = %L', arch2)),
		('change the validity of an archived voucher', '23514', 'voucher_archived', format('UPDATE vouchers SET valid_days = 1 WHERE id = %L', arch2)),
		('restore with another name', '23514', 'voucher_archived', format('UPDATE vouchers SET status = ''active'', archived_at = NULL, name = ''Other'' WHERE id = %L', arch2)),
		('touch an archived voucher', '23514', 'voucher_archived', format('UPDATE vouchers SET version = version + 1 WHERE id = %L', arch2)),
		('truncate vouchers', '42501', NULL, 'TRUNCATE vouchers CASCADE')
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

	-- An archived voucher restores (version, updater and time may move).
	UPDATE vouchers SET status = 'active', archived_at = NULL, version = version + 1, updated_by = us, updated_at = now()
		WHERE id = arch2;
	IF NOT EXISTS (SELECT FROM vouchers WHERE id = arch2 AND status = 'active' AND archived_at IS NULL AND version = 2) THEN
		RAISE EXCEPTION 'restore did not apply';
	END IF;
	-- An active voucher edits, archives and then gives its name to a new active voucher.
	UPDATE vouchers SET name = 'Voucher Uno', sale_price_vnd = 6000000, valid_days = NULL WHERE id = vou;
	UPDATE vouchers SET status = 'archived', archived_at = now() WHERE id = vou;
	INSERT INTO vouchers (id, tenant_id, name, face_value_vnd, sale_price_vnd, created_by, updated_by)
		VALUES (gen_random_uuid(), a, 'voucher uno', 1000000, 900000, us, us);

	-- FORCE RLS: context b sees nothing of a.
	PERFORM set_config('app.tenant_id', b::text, true);
	IF EXISTS (SELECT FROM vouchers WHERE tenant_id = a) THEN
		RAISE EXCEPTION 'tenant b reads vouchers of tenant a';
	END IF;
END $rules$;

ROLLBACK;
