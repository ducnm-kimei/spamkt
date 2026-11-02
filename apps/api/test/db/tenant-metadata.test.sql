-- S1-04b owner-side suite (migration 0011; docs/plan/erd.md §2-§3; CLAUDE.md invariant 1), run as
-- spa_migrator in the Compose migrate service, in one transaction that is always rolled back
-- (ROLLBACK at the end, or psql stopping on the first failure). Tenant rows are touched only under
-- their own app.tenant_id (FORCE RLS applies to the owner too).
--   1. Catalog: slug (no default) / status / settings columns and defaults, the CHECKs, UNIQUE (slug), and the
--      tenants ACL: spa_app SELECT + UPDATE (name, settings, updated_at), spa_platform no UPDATE since 0029 (was name,
--      status, updated_at) and no INSERT (revoked in 0027), nothing table-wide beyond that, nothing for spa_relay.
--   2. Constraints: a slug is required (23502); slug format and 3-40 length (23514, including a
--      79-character hyphenated slug); global uniqueness across tenants (23505); status and
--      settings CHECKs.
--   3. The migration's backfill block, EXECUTEd from the file's own text on fixture tenants: demo
--      gets 'demo', a tenant of the routing directory 't-' + its hyphen-free id, any other tenant
--      keeps its slug; a rerun is a no-op; a tenant already holding 'demo' makes it fail (23505).
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set migration_sql `cat apps/api/db/migrations/0011_tenant_metadata.sql`
BEGIN;
SELECT set_config('s104b.migration_sql', :'migration_sql', true) IS NOT NULL AS loaded \gset

