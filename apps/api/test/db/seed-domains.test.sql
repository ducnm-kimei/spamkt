-- S0-09c: apps/api/db/dev/seed-domains.sql (step 2 of `make seed`), run as spa_migrator on the test
-- database in the Compose migrate service, in one transaction that is always rolled back (ROLLBACK at
-- the end, or psql stopping on the first failure). The file's own text is EXECUTEd:
--   1. As committed: refused on this database (42501), nothing written.
--   2. With only its database guard pointed at this database (the one textual substitution, checked):
--      unknown tenant refused (23503); mapped once; lookup_tenant() resolves demo.spa.localhost to the
--      demo tenant (the directory half of Host resolution; ConfiguredTenantResolver over that answer
--      is apps/api/test/tenant/seed.test.ts); a rerun is a no-op; another tenant's mapping of the
--      hostname is kept and the run refused (23505).
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set seed_sql `cat apps/api/db/dev/seed-domains.sql`
BEGIN;
SELECT set_config('s009c.seed_sql', :'seed_sql', true) IS NOT NULL AS loaded \gset

DO $suite$
DECLARE
	seed_sql text := current_setting('s009c.seed_sql');
	guard constant text := $g$current_database() <> 'spamkt'$g$;
	here_sql text;
	demo uuid := '0199f000-0000-7000-8000-00000000d001';
	other uuid := gen_random_uuid();
	host constant text := 'demo.spa.localhost';
	state text;
	n int;
	row_id uuid;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'seed-domains suite must run as spa_migrator, not %', current_user;
	END IF;
	IF current_database() = 'spamkt' THEN
		RAISE EXCEPTION 'seed-domains suite must run on the test database';
	END IF;
	-- Earlier Vitest runs may have committed the demo tenant here; never a mapping (no migrator there).
	DELETE FROM tenant_domains WHERE hostname = host;

	-- 1. As committed: refused before writing.
	state := NULL;
	BEGIN
		EXECUTE seed_sql;
	EXCEPTION WHEN OTHERS THEN
		GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '42501' THEN
		RAISE EXCEPTION 'seed-domains on % : expected 42501, got %', current_database(), coalesce(state, 'success');
	END IF;
	SELECT count(*) INTO n FROM tenant_domains WHERE hostname = host;
	IF n <> 0 THEN RAISE EXCEPTION 'seed-domains: refused run wrote % rows', n; END IF;

	-- 2. The same text, its single guard aimed at this database.
	IF (length(seed_sql) - length(replace(seed_sql, guard, ''))) / length(guard) <> 1 THEN
		RAISE EXCEPTION 'seed-domains: expected exactly one database guard';
	END IF;
	here_sql := replace(seed_sql, guard, format('current_database() <> %L', current_database()));

	-- Step 1 not run (the demo id swapped for an unknown tenant): the FK refuses, nothing written.
	IF strpos(here_sql, demo::text) = 0 THEN RAISE EXCEPTION 'seed-domains: demo tenant id not found'; END IF;
	state := NULL;
	BEGIN
		EXECUTE replace(here_sql, demo::text, gen_random_uuid()::text);
	EXCEPTION WHEN OTHERS THEN
		GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23503' THEN
		RAISE EXCEPTION 'seed-domains without tenant: expected 23503, got %', coalesce(state, 'success');
	END IF;
	-- The demo tenant, unless an earlier Vitest run committed it here.
	PERFORM set_config('app.tenant_id', demo::text, true);
	INSERT INTO tenants (id, tenant_id, name) VALUES (demo, demo, 'Spa Demo') ON CONFLICT DO NOTHING;
	PERFORM set_config('app.tenant_id', other::text, true);
	INSERT INTO tenants (id, tenant_id, name) VALUES (other, other, 'Spa Other');
	PERFORM set_config('app.tenant_id', '', true);

	-- Mapped, resolvable, rerun-safe.
	EXECUTE here_sql;
	SELECT d.id INTO row_id FROM tenant_domains AS d WHERE d.hostname = host AND d.tenant_id = demo;
	IF row_id IS NULL THEN RAISE EXCEPTION 'seed-domains: demo mapping missing'; END IF;
	IF public.lookup_tenant(host) IS DISTINCT FROM demo THEN
		RAISE EXCEPTION 'seed-domains: lookup_tenant does not resolve the demo host';
	END IF;
	EXECUTE here_sql;
	SELECT count(*) INTO n FROM tenant_domains WHERE hostname = host AND id = row_id AND tenant_id = demo;
	IF n <> 1 OR (SELECT count(*) FROM tenant_domains WHERE tenant_id = demo) <> 1 THEN
		RAISE EXCEPTION 'seed-domains: a rerun changed the mapping';
	END IF;

	-- Another tenant owns the hostname: kept, refused.
	DELETE FROM tenant_domains WHERE hostname = host;
	INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES (gen_random_uuid(), other, host);
	state := NULL;
	BEGIN
		EXECUTE here_sql;
	EXCEPTION WHEN OTHERS THEN
		GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23505' THEN
		RAISE EXCEPTION 'seed-domains conflict: expected 23505, got %', coalesce(state, 'success');
	END IF;
	IF public.lookup_tenant(host) IS DISTINCT FROM other THEN
		RAISE EXCEPTION 'seed-domains: another tenant''s mapping was taken over';
	END IF;

	RAISE NOTICE 'seed-domains: refused off dev; FK first; maps demo host (lookup_tenant); rerun no-op; no takeover';
END
$suite$;

ROLLBACK;
