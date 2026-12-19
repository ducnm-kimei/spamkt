-- S25-01a owner-side regression suite (0114, Q-89/Q-92, permissions.md §2), run as spa_migrator from the
-- repository root in one transaction that is always rolled back. Replays the actual backfill block of
-- the migration (read from the file, so the test cannot drift from it):
--   1. owner (all) and Quản lý (branch) system roles get inventory.cost_view in every tenant with a
--      domain row; Bác sỹ, Sale, KTV and custom roles (even a clone of Quản lý) are untouched;
--      a domain-less tenant is skipped; revisions advance (permission caches invalidated, US-TEN-17);
--      app.tenant_id and protect_owner are restored;
--   2. a second run changes nothing;
--   3. provision_tenant carries exactly the two new template grants.
-- New tenant parity with SYSTEM_ROLE_TEMPLATES: test/db/platform-provisioning.test.ts; row counts of a
-- provisioned tenant: test/db/platform-provisioning.test.sql.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set backfill `sed -n '/^DO \$\$/,/^END \$\$;/p' apps/api/db/migrations/0114_s25_product_sale_price_lot_cost.sql`
BEGIN;

DO $setup$
DECLARE
	t uuid;
	label text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'inventory-cost-view-grant suite must run as spa_migrator, not %', current_user;
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		t := gen_random_uuid();
		PERFORM set_config('test.' || label, t::text, true);
		PERFORM set_config('app.tenant_id', t::text, true);
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S802a ' || label, 's-' || replace(t::text, '-', ''));
		IF label <> 'c' THEN
			INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
				VALUES (gen_random_uuid(), t, 's-' || replace(t::text, '-', '') || '.test.invalid', true);
		END IF;
	END LOOP;
END $setup$;

-- Tenant A: an owner predating the migration (subtransaction xmin, so protect_owner refuses later
-- grants), the four other system roles, and a custom clone of Quản lý.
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
INSERT INTO roles (id, tenant_id, name) VALUES (gen_random_uuid(), current_setting('test.a')::uuid, 'Quản lý phụ');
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

DO $before$
BEGIN
	BEGIN
		INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
			SELECT tenant_id, id, 'inventory.cost_view', 'all' FROM roles WHERE system_key = 'owner';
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
			WHEN 'a' THEN 'Quản lý phụ:chat.view=branch,manager:chat.queue=branch,manager:inventory.cost_view=branch,owner:chat.view=all,owner:inventory.cost_view=all'
			WHEN 'b' THEN 'manager:inventory.cost_view=branch,owner:inventory.cost_view=all'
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
	-- Every tenant with a domain row (not only the fixtures): the owner and Quản lý system roles hold it.
	FOR t IN SELECT DISTINCT d.tenant_id FROM tenant_domains AS d LOOP
		PERFORM set_config('app.tenant_id', t::text, true);
		SELECT count(*) INTO missing FROM roles AS r
			WHERE r.is_system AND r.system_key IN ('owner', 'manager')
			AND NOT EXISTS (SELECT 1 FROM role_permissions AS p WHERE p.tenant_id = r.tenant_id AND p.role_id = r.id
				AND p.permission_key = 'inventory.cost_view'
				AND p.scope = CASE r.system_key WHEN 'owner' THEN 'all' ELSE 'branch' END);
		IF missing <> 0 THEN RAISE EXCEPTION 'tenant % has % owner/manager roles without inventory.cost_view', t, missing; END IF;
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $check1$;

DO $after$
BEGIN
	BEGIN
		INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
			SELECT tenant_id, id, 'customer.export', 'all' FROM roles WHERE system_key = 'owner';
		RAISE EXCEPTION 'owner insert after backfill was not refused';
	EXCEPTION WHEN insufficient_privilege THEN NULL;
	END;
END $after$;

DO $revisions2$
DECLARE
	label text;
BEGIN
	FOREACH label IN ARRAY ARRAY['a', 'b'] LOOP
		PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
		PERFORM set_config('test.count_' || label, (SELECT count(*) FROM role_permissions)::text, true);
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $revisions2$;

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
	IF (SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'public.role_permissions'::regclass AND tgname = 'protect_owner') IS DISTINCT FROM 'O'::"char" THEN
		RAISE EXCEPTION 'protect_owner was not re-enabled';
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
		SELECT string_agg(coalesce(ro.system_key, ro.name) || ':' || p.permission_key || '=' || p.scope, ',' ORDER BY coalesce(ro.system_key, ro.name) COLLATE "C", p.permission_key COLLATE "C") INTO got
			FROM role_permissions p JOIN roles ro ON ro.tenant_id = p.tenant_id AND ro.id = p.role_id;
		expected := CASE label
			WHEN 'a' THEN 'Quản lý phụ:chat.view=branch,manager:chat.queue=branch,manager:inventory.cost_view=branch,owner:chat.view=all,owner:inventory.cost_view=all'
			WHEN 'b' THEN 'manager:inventory.cost_view=branch,owner:inventory.cost_view=all'
			ELSE NULL END;
		IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'tenant % grants after run 2: %', label, got; END IF;
		IF label <> 'c' AND (SELECT count(*) FROM role_permissions) <> current_setting('test.count_' || label)::bigint THEN
			RAISE EXCEPTION 'tenant % gained rows on the second run', label;
		END IF;
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $check2$;

-- provision_tenant (new tenants): the owner template grants it at all, Quản lý at branch, nobody else.
DO $provision$
DECLARE
	src text := (SELECT p.prosrc FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
		WHERE n.nspname = 'public' AND p.proname = 'provision_tenant');
	line text;
BEGIN
	IF src IS NULL THEN RAISE EXCEPTION 'provision_tenant is missing'; END IF;
	IF (SELECT count(*) FROM regexp_matches(src, 'inventory\.cost_view', 'g')) <> 2 THEN
		RAISE EXCEPTION 'provision_tenant must name inventory.cost_view exactly twice';
	END IF;
	FOREACH line IN ARRAY string_to_array(src, E'\n') LOOP
		IF line ~ '^\s*"owner":' AND position('"inventory.cost_view":"all"' IN line) = 0 THEN
			RAISE EXCEPTION 'owner template lacks inventory.cost_view all';
		END IF;
		IF line ~ '^\s*"manager":' AND position('"inventory.cost_view":"branch"' IN line) = 0 THEN
			RAISE EXCEPTION 'manager template lacks inventory.cost_view branch';
		END IF;
		IF line ~ '^\s*"(doctor|sale|technician)":' AND position('inventory.cost_view' IN line) > 0 THEN
			RAISE EXCEPTION 'a doctor/sale/technician template grants inventory.cost_view';
		END IF;
	END LOOP;
END $provision$;

ROLLBACK;
