-- S15-03c owner-side suite (migration 0093, Q-27 (3), ADR 0003 M9, permissions.md §2 / §3.7 / §7.13;
-- CLAUDE.md invariants 1 and 3), run as spa_migrator from the repository root in one transaction that
-- is always rolled back. Replays the actual backfill block of the migration (read from the file, so
-- the test cannot drift from it):
--   1. the Quản lý (manager) system role gets channel.connect at branch in every tenant with a domain
--      row; Bác sỹ, Sale, KTV and custom roles (even a clone of Quản lý) are untouched; the owner's
--      grants are untouched; a domain-less tenant is skipped; revisions advance (permission caches
--      invalidated, US-TEN-17); app.tenant_id is restored;
--   2. a second run changes nothing;
--   3. the protect_owner trigger refuses channel.connect on doctor, sale, technician, a custom role
--      and an unknown role (42501), and accepts it on the manager system role at scope branch only
--      (an INSERT or a scope UPDATE to all / assigned / own on the manager role is refused, 42501);
--   4. provision_tenant grants channel.connect to the owner (all) and Quản lý (branch) only.
-- spa_app's view of the trigger: test/isolation/roles-permissions.test.ts; owner-side trigger matrix:
-- test/db/roles-permissions.test.sql.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set backfill `sed -n '/^DO \$\$/,/^END \$\$;/p' apps/api/db/migrations/0093_s15_channel_connect_manager.sql`
BEGIN;

DO $setup$
DECLARE
	t uuid;
	label text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'channel-connect-manager-grant suite must run as spa_migrator, not %', current_user;
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		t := gen_random_uuid();
		PERFORM set_config('test.' || label, t::text, true);
		PERFORM set_config('app.tenant_id', t::text, true);
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S1503c ' || label, 's-' || replace(t::text, '-', ''));
		IF label <> 'c' THEN
			INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
				VALUES (gen_random_uuid(), t, 's-' || replace(t::text, '-', '') || '.test.invalid', true);
		END IF;
	END LOOP;
END $setup$;

-- Tenant A: an owner predating the migration (subtransaction xmin, so protect_owner refuses later
-- owner grants) holding channel.connect all, the four other system roles, and a custom clone of
-- Quản lý.
SELECT set_config('app.tenant_id', current_setting('test.a'), true);
SAVEPOINT owner_a;
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	VALUES (gen_random_uuid(), current_setting('test.a')::uuid, 'Owner', 'owner', true);
RELEASE SAVEPOINT owner_a;
ALTER TABLE public.role_permissions DISABLE TRIGGER protect_owner;
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, g.k, 'all' FROM roles, unnest(ARRAY['chat.view', 'channel.connect']) AS g(k)
	WHERE system_key = 'owner';
ALTER TABLE public.role_permissions ENABLE TRIGGER protect_owner;
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	SELECT gen_random_uuid(), current_setting('test.a')::uuid, k, k, true
	FROM unnest(ARRAY['manager', 'sale', 'doctor', 'technician']) AS k;
INSERT INTO roles (id, tenant_id, name, based_on_role_id)
	SELECT gen_random_uuid(), current_setting('test.a')::uuid, 'Quản lý phụ', id FROM roles WHERE system_key = 'manager';
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, 'chat.view', 'branch' FROM roles WHERE name = 'Quản lý phụ';
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, 'chat.queue', 'branch' FROM roles WHERE system_key = 'manager';

SELECT set_config('app.tenant_id', current_setting('test.b'), true);
SAVEPOINT owner_b;
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	VALUES (gen_random_uuid(), current_setting('test.b')::uuid, 'Owner', 'owner', true);
RELEASE SAVEPOINT owner_b;
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	VALUES (gen_random_uuid(), current_setting('test.b')::uuid, 'manager', 'manager', true);
SELECT set_config('app.tenant_id', current_setting('test.c'), true);
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	VALUES (gen_random_uuid(), current_setting('test.c')::uuid, 'manager', 'manager', true);

-- 3. The trigger: channel.connect on any role but owner and manager is refused (also an unknown
-- role, before its FK). Each attempt runs in its own subtransaction, so nothing is stored.
SELECT set_config('app.tenant_id', current_setting('test.a'), true);
DO $edges$
DECLARE
	target text;
	state text;
