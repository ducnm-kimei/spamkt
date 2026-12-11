-- S10-02a (A4): replay the real 0085 backfill as spa_migrator, always rolled back.
-- Old owners (subtransaction xmin), manager and Sale get exactly 3/3/2 grants; doctor,
-- technician, custom Sale clones and domain-less tenants stay untouched. Check revision/cache
-- invalidation, restored context and owner protection, replay idempotency and provisioning parity.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set backfill `sed -n '/^DO \$\$/,/^END \$\$;/p' apps/api/db/migrations/0085_s10_customer_app_grants.sql`
BEGIN;

DO $setup$
DECLARE
	t uuid;
	label text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'customer-app-grant suite must run as spa_migrator, not %', current_user;
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		t := gen_random_uuid();
		PERFORM set_config('test.' || label, t::text, true);
		PERFORM set_config('app.tenant_id', t::text, true);
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S1002a ' || label, 's-' || replace(t::text, '-', ''));
		IF label <> 'c' THEN
			INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
				VALUES (gen_random_uuid(), t, 's-' || replace(t::text, '-', '') || '.test.invalid', true);
		END IF;
	END LOOP;
END $setup$;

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
INSERT INTO roles (id, tenant_id, name) VALUES (gen_random_uuid(), current_setting('test.a')::uuid, 'Sale phụ');
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, 'customer.view', 'assigned' FROM roles WHERE name = 'Sale phụ';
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

DO $before$
DECLARE
	label text;
BEGIN
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
		PERFORM public.rbac_revision_lock_current();
		PERFORM set_config('test.rev_' || label, (SELECT revision FROM rbac_revisions)::text, true);
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
	BEGIN
		INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
			SELECT tenant_id, id, 'portal.settings', 'all' FROM roles WHERE system_key = 'owner';
		RAISE EXCEPTION 'owner insert before backfill was not refused';
	EXCEPTION WHEN insufficient_privilege THEN NULL;
	END;
END $before$;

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
		RAISE EXCEPTION 'protect_owner was not re-enabled';
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
		SELECT string_agg(coalesce(ro.system_key, ro.name) || ':' || p.permission_key || '=' || p.scope, ',' ORDER BY coalesce(ro.system_key, ro.name) COLLATE "C", p.permission_key COLLATE "C") INTO got
			FROM role_permissions p JOIN roles ro ON ro.tenant_id = p.tenant_id AND ro.id = p.role_id;
		expected := CASE label
			WHEN 'a' THEN 'Sale phụ:customer.view=assigned,manager:chat.queue=branch,manager:customer.package=branch,manager:customer.portal_invite=branch,manager:portal.settings=branch,owner:chat.view=all,owner:customer.package=all,owner:customer.portal_invite=all,owner:portal.settings=all,sale:customer.package=assigned,sale:customer.portal_invite=assigned'
			WHEN 'b' THEN 'manager:customer.package=branch,manager:customer.portal_invite=branch,manager:portal.settings=branch,owner:customer.package=all,owner:customer.portal_invite=all,owner:portal.settings=all'
			ELSE NULL END;
		IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'tenant % grants after run 1: %', label, got; END IF;
		PERFORM set_config('test.grants_' || label, coalesce(got, ''), true);
		SELECT revision INTO rev FROM rbac_revisions;
		IF label <> 'c' AND rev <= current_setting('test.rev_' || label)::bigint THEN
			RAISE EXCEPTION 'tenant % revision did not advance', label;
		END IF;
		IF label = 'c' AND rev IS DISTINCT FROM current_setting('test.rev_c')::bigint THEN
			RAISE EXCEPTION 'domain-less tenant revision changed';
		END IF;
		PERFORM set_config('test.rev2_' || label, rev::text, true);
		PERFORM set_config('test.count_' || label, (SELECT count(*) FROM role_permissions)::text, true);
	END LOOP;
	-- Every domain-bearing tenant, including any pre-existing fixtures, has the exact new grants.
	FOR t IN SELECT DISTINCT d.tenant_id FROM tenant_domains AS d LOOP
		PERFORM set_config('app.tenant_id', t::text, true);
		SELECT count(*) INTO missing FROM roles AS r
			CROSS JOIN (VALUES ('portal.settings'), ('customer.portal_invite'), ('customer.package')) AS g(permission_key)
			WHERE r.is_system AND r.system_key IN ('owner', 'manager', 'sale')
			AND NOT (r.system_key = 'sale' AND g.permission_key = 'portal.settings')
			AND NOT EXISTS (SELECT 1 FROM role_permissions AS p WHERE p.tenant_id = r.tenant_id AND p.role_id = r.id
				AND p.permission_key = g.permission_key
				AND p.scope = CASE r.system_key WHEN 'owner' THEN 'all' WHEN 'manager' THEN (CASE WHEN g.permission_key = 'portal.settings' OR t IN (current_setting('test.a')::uuid, current_setting('test.b')::uuid) THEN 'branch' ELSE 'all' END) ELSE 'assigned' END);
		IF missing <> 0 THEN RAISE EXCEPTION 'tenant % lacks % customer-app grants', t, missing; END IF;
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
	BEGIN
		INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
			SELECT tenant_id, id, 'customer.export', 'all' FROM roles WHERE system_key = 'owner';
		RAISE EXCEPTION 'owner insert after backfill was not refused';
	EXCEPTION WHEN insufficient_privilege THEN NULL;
	END;
