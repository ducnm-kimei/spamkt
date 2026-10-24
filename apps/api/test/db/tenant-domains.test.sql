-- S0-09a owner-side suite (CLAUDE.md invariant 1; owner decision 22/10, option a), run as
-- spa_migrator, the owner of tenant_domains and public.lookup_tenant(text):
--   1. Catalog: tenant_domains has no RLS and no privilege for anyone but its owner and spa_platform
--      (SELECT, INSERT, DELETE, table level, migration 0008, S1-03b); lookup_tenant is
--      SECURITY DEFINER, owned by spa_migrator (not superuser, NOBYPASSRLS), search_path pinned to
--      pg_catalog, STABLE STRICT SQL returning uuid, static exact-equality body on the qualified
--      table, EXECUTE for spa_migrator (owner) and spa_app only: not PUBLIC, not spa_relay.
--   2. Behaviour: the exact canonical hostname returns its tenant UUID; every variant the database
--      does not normalize (case, whitespace, trailing dot, port, wildcard, parent, prefix) returns
--      NULL, without tenant context and with an empty one (so no tenant table is read).
--   3. Abuse: a caller's search_path with a shadow tenant_domains and an always-true text = text
--      operator changes nothing.
--   4. Integrity: non-canonical hostnames, duplicates and unknown tenants are rejected.
-- spa_app's side (no direct privilege, NULL for unknown hosts, unchanged tenant context) is proven
-- in tenant-resolution.test.ts: spa_app cannot write the fixture this suite needs, and tests have no
-- migrator credentials. Run by `make test` / `make test-sql` in the Compose migrate service, in one
-- transaction that is always rolled back (ROLLBACK at the end, or psql stopping on the first failure).
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	fn regprocedure := 'public.lookup_tenant(text)'::regprocedure;
	tbl regclass := 'public.tenant_domains'::regclass;
	tenant_a uuid := gen_random_uuid();
	tenant_b uuid := gen_random_uuid();
	got uuid;
	n int;
	state text;
	variant text;
	bad text;
	priv text;
	who text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'tenant-domains suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	SELECT count(*) INTO n FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner
	 WHERE c.oid = tbl AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
	   AND o.rolname = 'spa_migrator';
	IF n <> 1 THEN RAISE EXCEPTION 'tenant_domains: expected no RLS and owner spa_migrator'; END IF;
	SELECT count(*) INTO n FROM pg_class c, aclexplode(c.relacl) a
	 WHERE c.oid = tbl AND a.grantee <> c.relowner
	   AND NOT (a.grantee = 'spa_platform'::regrole AND NOT a.is_grantable
	            AND a.privilege_type IN ('SELECT', 'INSERT', 'DELETE'));
	IF n <> 0 THEN RAISE EXCEPTION 'tenant_domains: % ACL entries for non-owners', n; END IF;
	-- And all three of spa_platform's are there (exactly SELECT, INSERT, DELETE, no grant option).
	SELECT count(DISTINCT a.privilege_type) INTO n FROM pg_class c, aclexplode(c.relacl) a
	 WHERE c.oid = tbl AND a.grantee = 'spa_platform'::regrole AND NOT a.is_grantable
	   AND a.privilege_type IN ('SELECT', 'INSERT', 'DELETE');
	IF n <> 3 THEN RAISE EXCEPTION 'tenant_domains: spa_platform holds % of SELECT, INSERT, DELETE', n; END IF;
	FOREACH who IN ARRAY ARRAY['spa_app', 'spa_relay'] LOOP
		FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
			IF has_table_privilege(who, tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
					AND has_any_column_privilege(who, tbl, priv)) THEN
				RAISE EXCEPTION 'tenant_domains: % has %', who, priv;
			END IF;
		END LOOP;
	END LOOP;

	SELECT count(*) INTO n FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
	 WHERE p.oid = fn AND p.prosecdef AND o.rolname = 'spa_migrator'
	   AND NOT o.rolsuper AND NOT o.rolbypassrls
	   AND p.proconfig = ARRAY['search_path=pg_catalog']
	   AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'sql')
	   AND p.provolatile = 's' AND p.proisstrict AND NOT p.proretset
	   AND p.prorettype = 'uuid'::regtype AND p.pronargs = 1;
	IF n <> 1 THEN
		RAISE EXCEPTION 'lookup_tenant: definer, owner, search_path, language or signature differ';
	END IF;
	-- The body, whitespace-normalized: one static statement on the qualified table, exact equality.
	SELECT count(*) INTO n FROM pg_proc p WHERE p.oid = fn
	   AND regexp_replace(btrim(p.prosrc), '\s+', ' ', 'g') =
	       'SELECT d.tenant_id FROM public.tenant_domains AS d WHERE d.hostname OPERATOR(pg_catalog.=) $1';
	IF n <> 1 THEN RAISE EXCEPTION 'lookup_tenant: unexpected body'; END IF;
	-- EXECUTE: owner and spa_app, nobody else (no PUBLIC entry, grantee 0).
	SELECT count(*) INTO n FROM pg_proc p, aclexplode(p.proacl) a
	 WHERE p.oid = fn AND a.privilege_type = 'EXECUTE'
	   AND a.grantee NOT IN (p.proowner, 'spa_app'::regrole);
	IF n <> 0 THEN RAISE EXCEPTION 'lookup_tenant: % unexpected EXECUTE grantees', n; END IF;
	IF NOT has_function_privilege('spa_app', fn, 'EXECUTE') THEN
		RAISE EXCEPTION 'lookup_tenant: spa_app cannot execute it';
	END IF;
	IF has_function_privilege('spa_relay', fn, 'EXECUTE') THEN
		RAISE EXCEPTION 'lookup_tenant: spa_relay can execute it';
	END IF;

	-- Fixtures: tenants is FORCE RLS, so each is written in its own tenant context.
	PERFORM set_config('app.tenant_id', tenant_a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (tenant_a, tenant_a, 'Spa A', 's-' || replace(tenant_a::text, '-', ''));
	PERFORM set_config('app.tenant_id', tenant_b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (tenant_b, tenant_b, 'Spa B', 's-' || replace(tenant_b::text, '-', ''));
	-- tenant_domains has no RLS: no context needed. The tenant FK check bypasses tenants' RLS.
	PERFORM set_config('app.tenant_id', '', true);
	INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES
		(gen_random_uuid(), tenant_a, 's009a-a.spa.localhost'),
		(gen_random_uuid(), tenant_b, 'xn--spa-s009a-b.example.vn');

	-- 2. Behaviour, with an empty tenant context: any read of a tenant table would fail (22P02).
	IF public.lookup_tenant('s009a-a.spa.localhost') IS DISTINCT FROM tenant_a
	   OR public.lookup_tenant('xn--spa-s009a-b.example.vn') IS DISTINCT FROM tenant_b THEN
		RAISE EXCEPTION 'lookup_tenant: exact hostnames do not map to their tenants';
	END IF;
	FOREACH variant IN ARRAY ARRAY['S009A-A.spa.localhost', 'S009a-a.Spa.Localhost',
			' s009a-a.spa.localhost', 's009a-a.spa.localhost ', 's009a-a.spa.localhost.',
			's009a-a.spa.localhost:80', '%.spa.localhost', 's009a-%', 's009a-a', 'spa.localhost',
			'x.s009a-a.spa.localhost', 's009a-a.spa.localhos', '', 'unknown.spa.localhost'] LOOP
		IF public.lookup_tenant(variant) IS NOT NULL THEN
			RAISE EXCEPTION 'lookup_tenant: variant % matched', quote_literal(variant);
		END IF;
	END LOOP;
	IF public.lookup_tenant(NULL) IS NOT NULL THEN RAISE EXCEPTION 'lookup_tenant: NULL matched'; END IF;

	-- 3. Abuse: shadow objects first on the caller's search_path, before pg_catalog.
	CREATE SCHEMA s009a_evil;
	CREATE TABLE s009a_evil.tenant_domains (tenant_id uuid, hostname text);
	INSERT INTO s009a_evil.tenant_domains VALUES (tenant_b, 'evil.example.com');
	CREATE FUNCTION s009a_evil.always(text, text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
	CREATE OPERATOR s009a_evil.= (LEFTARG = text, RIGHTARG = text, FUNCTION = s009a_evil.always);
	PERFORM set_config('search_path', 's009a_evil, pg_catalog, public', true);
	IF NOT ('a' = 'b') THEN RAISE EXCEPTION 'abuse setup: the shadow operator is not in effect'; END IF;
	IF public.lookup_tenant('evil.example.com') IS NOT NULL
	   OR public.lookup_tenant('nothing.example.com') IS NOT NULL
	   OR public.lookup_tenant('s009a-a.spa.localhost') IS DISTINCT FROM tenant_a THEN
		RAISE EXCEPTION 'lookup_tenant: caller search_path changed its result';
	END IF;
	PERFORM set_config('search_path', 'public', true);

	-- 4. Integrity: only canonical hostnames (23514), one tenant per hostname (23505), real tenants (23503).
	FOREACH bad IN ARRAY ARRAY['Upper.spa.localhost', 'trailing.spa.localhost.', ' lead.spa.localhost',
			'tab	.spa.localhost', 'port.spa.localhost:443', 'localhost', 'a..spa.localhost',
			'-a.spa.localhost', 'a-.spa.localhost', 'under_score.spa.localhost', '10.0.0.1',
			'1.2.3.4', 'bü.spa.localhost', '[::1]', 'a.spa.localhost' || chr(10), '',
			repeat('a', 64) || '.spa.localhost',
			repeat(repeat('a', 63) || '.', 3) || repeat('a', 62)] LOOP
		state := NULL;
		BEGIN
			INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES (gen_random_uuid(), tenant_a, bad);
		EXCEPTION WHEN OTHERS THEN
			GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '23514' THEN
			RAISE EXCEPTION 'hostname % : expected 23514, got %', quote_literal(bad), coalesce(state, 'success');
		END IF;
	END LOOP;
	-- 253 characters is the maximum, and it is accepted.
	INSERT INTO tenant_domains (id, tenant_id, hostname)
		VALUES (gen_random_uuid(), tenant_a, repeat(repeat('a', 63) || '.', 3) || repeat('a', 61));
	state := NULL;
	BEGIN
		INSERT INTO tenant_domains (id, tenant_id, hostname)
			VALUES (gen_random_uuid(), tenant_b, 's009a-a.spa.localhost');
	EXCEPTION WHEN OTHERS THEN
		GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23505' THEN
		RAISE EXCEPTION 'duplicate hostname: expected 23505, got %', coalesce(state, 'success');
	END IF;
	state := NULL;
	BEGIN
		INSERT INTO tenant_domains (id, tenant_id, hostname)
			VALUES (gen_random_uuid(), gen_random_uuid(), 'orphan.spa.localhost');
	EXCEPTION WHEN OTHERS THEN
		GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23503' THEN
		RAISE EXCEPTION 'unknown tenant: expected 23503, got %', coalesce(state, 'success');
	END IF;

	RAISE NOTICE 'tenant-domains: catalog hardened; exact lookup only; caller search_path inert; hostnames canonical and unique';
END
$suite$;

ROLLBACK;
