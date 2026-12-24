-- S13-08a: exact owner-side catalog and ACL, CHECK / FK / unique refusals, the two guards,
-- TRUNCATE guards and the catalogue FK of customer_packages (migration 0111): service_packages,
-- service_package_items, portal_packages and service_package_imports. Runs as spa_migrator (FORCE RLS
-- applies: app.tenant_id is set per tenant), always rolled back. S31-03 (migration 0133): package kind and
-- validity days. spa_migrator cannot SET ROLE, so "spa_app never updates kind" is asserted by the column
-- privileges below.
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
		RAISE EXCEPTION 'service-packages suite must run as spa_migrator, not %', current_user;
	END IF;
	FOR r IN SELECT * FROM (VALUES
		('service_packages',
			'id:uuid:t:,tenant_id:uuid:t:,name:text:t:,description:text:f:,image_key:text:f:,reference_price_vnd:bigint:f:,status:text:t:''active''::text,archived_at:timestamp with time zone:f:,sort_order:integer:t:0,version:integer:t:1,created_by:uuid:t:,updated_by:uuid:t:,created_at:timestamp with time zone:t:now(),updated_at:timestamp with time zone:t:now(),kind:text:t:''sessions''::text,valid_days:integer:f:',
			'SELECT',
			'id,tenant_id,name,description,reference_price_vnd,sort_order,created_by,updated_by,kind,valid_days',
			'name,description,image_key,reference_price_vnd,status,archived_at,sort_order,version,updated_by,updated_at,valid_days',
			'archived_guard:service_package_archived_guard,no_truncate:refuse_truncate'),
		('service_package_items',
			'id:uuid:t:,tenant_id:uuid:t:,package_id:uuid:t:,service_id:uuid:t:,sessions_included:smallint:f:,created_at:timestamp with time zone:t:now(),updated_at:timestamp with time zone:t:now()',
			'SELECT,DELETE',
			'id,tenant_id,package_id,service_id,sessions_included',
			'sessions_included,updated_at',
			'items_guard:service_package_items_guard,no_truncate:refuse_truncate'),
		('portal_packages',
			'tenant_id:uuid:t:,package_id:uuid:t:,published:boolean:t:false,public_description:text:f:,sort_order:integer:t:0,version:integer:t:1,updated_by:uuid:t:,created_at:timestamp with time zone:t:now(),updated_at:timestamp with time zone:t:now()',
			'SELECT,INSERT',
			'tenant_id,package_id,published,public_description,sort_order,version,updated_by,created_at,updated_at',
			'published,public_description,sort_order,version,updated_by,updated_at',
			'no_truncate:refuse_truncate'),
		('service_package_imports',
			'id:uuid:t:,tenant_id:uuid:t:,created_by:uuid:t:,confirmed_by:uuid:f:,confirmed_at:timestamp with time zone:f:,status:text:t:''previewed''::text,file_key:text:t:,file_bytes:integer:t:,row_count:integer:t:,preview_valid:integer:t:,preview_duplicate:integer:t:,preview_invalid:integer:t:,processed_rows:integer:t:0,created_count:integer:t:0,updated_count:integer:t:0,invalid_count:integer:t:0,errors:jsonb:t:''[]''::jsonb,failure_code:text:f:,file_expires_at:timestamp with time zone:t:,file_deleted_at:timestamp with time zone:f:,completed_at:timestamp with time zone:f:,version:integer:t:1,created_at:timestamp with time zone:t:now(),updated_at:timestamp with time zone:t:now()',
			'SELECT',
			'id,tenant_id,created_by,file_key,file_bytes,row_count,preview_valid,preview_duplicate,preview_invalid,errors,file_expires_at',
			'confirmed_by,confirmed_at,status,processed_rows,created_count,updated_count,invalid_count,errors,failure_code,file_deleted_at,completed_at,version,updated_at',
			'no_truncate:refuse_truncate')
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
	FOR r IN SELECT * FROM (VALUES ('service_package_archived_guard'), ('service_package_items_guard')) AS v(fn) LOOP
		IF NOT EXISTS (SELECT FROM pg_proc p WHERE p.oid = to_regprocedure('public.' || r.fn || '()')
				AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog, public']
				AND p.proacl IS NOT NULL)
			OR EXISTS (SELECT FROM pg_proc p, aclexplode(p.proacl) x
				WHERE p.oid = to_regprocedure('public.' || r.fn || '()') AND x.grantee = 0) THEN
			RAISE EXCEPTION 'function % differs', r.fn;
		END IF;
	END LOOP;
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conname = 'customer_packages_catalog_package_fk'
		AND conrelid = 'public.customer_packages'::regclass AND contype = 'f' AND convalidated
		AND confrelid = 'public.service_packages'::regclass AND confdeltype = 'r') THEN
		RAISE EXCEPTION 'customer_packages_catalog_package_fk differs';
	END IF;
	SELECT pg_get_expr(indpred, indrelid) INTO got FROM pg_index
		WHERE indexrelid = to_regclass('public.customer_packages_catalog_idx');
	IF got IS DISTINCT FROM '(catalog_package_id IS NOT NULL)' THEN
		RAISE EXCEPTION 'customer_packages_catalog_idx: %', got;
	END IF;
	SELECT pg_get_expr(indpred, indrelid) INTO got FROM pg_index
		WHERE indexrelid = to_regclass('public.service_packages_name_key') AND indisunique;
	IF got IS DISTINCT FROM '(status = ''active''::text)' THEN
		RAISE EXCEPTION 'service_packages_name_key: %', got;
	END IF;
	IF NOT EXISTS (SELECT FROM pg_index WHERE indexrelid = to_regclass('public.service_packages_name_key')
		AND pg_get_indexdef(indexrelid) LIKE '%(tenant_id, lower(name))%') THEN
		RAISE EXCEPTION 'service_packages_name_key is not on (tenant_id, lower(name))';
	END IF;
	-- No import index of the one-running kind: the catalogue import is synchronous.
	IF to_regclass('public.service_package_imports_one_running') IS NOT NULL THEN
		RAISE EXCEPTION 'service_package_imports_one_running must not exist';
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
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S1308a ' || label, 's-' || replace(t::text, '-', ''));
		FOREACH k IN ARRAY ARRAY['user', 'customer', 'service', 'package', 'cpackage'] LOOP
			PERFORM set_config('test.' || k || '_' || label, gen_random_uuid()::text, true);
		END LOOP;
		INSERT INTO users (id, tenant_id, full_name, email, status)
			VALUES (current_setting('test.user_' || label)::uuid, t, 'User', label || '-' || t || '@example.test', 'active');
		INSERT INTO customers (id, tenant_id, source) VALUES (current_setting('test.customer_' || label)::uuid, t, 'manual');
		INSERT INTO services (id, tenant_id, name, duration_minutes)
			VALUES (current_setting('test.service_' || label)::uuid, t, 'Service', 30);
		INSERT INTO service_packages (id, tenant_id, name, created_by, updated_by)
			VALUES (current_setting('test.package_' || label)::uuid, t, 'Package ' || label,
				current_setting('test.user_' || label)::uuid, current_setting('test.user_' || label)::uuid);
		INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
			VALUES (current_setting('test.cpackage_' || label)::uuid, t, current_setting('test.customer_' || label)::uuid,
				'Customer package', current_setting('test.user_' || label)::uuid);
	END LOOP;
