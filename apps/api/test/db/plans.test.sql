-- S1-04c owner-side suite (migration 0012; docs/plan/erd.md §2-§3; CLAUDE.md invariant 1), run as
-- spa_migrator in the Compose migrate service, in one transaction that is always rolled back
-- (ROLLBACK at the end, or psql stopping on the first failure).
--   1. Catalog: plans has no tenant_id and no RLS, is owned by spa_migrator, and its ACL is exactly
--      spa_app SELECT and spa_platform SELECT, INSERT, UPDATE, DELETE (table level, no grant
--      option); nothing for PUBLIC or spa_relay; no column grant.
--   2. Constraints: defaults (features {}, active true, timestamps), unique code (23505), code
--      format and positive quotas (23514), NOT NULL quotas (23502).
-- The runtime roles' side (spa_app read only, spa_platform CRUD) is test/db/plans.test.ts.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	tbl regclass := 'public.plans'::regclass;
	got text;
	n int;
	state text;
	stmt text;
	priv text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'plans suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	SELECT count(*) INTO n FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner
	 WHERE c.oid = tbl AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity AND o.rolname = 'spa_migrator';
	IF n <> 1 THEN RAISE EXCEPTION 'plans: expected no RLS and owner spa_migrator'; END IF;
	SELECT count(*) INTO n FROM pg_attribute WHERE attrelid = tbl AND attname = 'tenant_id' AND NOT attisdropped;
	IF n <> 0 THEN RAISE EXCEPTION 'plans: must not have tenant_id'; END IF;
	SELECT string_agg(e, ',' ORDER BY e) INTO got
	  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
	               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_class c, aclexplode(c.relacl) a
	         WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
	IF got IS DISTINCT FROM 'spa_app:SELECT,spa_platform:DELETE,spa_platform:INSERT,spa_platform:SELECT,spa_platform:UPDATE' THEN
		RAISE EXCEPTION 'plans: ACL is %', got;
	END IF;
	SELECT count(*) INTO n FROM pg_attribute WHERE attrelid = tbl AND attacl IS NOT NULL;
	IF n <> 0 THEN RAISE EXCEPTION 'plans: % column ACLs', n; END IF;
	-- Effective privileges (direct, PUBLIC or membership): spa_relay holds none.
	FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
		IF has_table_privilege('spa_relay', tbl, priv) THEN
			RAISE EXCEPTION 'plans: spa_relay has %', priv;
		END IF;
	END LOOP;

	-- 2. Constraints.
	INSERT INTO plans (id, code, name, max_branches, max_users)
		VALUES (gen_random_uuid(), 's104c_basic', 'Cơ bản', 1, 5);
	SELECT count(*) INTO n FROM plans
	 WHERE code = 's104c_basic' AND features = '{}'::text[] AND active AND price_note IS NULL
	   AND created_at IS NOT NULL AND updated_at IS NOT NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'plans: defaults differ'; END IF;
	INSERT INTO plans (id, code, name, max_branches, max_users, features, price_note, active)
		VALUES (gen_random_uuid(), 's104c_pro', 'Pro', 10, 200, ARRAY['inventory'], 'Liên hệ', false);

	FOREACH stmt IN ARRAY ARRAY[
		'INSERT INTO plans (id, code, name, max_branches, max_users) VALUES (gen_random_uuid(), ''s104c_basic'', ''Dup'', 1, 1)'
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23505' THEN
			RAISE EXCEPTION 'plans: [%] expected 23505, got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;
	FOREACH stmt IN ARRAY ARRAY[
		'UPDATE plans SET max_branches = 0 WHERE code = ''s104c_basic''',
		'UPDATE plans SET max_branches = -1 WHERE code = ''s104c_basic''',
		'UPDATE plans SET max_users = 0 WHERE code = ''s104c_basic''',
		'UPDATE plans SET code = ''Trial'' WHERE code = ''s104c_basic''',
		'UPDATE plans SET code = ''t'' WHERE code = ''s104c_basic''',
		'UPDATE plans SET code = ''1trial'' WHERE code = ''s104c_basic''',
		'UPDATE plans SET code = ''trial-x'' WHERE code = ''s104c_basic''',
		'UPDATE plans SET code = ' || quote_literal(repeat('a', 41)) || ' WHERE code = ''s104c_basic'''
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN
			RAISE EXCEPTION 'plans: [%] expected 23514, got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;
	FOREACH stmt IN ARRAY ARRAY[
		'UPDATE plans SET max_users = NULL WHERE code = ''s104c_basic''',
		'UPDATE plans SET features = NULL WHERE code = ''s104c_basic''',
		'UPDATE plans SET active = NULL WHERE code = ''s104c_basic'''
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23502' THEN
			RAISE EXCEPTION 'plans: [%] expected 23502, got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;

	RAISE NOTICE 'plans: global catalog without tenant_id or RLS; ACL spa_app SELECT, spa_platform CRUD; defaults, unique code, code format, positive quotas';
END
$suite$;

ROLLBACK;