BEGIN
	FOREACH target IN ARRAY ARRAY['doctor', 'sale', 'technician', 'Quản lý phụ', 'unknown'] LOOP
		state := NULL;
		BEGIN
			IF target = 'unknown' THEN
				INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
					VALUES (current_setting('test.a')::uuid, gen_random_uuid(), 'channel.connect', 'branch');
			ELSE
				INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
					SELECT tenant_id, id, 'channel.connect', 'branch' FROM roles WHERE coalesce(system_key, name) = target;
				IF NOT FOUND THEN RAISE EXCEPTION 'fixture role % is missing', target; END IF;
			END IF;
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '42501' THEN
			RAISE EXCEPTION 'channel.connect on % expected 42501, got %', target, coalesce(state, 'success');
		END IF;
	END LOOP;
	-- An UPDATE moving the key onto a custom role is refused too.
	state := NULL;
	BEGIN
		UPDATE role_permissions SET permission_key = 'channel.connect' WHERE role_id = (SELECT id FROM roles WHERE name = 'Quản lý phụ');
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '42501' THEN
		RAISE EXCEPTION 'channel.connect moved onto a custom role: expected 42501, got %', coalesce(state, 'success');
	END IF;
END $edges$;

DO $revisions$
DECLARE
	label text;
BEGIN
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
		PERFORM set_config('test.rev_' || label, (SELECT revision FROM rbac_revisions)::text, true);
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $revisions$;

SELECT :'backfill' \gexec

DO $check1$
DECLARE
	label text;
	got text;
	expected text;
	rev bigint;
	t uuid;
	missing integer;
BEGIN
	IF current_setting('app.tenant_id', true) IS DISTINCT FROM current_setting('test.a') THEN
		RAISE EXCEPTION 'tenant context was not restored';
	END IF;
	IF (SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'public.role_permissions'::regclass AND tgname = 'protect_owner') IS DISTINCT FROM 'O'::"char" THEN
		RAISE EXCEPTION 'protect_owner is not enabled';
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
		SELECT string_agg(coalesce(ro.system_key, ro.name) || ':' || p.permission_key || '=' || p.scope, ',' ORDER BY coalesce(ro.system_key, ro.name) COLLATE "C", p.permission_key COLLATE "C") INTO got
			FROM role_permissions p JOIN roles ro ON ro.tenant_id = p.tenant_id AND ro.id = p.role_id;
		expected := CASE label
			WHEN 'a' THEN 'Quản lý phụ:chat.view=branch,manager:channel.connect=branch,manager:chat.queue=branch,owner:channel.connect=all,owner:chat.view=all'
			WHEN 'b' THEN 'manager:channel.connect=branch'
			ELSE NULL END;
		IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'tenant % grants after run 1: %', label, got; END IF;
		SELECT revision INTO rev FROM rbac_revisions;
		IF label <> 'c' AND rev <= current_setting('test.rev_' || label)::bigint THEN
			RAISE EXCEPTION 'tenant % revision did not advance', label;
		END IF;
		IF label = 'c' AND rev IS DISTINCT FROM current_setting('test.rev_c')::bigint THEN
			RAISE EXCEPTION 'domain-less tenant revision changed';
		END IF;
	END LOOP;
	-- Every tenant with a domain row (not only the fixtures): each Quản lý system role holds it at
	-- branch, and no role but owner and manager holds it at all.
	FOR t IN SELECT DISTINCT d.tenant_id FROM tenant_domains AS d LOOP
		PERFORM set_config('app.tenant_id', t::text, true);
		SELECT count(*) INTO missing FROM roles AS r
			WHERE r.is_system AND r.system_key = 'manager'
			AND NOT EXISTS (SELECT 1 FROM role_permissions AS p WHERE p.tenant_id = r.tenant_id AND p.role_id = r.id
				AND p.permission_key = 'channel.connect' AND p.scope = 'branch');
		IF missing <> 0 THEN RAISE EXCEPTION 'tenant % has % manager roles without channel.connect branch', t, missing; END IF;
		SELECT count(*) INTO missing FROM role_permissions AS p JOIN roles AS r ON r.tenant_id = p.tenant_id AND r.id = p.role_id
			WHERE p.permission_key = 'channel.connect' AND r.system_key IS DISTINCT FROM 'owner' AND r.system_key IS DISTINCT FROM 'manager';
		IF missing <> 0 THEN RAISE EXCEPTION 'tenant % has % other roles holding channel.connect', t, missing; END IF;
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $check1$;

-- 3b. The manager role holds channel.connect at branch only: widening (all) or narrowing the scope
-- of its backfilled grant, or inserting it at another scope, is refused (42501); nothing is stored.
DO $manager_scope$
DECLARE
	wanted text;
	state text;