END $setup$;

DO $rules$
DECLARE
	a uuid := current_setting('test.a')::uuid;
	b uuid := current_setting('test.b')::uuid;
	us uuid := current_setting('test.user_a')::uuid;
	cpkg uuid := current_setting('test.cpackage_a')::uuid;
	pkg_b uuid := current_setting('test.package_b')::uuid;
	pkg uuid := gen_random_uuid();       -- 'Package One', active, one line (s1)
	pkg_line uuid := gen_random_uuid();
	pkg_full uuid := gen_random_uuid();  -- active, five lines (s1..s5)
	arch uuid := gen_random_uuid();      -- 'Taken Name', archived, one line (s1); an active 'Taken Name' exists
	arch_line uuid := gen_random_uuid();
	arch2 uuid := gen_random_uuid();     -- 'Restore Me', archived, one line (s1), name free
	taken uuid := gen_random_uuid();
	timed uuid := gen_random_uuid();     -- active, kind time, one line (s1) without a session count
	timed_line uuid := gen_random_uuid();
	kind_sql text;
	s uuid[] := ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 6));
	s_arch uuid := gen_random_uuid();
	foreign_image text := format('tenants/%s/portal/%s.png', b, gen_random_uuid());
	good_import_key text := format('tenants/%s/package-imports/%s.xlsx', a, gen_random_uuid());
	pkg_sql text;
	item_sql text;
	portal_sql text;
	import_sql text;
	set_sql text;
	r record;
	got text;
	got_constraint text;
	i integer;
