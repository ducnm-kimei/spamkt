-- S24-03a1 owner-side suite (migration 0113, permissions.md §2 / §3.7 / §7.12; CLAUDE.md invariants 1
-- and 3), run as spa_migrator from the repository root in one transaction that is always rolled back.
-- Replays the actual backfill block of the migration (read from the file, so the test cannot drift
-- from it):
--   1. the owner and Quản lý (manager) system roles get customer.portal_code_view at all in every
--      tenant with a domain row; Bác sỹ, Sale, KTV and custom roles (even a clone of Quản lý) are
--      untouched; a domain-less tenant is skipped; revisions advance (US-TEN-17); app.tenant_id is
--      restored and protect_owner is enabled again;
--   2. a second run changes nothing (same rows);
--   3. the protect_owner trigger refuses the permission on doctor, sale, technician, a custom role and
--      an unknown role (42501), refuses the manager role at scope branch / assigned / own (INSERT and
--      scope UPDATE, 42501) and accepts it at scope all;
--   4. provision_tenant grants it to the owner and Quản lý (all) only.
-- spa_app's view of the trigger: test/isolation/roles-permissions.test.ts.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set backfill `sed -n '/^DO \$\$/,/^END \$\$;/p' apps/api/db/migrations/0113_s24_portal_code_view.sql`
BEGIN;

DO $setup$
DECLARE
	t uuid;
	label text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'portal-code-view-grant suite must run as spa_migrator, not %', current_user;
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		t := gen_random_uuid();
		PERFORM set_config('test.' || label, t::text, true);
		PERFORM set_config('app.tenant_id', t::text, true);
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S2403a1 ' || label, 's-' || replace(t::text, '-', ''));
		IF label <> 'c' THEN
			INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
				VALUES (gen_random_uuid(), t, 's-' || replace(t::text, '-', '') || '.test.invalid', true);
		END IF;
	END LOOP;
END $setup$;

-- Tenant A: an owner predating the migration (subtransaction xmin) holding chat.view all, the four
-- other system roles, and a custom clone of Quản lý.
SELECT set_config('app.tenant_id', current_setting('test.a'), true);
SAVEPOINT owner_a;
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	VALUES (gen_random_uuid(), current_setting('test.a')::uuid, 'Owner', 'owner', true);
RELEASE SAVEPOINT owner_a;
ALTER TABLE public.role_permissions DISABLE TRIGGER protect_owner;
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, 'chat.view', 'all' FROM roles WHERE system_key = 'owner';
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

-- 3a. The trigger: customer.portal_code_view on any role but owner and manager is refused (also an
-- unknown role, before its FK). Each attempt runs in its own subtransaction, so nothing is stored.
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
					VALUES (current_setting('test.a')::uuid, gen_random_uuid(), 'customer.portal_code_view', 'all');
			ELSE
				INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
					SELECT tenant_id, id, 'customer.portal_code_view', 'all' FROM roles WHERE coalesce(system_key, name) = target;
				IF NOT FOUND THEN RAISE EXCEPTION 'fixture role % is missing', target; END IF;
			END IF;
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '42501' THEN
			RAISE EXCEPTION 'customer.portal_code_view on % expected 42501, got %', target, coalesce(state, 'success');
		END IF;
	END LOOP;
	-- An UPDATE moving the key onto a custom role is refused too.
	state := NULL;
	BEGIN
		UPDATE role_permissions SET permission_key = 'customer.portal_code_view' WHERE role_id = (SELECT id FROM roles WHERE name = 'Quản lý phụ');
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '42501' THEN
		RAISE EXCEPTION 'customer.portal_code_view moved onto a custom role: expected 42501, got %', coalesce(state, 'success');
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
			WHEN 'a' THEN 'Quản lý phụ:chat.view=branch,manager:chat.queue=branch,manager:customer.portal_code_view=all,owner:chat.view=all,owner:customer.portal_code_view=all'
			WHEN 'b' THEN 'manager:customer.portal_code_view=all,owner:customer.portal_code_view=all'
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
	-- Every tenant with a domain row (not only the fixtures): each owner and manager system role holds
	-- it at all, and no other role holds it.
	FOR t IN SELECT DISTINCT d.tenant_id FROM tenant_domains AS d LOOP
		PERFORM set_config('app.tenant_id', t::text, true);
		SELECT count(*) INTO missing FROM roles AS r
			WHERE r.is_system AND r.system_key IN ('owner', 'manager')
			AND NOT EXISTS (SELECT 1 FROM role_permissions AS p WHERE p.tenant_id = r.tenant_id AND p.role_id = r.id
				AND p.permission_key = 'customer.portal_code_view' AND p.scope = 'all');
		IF missing <> 0 THEN RAISE EXCEPTION 'tenant % has % owner/manager roles without customer.portal_code_view all', t, missing; END IF;
		SELECT count(*) INTO missing FROM role_permissions AS p JOIN roles AS r ON r.tenant_id = p.tenant_id AND r.id = p.role_id
			WHERE p.permission_key = 'customer.portal_code_view' AND r.system_key IS DISTINCT FROM 'owner' AND r.system_key IS DISTINCT FROM 'manager';
		IF missing <> 0 THEN RAISE EXCEPTION 'tenant % has % other roles holding customer.portal_code_view', t, missing; END IF;
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $check1$;