BEGIN
	FOREACH wanted IN ARRAY ARRAY['all', 'assigned', 'own'] LOOP
		state := NULL;
		BEGIN
			UPDATE role_permissions AS p SET scope = wanted
				FROM roles AS r
				WHERE r.tenant_id = p.tenant_id AND r.id = p.role_id AND r.is_system AND r.system_key = 'manager'
				AND p.permission_key = 'channel.connect';
			IF NOT FOUND THEN RAISE EXCEPTION 'fixture manager grant is missing'; END IF;
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '42501' THEN
			RAISE EXCEPTION 'manager channel.connect scope % expected 42501, got %', wanted, coalesce(state, 'success');
		END IF;
	END LOOP;
	-- Tenant c (no domain row, so not backfilled): a fresh manager grant at all is refused too.
	PERFORM set_config('app.tenant_id', current_setting('test.c'), true);
	state := NULL;
	BEGIN
		INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
			SELECT tenant_id, id, 'channel.connect', 'all' FROM roles WHERE system_key = 'manager';
		IF NOT FOUND THEN RAISE EXCEPTION 'fixture manager role is missing'; END IF;
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '42501' THEN
		RAISE EXCEPTION 'manager channel.connect inserted at all: expected 42501, got %', coalesce(state, 'success');
	END IF;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
	IF (SELECT string_agg(p.scope, ',') FROM role_permissions AS p JOIN roles AS r
			ON r.tenant_id = p.tenant_id AND r.id = p.role_id
			WHERE r.system_key = 'manager' AND p.permission_key = 'channel.connect') IS DISTINCT FROM 'branch' THEN
		RAISE EXCEPTION 'manager channel.connect grant changed';
	END IF;
END $manager_scope$;

DO $counts$
DECLARE
	label text;
BEGIN
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
		PERFORM set_config('test.count_' || label, (SELECT count(*) FROM role_permissions)::text, true);
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $counts$;

SELECT :'backfill' \gexec

DO $check2$
DECLARE
	label text;
	got text;
	expected text;
BEGIN
	IF current_setting('app.tenant_id', true) IS DISTINCT FROM current_setting('test.a') THEN
		RAISE EXCEPTION 'tenant context was not restored';
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
		SELECT string_agg(coalesce(ro.system_key, ro.name) || ':' || p.permission_key || '=' || p.scope, ',' ORDER BY coalesce(ro.system_key, ro.name) COLLATE "C", p.permission_key COLLATE "C") INTO got
			FROM role_permissions p JOIN roles ro ON ro.tenant_id = p.tenant_id AND ro.id = p.role_id;
		expected := CASE label
			WHEN 'a' THEN 'Quản lý phụ:chat.view=branch,manager:channel.connect=branch,manager:chat.queue=branch,owner:channel.connect=all,owner:chat.view=all'
			WHEN 'b' THEN 'manager:channel.connect=branch'
			ELSE NULL END;
		IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'tenant % grants after run 2: %', label, got; END IF;
		IF (SELECT count(*) FROM role_permissions) <> current_setting('test.count_' || label)::bigint THEN
			RAISE EXCEPTION 'tenant % gained rows on the second run', label;
		END IF;
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $check2$;

-- 4. provision_tenant (new tenants): the owner template grants it at all, Quản lý at branch, nobody else.
DO $provision$
DECLARE
	src text := (SELECT p.prosrc FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
		WHERE n.nspname = 'public' AND p.proname = 'provision_tenant');
	line text;
BEGIN
	IF src IS NULL THEN RAISE EXCEPTION 'provision_tenant is missing'; END IF;
	IF (SELECT count(*) FROM regexp_matches(src, 'channel\.connect', 'g')) <> 2 THEN
		RAISE EXCEPTION 'provision_tenant must name channel.connect exactly twice';
	END IF;
	FOREACH line IN ARRAY string_to_array(src, E'\n') LOOP
		IF line ~ '^\s*"owner":' AND position('"channel.connect":"all"' IN line) = 0 THEN
			RAISE EXCEPTION 'owner template lacks channel.connect all';
		END IF;
		IF line ~ '^\s*"manager":' AND position('"channel.connect":"branch"' IN line) = 0 THEN
			RAISE EXCEPTION 'manager template lacks channel.connect branch';
		END IF;
		IF line ~ '^\s*"(doctor|sale|technician)":' AND position('channel.connect' IN line) > 0 THEN
			RAISE EXCEPTION 'a doctor/sale/technician template grants channel.connect';
		END IF;
	END LOOP;
END $provision$;

ROLLBACK;