BEGIN
	PERFORM set_config('app.tenant_id', a::text, true);
	-- name, description, price, image_key, status, archived_at, created_by, updated_by
	pkg_sql := format('INSERT INTO service_packages (id, tenant_id, name, description, reference_price_vnd, image_key, status, archived_at, created_by, updated_by)
		VALUES (gen_random_uuid(), %L, %%L, %%L, %%L, %%L, %%L, %%L, %%L, %%L)', a);
	-- name, kind, valid_days
	kind_sql := format('INSERT INTO service_packages (id, tenant_id, name, created_by, updated_by, kind, valid_days)
		VALUES (gen_random_uuid(), %L, %%L, %L, %L, %%L, %%L)', a, us, us);
	-- package_id, service_id, sessions
	item_sql := format('INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
		VALUES (gen_random_uuid(), %L, %%L, %%L, %%s)', a);
	-- package_id, public_description, version, updated_by
	portal_sql := format('INSERT INTO portal_packages (tenant_id, package_id, public_description, version, updated_by)
		VALUES (%L, %%L, %%L, %%s, %%L)', a);
	-- created_by, file_key, file_bytes, row_count, errors (an SQL expression)
	import_sql := format('INSERT INTO service_package_imports (id, tenant_id, created_by, file_key, file_bytes, row_count, preview_valid, preview_duplicate, preview_invalid, errors, file_expires_at)
		VALUES (gen_random_uuid(), %L, %%L, %%L, %%s, %%s, 0, 0, 0, %%s, now() + interval ''1 day'')', a);
	set_sql := format('UPDATE service_packages SET %%s WHERE id = %L', pkg);

	FOR i IN 1..6 LOOP
		INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES (s[i], a, 'Svc ' || i, 30);
	END LOOP;
	INSERT INTO services (id, tenant_id, name, duration_minutes, status, archived_at)
		VALUES (s_arch, a, 'Old service', 30, 'archived', now());

	-- Valid rows: the longest name, an image key of this tenant, price 0, five lines, an archived name
	-- that an active package also holds.
	INSERT INTO service_packages (id, tenant_id, name, description, image_key, reference_price_vnd, created_by, updated_by)
		VALUES (pkg, a, 'Package One', repeat('x', 1000), format('tenants/%s/portal/%s.webp', a, gen_random_uuid()), 0, us, us),
			(pkg_full, a, repeat('y', 120), NULL, NULL, NULL, us, us),
			(arch, a, 'Taken Name', NULL, NULL, NULL, us, us),
			(arch2, a, 'Restore Me', NULL, NULL, NULL, us, us);
	INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
		VALUES (pkg_line, a, pkg, s[1], 1), (arch_line, a, arch, s[1], 100), (gen_random_uuid(), a, arch2, s[1], 2);
	FOR i IN 1..5 LOOP
		INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
			VALUES (gen_random_uuid(), a, pkg_full, s[i], 3);
	END LOOP;
	UPDATE service_packages SET status = 'archived', archived_at = now() WHERE id IN (arch, arch2);
	INSERT INTO service_packages (id, tenant_id, name, created_by, updated_by) VALUES (taken, a, 'taken name', us, us);
	-- A time package has lines without a session count; 1 and 3650 validity days are the bounds.
	INSERT INTO service_packages (id, tenant_id, name, kind, valid_days, created_by, updated_by)
		VALUES (timed, a, 'Timed', 'time', 1, us, us);
	INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included)
		VALUES (timed_line, a, timed, s[1], NULL);
	EXECUTE format(kind_sql, 'Timed long', 'time', 3650);
	EXECUTE format(kind_sql, 'One day', 'sessions', 1);
	EXECUTE format(kind_sql, 'Ten years', 'sessions', 3650);
	INSERT INTO portal_packages (tenant_id, package_id, public_description, updated_by)
		VALUES (a, pkg, repeat('x', 1000), us);
	INSERT INTO service_package_imports (id, tenant_id, created_by, file_key, file_bytes, row_count, preview_valid, preview_duplicate, preview_invalid, file_expires_at)
		VALUES (gen_random_uuid(), a, us, good_import_key, 5242880, 5000, 1, 0, 0, now() + interval '168 hours');
	UPDATE customer_packages SET catalog_package_id = pkg WHERE id = cpkg;

	-- name, state, constraint (NULL: any), statement. No subquery on a catalogue table in this list: the
	-- loop's open cursor would hold the table and turn the TRUNCATE refusals into 55006.
	FOR r IN SELECT * FROM (VALUES
		('blank name', '23514', 'service_packages_name_text', format(pkg_sql, '  ', NULL, NULL, NULL, 'active', NULL, us, us)),
		('empty name', '23514', 'service_packages_name_text', format(pkg_sql, '', NULL, NULL, NULL, 'active', NULL, us, us)),
		('padded name', '23514', 'service_packages_name_text', format(pkg_sql, ' x ', NULL, NULL, NULL, 'active', NULL, us, us)),
		('121 character name', '23514', 'service_packages_name_text', format(pkg_sql, repeat('x', 121), NULL, NULL, NULL, 'active', NULL, us, us)),
		('1001 character description', '23514', 'service_packages_description_length', format(pkg_sql, 'n1', repeat('x', 1001), NULL, NULL, 'active', NULL, us, us)),
		('negative price', '23514', 'service_packages_price_nonneg', format(pkg_sql, 'n2', NULL, -1, NULL, 'active', NULL, us, us)),
		('image key of another tenant', '23514', 'service_packages_image_key_format', format(pkg_sql, 'n3', NULL, NULL, foreign_image, 'active', NULL, us, us)),
		('image key with another extension', '23514', 'service_packages_image_key_format', format(pkg_sql, 'n4', NULL, NULL, format('tenants/%s/portal/%s.gif', a, gen_random_uuid()), 'active', NULL, us, us)),
		('image key outside the portal folder', '23514', 'service_packages_image_key_format', format(pkg_sql, 'n5', NULL, NULL, format('tenants/%s/imports/%s.png', a, gen_random_uuid()), 'active', NULL, us, us)),
		('unknown status', '23514', 'service_packages_status', format(pkg_sql, 'n6', NULL, NULL, NULL, 'paused', NULL, us, us)),
		('archived without a date', '23514', 'service_packages_archived_pair', format(pkg_sql, 'n7', NULL, NULL, NULL, 'archived', NULL, us, us)),
		('active with an archive date', '23514', 'service_packages_archived_pair', format(pkg_sql, 'n8', NULL, NULL, NULL, 'active', '2026-12-01', us, us)),
		('version 0', '23514', 'service_packages_version_positive', format(set_sql, 'version = 0')),
		('creator of another tenant', '23503', 'service_packages_created_by_fk', format(pkg_sql, 'n9', NULL, NULL, NULL, 'active', NULL, current_setting('test.user_b'), us)),
		('updater of another tenant', '23503', 'service_packages_updated_by_fk', format(pkg_sql, 'n10', NULL, NULL, NULL, 'active', NULL, us, current_setting('test.user_b'))),
		('same active name in another case', '23505', 'service_packages_name_key', format(pkg_sql, 'PACKAGE ONE', NULL, NULL, NULL, 'active', NULL, us, us)),
		('package row of another tenant', '42501', NULL, format('INSERT INTO service_packages (id, tenant_id, name, created_by, updated_by) VALUES (gen_random_uuid(), %L, ''x1'', %L, %L)', b, us, us)),
		('restore into a taken name', '23505', 'service_packages_name_key', format('UPDATE service_packages SET status = ''active'', archived_at = NULL WHERE id = %L', arch)),
		('rename an archived package', '23514', 'service_package_archived', format('UPDATE service_packages SET name = ''Renamed'' WHERE id = %L', arch)),
		('re-price an archived package', '23514', 'service_package_archived', format('UPDATE service_packages SET reference_price_vnd = 1 WHERE id = %L', arch2)),
		('restore with another name', '23514', 'service_package_archived', format('UPDATE service_packages SET status = ''active'', archived_at = NULL, name = ''Other'' WHERE id = %L', arch2)),
		('touch an archived package', '23514', 'service_package_archived', format('UPDATE service_packages SET version = version + 1 WHERE id = %L', arch2)),
		('add a line to an archived package', '23514', 'service_package_archived', format(item_sql, arch, s[2], 1)),
		('delete a line of an archived package', '23514', 'service_package_archived', format('DELETE FROM service_package_items WHERE id = %L', arch_line)),
		('edit a line of an archived package', '23514', 'service_package_archived', format('UPDATE service_package_items SET sessions_included = 2 WHERE id = %L', arch_line)),
		('unknown package kind', '23514', 'service_packages_kind', format(kind_sql, 'k1', 'monthly', NULL)),
		('0 valid days', '23514', 'service_packages_valid_days_range', format(kind_sql, 'k2', 'sessions', 0)),
		('3651 valid days', '23514', 'service_packages_valid_days_range', format(kind_sql, 'k3', 'sessions', 3651)),
		('time package without valid days', '23514', 'service_packages_time_days', format(kind_sql, 'k4', 'time', NULL)),
		('session count on a time line', '23514', 'service_package_items_sessions_kind', format(item_sql, timed, s[2], 1)),
		('session count set on a time line', '23514', 'service_package_items_sessions_kind', format('UPDATE service_package_items SET sessions_included = 1 WHERE id = %L', timed_line)),
		('sessions line without a count', '23514', 'service_package_items_sessions_kind', format(item_sql, pkg, s[2], 'NULL')),
		('count removed from a sessions line', '23514', 'service_package_items_sessions_kind', format('UPDATE service_package_items SET sessions_included = NULL WHERE id = %L', pkg_line)),
		('restore with other valid days', '23514', 'service_package_archived', format('UPDATE service_packages SET status = ''active'', archived_at = NULL, valid_days = 30 WHERE id = %L', arch2)),
		('restore with another kind', '23514', 'service_package_archived', format('UPDATE service_packages SET status = ''active'', archived_at = NULL, kind = ''time'' WHERE id = %L', arch2)),
		('0 sessions', '23514', 'service_package_items_sessions_range', format(item_sql, pkg, s[2], 0)),
		('101 sessions', '23514', 'service_package_items_sessions_range', format(item_sql, pkg, s[2], 101)),
		('duplicate service', '23505', 'service_package_items_service_key', format(item_sql, pkg, s[1], 1)),
		('archived service', '23514', 'service_package_item_service_inactive', format(item_sql, pkg, s_arch, 1)),
		('sixth line', '23514', 'service_package_items_cap', format(item_sql, pkg_full, s[6], 1)),
		('service of another tenant', '23503', 'service_package_items_service_fk', format(item_sql, pkg, current_setting('test.service_b'), 1)),
		('package of another tenant', '23503', 'service_package_items_package_fk', format(item_sql, pkg_b, s[2], 1)),
		('delete a package that has lines', '23503', NULL, format('DELETE FROM service_packages WHERE id = %L', pkg)),
		('portal row of another tenant package', '23503', 'portal_packages_package_fk', format(portal_sql, pkg_b, NULL, 1, us)),
		('portal updater of another tenant', '23503', 'portal_packages_updated_by_fk', format(portal_sql, taken, NULL, 1, current_setting('test.user_b'))),
		('portal description of 1001 characters', '23514', 'portal_packages_public_description_length', format(portal_sql, taken, repeat('x', 1001), 1, us)),
		('portal version 0', '23514', 'portal_packages_version_positive', format(portal_sql, taken, NULL, 0, us)),
		('second portal row of a package', '23505', 'portal_packages_pkey', format(portal_sql, pkg, NULL, 1, us)),
		('import key of another tenant', '23514', 'service_package_imports_file_key_format', format(import_sql, us, format('tenants/%s/package-imports/%s.xlsx', b, gen_random_uuid()), 10, 1, '''[]''')),
		('import key of the customer imports', '23514', 'service_package_imports_file_key_format', format(import_sql, us, format('tenants/%s/imports/%s.xlsx', a, gen_random_uuid()), 10, 1, '''[]''')),
		('import key with another extension', '23514', 'service_package_imports_file_key_format', format(import_sql, us, format('tenants/%s/package-imports/%s.csv', a, gen_random_uuid()), 10, 1, '''[]''')),
		('import of 0 bytes', '23514', 'service_package_imports_file_bytes', format(import_sql, us, good_import_key, 0, 1, '''[]''')),
		('import of 5001 rows', '23514', 'service_package_imports_row_count', format(import_sql, us, good_import_key, 10, 5001, '''[]''')),
		('import errors that are not an array', '23514', 'service_package_imports_errors', format(import_sql, us, good_import_key, 10, 1, '''{}''::jsonb')),
		('import errors over 256 KB', '23514', 'service_package_imports_errors', format(import_sql, us, good_import_key, 10, 1, 'jsonb_build_array(repeat(''x'', 262200))')),
		('import creator of another tenant', '23503', 'service_package_imports_created_by_fk', format(import_sql, current_setting('test.user_b'), good_import_key, 10, 1, '''[]''')),
		('catalogue package of another tenant', '23503', 'customer_packages_catalog_package_fk', format('UPDATE customer_packages SET catalog_package_id = %L WHERE id = %L', pkg_b, cpkg)),
		('unknown catalogue package', '23503', 'customer_packages_catalog_package_fk', format('UPDATE customer_packages SET catalog_package_id = %L WHERE id = %L', gen_random_uuid(), cpkg)),
		('truncate packages', '42501', NULL, 'TRUNCATE service_packages CASCADE'),
		('truncate lines', '42501', NULL, 'TRUNCATE service_package_items'),
		('truncate portal rows', '42501', NULL, 'TRUNCATE portal_packages'),
		('truncate imports', '42501', NULL, 'TRUNCATE service_package_imports')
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

	-- An archived package restores (version, updater and time may move) and takes lines again.
	UPDATE service_packages SET status = 'active', archived_at = NULL, version = version + 1, updated_by = us, updated_at = now()
		WHERE id = arch2;
	IF NOT EXISTS (SELECT FROM service_packages WHERE id = arch2 AND status = 'active' AND archived_at IS NULL AND version = 2) THEN
		RAISE EXCEPTION 'restore did not apply';
	END IF;
	INSERT INTO service_package_items (id, tenant_id, package_id, service_id, sessions_included) VALUES (gen_random_uuid(), a, arch2, s[2], 1);
	UPDATE service_package_items SET sessions_included = 7, updated_at = now() WHERE package_id = arch2 AND service_id = s[2];
	DELETE FROM service_package_items WHERE package_id = arch2 AND service_id = s[2];
	-- An active package edits, archives and then gives its name to a new active package.
	UPDATE service_packages SET name = 'Package Uno', image_key = format('tenants/%s/portal/%s.png', a, gen_random_uuid()) WHERE id = pkg;
	UPDATE service_packages SET status = 'archived', archived_at = now() WHERE id = pkg;
	INSERT INTO service_packages (id, tenant_id, name, created_by, updated_by) VALUES (gen_random_uuid(), a, 'package uno', us, us);
	-- A package of one tenant leaves another tenant's customer package alone: NULL clears the link.
	UPDATE customer_packages SET catalog_package_id = NULL WHERE id = cpkg;

	-- FORCE RLS: context b sees nothing of a.
	PERFORM set_config('app.tenant_id', b::text, true);
	IF EXISTS (SELECT FROM service_packages WHERE tenant_id = a)
		OR EXISTS (SELECT FROM service_package_items WHERE tenant_id = a)
		OR EXISTS (SELECT FROM portal_packages WHERE tenant_id = a)
		OR EXISTS (SELECT FROM service_package_imports WHERE tenant_id = a) THEN
		RAISE EXCEPTION 'tenant b reads rows of tenant a';
	END IF;
END $rules$;

ROLLBACK;