DO $suite$
DECLARE
	backfill text := substring(current_setting('s104b.migration_sql') FROM '(DO \$backfill\$.*\$backfill\$)');
	demo constant uuid := '0199f000-0000-7000-8000-00000000d001';
	routed uuid := gen_random_uuid();
	other uuid := gen_random_uuid();
	squatter uuid := gen_random_uuid();
	slug_of_other text;
	state text;
	n int;
	bad text;
	got text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'tenant-metadata suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	SELECT count(*) INTO n FROM information_schema.columns
	 WHERE table_schema = 'public' AND table_name = 'tenants' AND is_nullable = 'NO'
	   AND (column_name, data_type, coalesce(column_default, '')) IN (
		('slug', 'text', ''),
		('status', 'text', '''active''::text'),
		('settings', 'jsonb', '''{}''::jsonb'));
	IF n <> 3 THEN RAISE EXCEPTION 'tenants: % of 3 new columns as expected', n; END IF;
	SELECT count(*) INTO n FROM pg_constraint
	 WHERE conrelid = 'public.tenants'::regclass AND (conname, pg_get_constraintdef(oid)) IN (
		('tenants_slug_key', 'UNIQUE (slug)'),
		('tenants_slug_format', 'CHECK ((((char_length(slug) >= 3) AND (char_length(slug) <= 40)) AND (slug ~ ''^[a-z0-9](-?[a-z0-9]){2,39}$''::text)))'),
		('tenants_status', 'CHECK ((status = ANY (ARRAY[''active''::text, ''suspended''::text])))'),
		('tenants_settings_object', 'CHECK ((jsonb_typeof(settings) = ''object''::text))'));
	IF n <> 4 THEN RAISE EXCEPTION 'tenants: % of 4 new constraints as expected', n; END IF;
	-- Table-level: spa_app SELECT only, spa_platform none (INSERT revoked in 0027), spa_relay nothing.
	SELECT string_agg(a.privilege_type || ':' || r.rolname, ',' ORDER BY r.rolname, a.privilege_type) INTO got
	  FROM pg_class c, aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
	 WHERE c.oid = 'public.tenants'::regclass AND a.grantee <> c.relowner;
	IF got IS DISTINCT FROM 'SELECT:spa_app' THEN
		RAISE EXCEPTION 'tenants: table ACL is %', got;
	END IF;
	-- Column-level UPDATE: exactly these columns.
	SELECT string_agg(r.rolname || '.' || col.attname, ',' ORDER BY r.rolname, col.attname) INTO got
	  FROM pg_attribute col, aclexplode(col.attacl) a JOIN pg_roles r ON r.oid = a.grantee
	 WHERE col.attrelid = 'public.tenants'::regclass AND col.attacl IS NOT NULL
	   AND a.privilege_type = 'UPDATE' AND NOT a.is_grantable;
	IF got IS DISTINCT FROM 'spa_app.name,spa_app.settings,spa_app.updated_at' THEN
		RAISE EXCEPTION 'tenants: column UPDATE grants are %', got;
	END IF;
	-- spa_platform has no UPDATE (revoked in 0029); beyond spa_app's, only the directory: spa_platform SELECT of id, slug, name, status, created_at and
	-- updated_at (S1-06c, 0019; widened by S1-16b, 0023): never tenant_id or settings.
	SELECT string_agg(r.rolname || '.' || col.attname || ':' || a.privilege_type
	                  || CASE WHEN a.is_grantable THEN '+' ELSE '' END, ',' ORDER BY col.attname) INTO got
	  FROM pg_attribute col, aclexplode(col.attacl) a JOIN pg_roles r ON r.oid = a.grantee
	 WHERE col.attrelid = 'public.tenants'::regclass AND col.attacl IS NOT NULL
	   AND (a.privilege_type <> 'UPDATE' OR a.is_grantable);
	IF got IS DISTINCT FROM 'spa_platform.created_at:SELECT,spa_platform.id:SELECT,spa_platform.name:SELECT,spa_platform.slug:SELECT,spa_platform.status:SELECT,spa_platform.updated_at:SELECT' THEN
		RAISE EXCEPTION 'tenants: unexpected column ACL entries %', got;
	END IF;

	-- 2. Constraints (each tenant under its own context).
	PERFORM set_config('app.tenant_id', other::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (other, other, 'S104b other', 's-' || replace(other::text, '-', ''));
	SELECT t.slug INTO slug_of_other FROM tenants AS t WHERE t.id = other;
	IF slug_of_other IS DISTINCT FROM 's-' || replace(other::text, '-', '') OR (SELECT status FROM tenants WHERE id = other) <> 'active'
		OR (SELECT settings FROM tenants WHERE id = other) <> '{}'::jsonb THEN
		RAISE EXCEPTION 'tenants: defaults are %', slug_of_other;
	END IF;
	-- No slug default (dropped after the backfill): an INSERT without one fails.
	state := NULL;
	BEGIN
		INSERT INTO tenants (id, tenant_id, name) VALUES (other, other, 'S104b no slug');
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23502' THEN
		RAISE EXCEPTION 'tenants: INSERT without slug expected 23502, got %', coalesce(state, 'success');
	END IF;
	-- repeat('a-', 39) || 'a': 79 characters the pattern alone accepts; the length bound refuses.
	FOREACH bad IN ARRAY ARRAY['ab', 'Demo', '-abc', 'abc-', 'a--b', 'ab_c', 'ab c', 'spa.demo', 'đẹp',
	                            repeat('a', 41), repeat('a-', 20) || 'a', repeat('a-', 39) || 'a', ''] LOOP
		state := NULL;
		BEGIN
			UPDATE tenants SET slug = bad WHERE id = other;
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '23514' THEN
			RAISE EXCEPTION 'tenants: slug [%] expected 23514, got %', bad, coalesce(state, 'success');
		END IF;
	END LOOP;
	UPDATE tenants SET slug = repeat('a', 40) WHERE id = other;
	UPDATE tenants SET slug = 'a-b-c' WHERE id = other;
	UPDATE tenants SET slug = '123' WHERE id = other;
	FOREACH bad IN ARRAY ARRAY[
		'UPDATE tenants SET status = ''deleted''', 'UPDATE tenants SET settings = ''[]''',
		'UPDATE tenants SET settings = ''"x"''', 'UPDATE tenants SET settings = ''null'''] LOOP
		state := NULL;
		BEGIN EXECUTE bad; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN
			RAISE EXCEPTION 'tenants: [%] expected 23514, got %', bad, coalesce(state, 'success');
		END IF;
	END LOOP;
	UPDATE tenants SET status = 'suspended', settings = '{"brandColor": "#aa3366"}';

	-- Global uniqueness: tenant B cannot take tenant A's slug.
	PERFORM set_config('app.tenant_id', routed::text, true);
	state := NULL;
	BEGIN
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (routed, routed, 'S104b routed', '123');
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23505' THEN
		RAISE EXCEPTION 'tenants: duplicate slug across tenants expected 23505, got %', coalesce(state, 'success');
	END IF;
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (routed, routed, 'S104b routed', 's-' || replace(routed::text, '-', ''));
	PERFORM set_config('app.tenant_id', '', true);
	INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES (gen_random_uuid(), routed, 's104b-routed.spa.localhost');

	-- 3. The backfill block from the migration file.
	IF backfill IS NULL OR strpos(backfill, demo::text) = 0 THEN
		RAISE EXCEPTION 'tenant-metadata: backfill block or demo id not found in 0011';
	END IF;
	-- The demo tenant, unless an earlier Vitest run committed it here; give it a placeholder slug.
	PERFORM set_config('app.tenant_id', demo::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (demo, demo, 'Spa Demo', 'demo') ON CONFLICT DO NOTHING;
	UPDATE tenants SET slug = 't-' || replace(gen_random_uuid()::text, '-', '');
	PERFORM set_config('app.tenant_id', other::text, true);
	UPDATE tenants SET slug = 'other-kept';
	PERFORM set_config('app.tenant_id', '', true);

	EXECUTE backfill;
	IF current_setting('app.tenant_id', true) <> '' THEN
		RAISE EXCEPTION 'tenant-metadata: backfill left a tenant context behind';
	END IF;
	EXECUTE backfill; -- rerun: no-op
	PERFORM set_config('app.tenant_id', demo::text, true);
	got := (SELECT slug FROM tenants);
	IF got IS DISTINCT FROM 'demo' THEN RAISE EXCEPTION 'backfill: demo slug is %', got; END IF;
	PERFORM set_config('app.tenant_id', routed::text, true);
	got := (SELECT slug FROM tenants);
	IF got IS DISTINCT FROM 't-' || replace(routed::text, '-', '') THEN
		RAISE EXCEPTION 'backfill: routed tenant slug is %', got;
	END IF;
	PERFORM set_config('app.tenant_id', other::text, true);
	got := (SELECT slug FROM tenants);
	IF got IS DISTINCT FROM 'other-kept' THEN RAISE EXCEPTION 'backfill: unrelated tenant slug is %', got; END IF;

	-- A tenant already holding 'demo': the backfill fails (23505) instead of skipping.
	PERFORM set_config('app.tenant_id', demo::text, true);
	UPDATE tenants SET slug = 'demo-old';
	PERFORM set_config('app.tenant_id', squatter::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (squatter, squatter, 'S104b squatter', 'demo');
	PERFORM set_config('app.tenant_id', '', true);
	state := NULL;
	BEGIN EXECUTE backfill; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
	IF state IS DISTINCT FROM '23505' THEN
		RAISE EXCEPTION 'backfill: demo slug collision expected 23505, got %', coalesce(state, 'success');
	END IF;

	RAISE NOTICE 'tenant-metadata: columns, CHECKs, UNIQUE (slug), column grants; slug format and global uniqueness; backfill demo / routed / kept, rerun, collision';
END
$suite$;

ROLLBACK;