-- 3b. The manager role holds it at all only: narrowing the scope of its backfilled grant (UPDATE) or
-- inserting it at another scope is refused (42501); nothing is stored.
DO $manager_scope$
DECLARE
	wanted text;
	state text;
BEGIN
	FOREACH wanted IN ARRAY ARRAY['branch', 'assigned', 'own'] LOOP
		state := NULL;
		BEGIN
			UPDATE role_permissions AS p SET scope = wanted
				FROM roles AS r
				WHERE r.tenant_id = p.tenant_id AND r.id = p.role_id AND r.is_system AND r.system_key = 'manager'
				AND p.permission_key = 'customer.portal_code_view';
			IF NOT FOUND THEN RAISE EXCEPTION 'fixture manager grant is missing'; END IF;
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '42501' THEN
			RAISE EXCEPTION 'manager customer.portal_code_view scope % expected 42501, got %', wanted, coalesce(state, 'success');
		END IF;
	END LOOP;
	-- Tenant c (no domain row, so not backfilled): a fresh manager grant at branch is refused, at all accepted.
	PERFORM set_config('app.tenant_id', current_setting('test.c'), true);
	FOREACH wanted IN ARRAY ARRAY['branch', 'assigned', 'own'] LOOP
		state := NULL;
		BEGIN
			INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
				SELECT tenant_id, id, 'customer.portal_code_view', wanted FROM roles WHERE system_key = 'manager';
			IF NOT FOUND THEN RAISE EXCEPTION 'fixture manager role is missing'; END IF;
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '42501' THEN
			RAISE EXCEPTION 'manager customer.portal_code_view inserted at %: expected 42501, got %', wanted, coalesce(state, 'success');
		END IF;
	END LOOP;
	INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
		SELECT tenant_id, id, 'customer.portal_code_view', 'all' FROM roles WHERE system_key = 'manager';
	IF NOT FOUND THEN RAISE EXCEPTION 'manager customer.portal_code_view at all was refused'; END IF;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
	IF (SELECT string_agg(p.scope, ',') FROM role_permissions AS p JOIN roles AS r
			ON r.tenant_id = p.tenant_id AND r.id = p.role_id
			WHERE r.system_key = 'manager' AND p.permission_key = 'customer.portal_code_view') IS DISTINCT FROM 'all' THEN
		RAISE EXCEPTION 'manager customer.portal_code_view grant changed';
	END IF;
END $manager_scope$;

DO $counts$
DECLARE
	label text;
BEGIN
	FOREACH label IN ARRAY ARRAY['a', 'b'] LOOP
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
	FOREACH label IN ARRAY ARRAY['a', 'b'] LOOP
		PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
		SELECT string_agg(coalesce(ro.system_key, ro.name) || ':' || p.permission_key || '=' || p.scope, ',' ORDER BY coalesce(ro.system_key, ro.name) COLLATE "C", p.permission_key COLLATE "C") INTO got
			FROM role_permissions p JOIN roles ro ON ro.tenant_id = p.tenant_id AND ro.id = p.role_id;
		expected := CASE label
			WHEN 'a' THEN 'Quản lý phụ:chat.view=branch,manager:chat.queue=branch,manager:customer.portal_code_view=all,owner:chat.view=all,owner:customer.portal_code_view=all'
			ELSE 'manager:customer.portal_code_view=all,owner:customer.portal_code_view=all' END;
		IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'tenant % grants after run 2: %', label, got; END IF;
		IF (SELECT count(*) FROM role_permissions) <> current_setting('test.count_' || label)::bigint THEN
			RAISE EXCEPTION 'tenant % gained rows on the second run', label;
		END IF;
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $check2$;

-- 4. provision_tenant (new tenants): the owner and manager templates grant it at all, nobody else.
DO $provision$
DECLARE
	src text := (SELECT p.prosrc FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
		WHERE n.nspname = 'public' AND p.proname = 'provision_tenant');
	line text;
BEGIN
	IF src IS NULL THEN RAISE EXCEPTION 'provision_tenant is missing'; END IF;
	IF (SELECT count(*) FROM regexp_matches(src, 'customer\.portal_code_view', 'g')) <> 2 THEN
		RAISE EXCEPTION 'provision_tenant must name customer.portal_code_view exactly twice';
	END IF;
	FOREACH line IN ARRAY string_to_array(src, E'\n') LOOP
		IF line ~ '^\s*"owner":' AND position('"customer.portal_code_view":"all"' IN line) = 0 THEN
			RAISE EXCEPTION 'owner template lacks customer.portal_code_view all';
		END IF;
		IF line ~ '^\s*"manager":' AND position('"customer.portal_code_view":"all"' IN line) = 0 THEN
			RAISE EXCEPTION 'manager template lacks customer.portal_code_view all';
		END IF;
		IF line ~ '^\s*"(doctor|sale|technician)":' AND position('customer.portal_code_view' IN line) > 0 THEN
			RAISE EXCEPTION 'a doctor/sale/technician template grants customer.portal_code_view';
		END IF;
	END LOOP;
END $provision$;

ROLLBACK;