END $check1$;

SELECT :'backfill' \gexec

DO $check2$
DECLARE
	label text;
	got text;
BEGIN
	IF current_setting('app.tenant_id', true) IS DISTINCT FROM current_setting('test.a') THEN
		RAISE EXCEPTION 'tenant context was not restored on replay';
	END IF;
	IF (SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'public.role_permissions'::regclass AND tgname = 'protect_owner') IS DISTINCT FROM 'O'::"char" THEN
		RAISE EXCEPTION 'protect_owner was not re-enabled on replay';
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
		SELECT string_agg(coalesce(ro.system_key, ro.name) || ':' || p.permission_key || '=' || p.scope, ',' ORDER BY coalesce(ro.system_key, ro.name) COLLATE "C", p.permission_key COLLATE "C") INTO got
			FROM role_permissions p JOIN roles ro ON ro.tenant_id = p.tenant_id AND ro.id = p.role_id;
		IF coalesce(got, '') IS DISTINCT FROM current_setting('test.grants_' || label)
			OR (SELECT count(*) FROM role_permissions) <> current_setting('test.count_' || label)::bigint THEN
			RAISE EXCEPTION 'tenant % grants changed on replay', label;
		END IF;
		IF (SELECT revision FROM rbac_revisions) IS DISTINCT FROM current_setting('test.rev2_' || label)::bigint THEN
			RAISE EXCEPTION 'tenant % revision changed on replay', label;
		END IF;
	END LOOP;
END $check2$;

DO $provision$
DECLARE
	src text := (SELECT p.prosrc FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
		WHERE n.nspname = 'public' AND p.proname = 'provision_tenant');
	line text;
BEGIN
	IF src IS NULL THEN RAISE EXCEPTION 'provision_tenant is missing'; END IF;
	IF (SELECT count(*) FROM regexp_matches(src, 'portal\.settings', 'g')) <> 2
		OR (SELECT count(*) FROM regexp_matches(src, 'customer\.portal_invite', 'g')) <> 3
		OR (SELECT count(*) FROM regexp_matches(src, 'customer\.package', 'g')) <> 3 THEN
		RAISE EXCEPTION 'provision_tenant customer-app template counts are wrong';
	END IF;
	FOREACH line IN ARRAY string_to_array(src, E'\n') LOOP
		IF line ~ '^\s*"owner":' AND (position('"portal.settings":"all"' IN line) = 0
			OR position('"customer.portal_invite":"all"' IN line) = 0 OR position('"customer.package":"all"' IN line) = 0) THEN
			RAISE EXCEPTION 'owner template lacks customer-app all grants';
		END IF;
		-- S15-06a (migration 0095, ADR 0003 M6 / A12): the manager's customer actions moved to all.
		IF line ~ '^\s*"manager":' AND (position('"portal.settings":"branch"' IN line) = 0
			OR position('"customer.portal_invite":"all"' IN line) = 0 OR position('"customer.package":"all"' IN line) = 0) THEN
			RAISE EXCEPTION 'manager template lacks customer-app grants (portal.settings branch, customer actions all)';
		END IF;
		IF line ~ '^\s*"sale":' AND (position('"customer.portal_invite":"assigned"' IN line) = 0
			OR position('"customer.package":"assigned"' IN line) = 0 OR position('portal.settings' IN line) > 0) THEN
			RAISE EXCEPTION 'sale template customer-app grants are wrong';
		END IF;
		IF line ~ '^\s*"(doctor|technician)":' AND line ~ '(portal\.settings|customer\.portal_invite|customer\.package)' THEN
			RAISE EXCEPTION 'doctor/technician template grants customer-app permissions';
		END IF;
	END LOOP;
END $provision$;

ROLLBACK;
