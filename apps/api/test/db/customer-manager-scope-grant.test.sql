-- S15-06a owner-side suite (migration 0095, ADR 0003 M6 / A12 / M19, permissions.md §2 / §7.13;
-- CLAUDE.md invariants 1 and 3), run as spa_migrator from the repository root in one transaction that
-- is always rolled back. Replays the actual backfill block of the migration (read from the file, so
-- the test cannot drift from it):
--   1. the Quản lý (manager) system role holds the 7 customer permissions at all in every tenant with
--      a domain row (a branch row is widened, a missing row is added, an all row stays one row);
--      owner, Bác sỹ, Sale, KTV and custom roles (even a clone of Quản lý) are untouched;
--      customer.import / customer.export are never granted to the manager; portal.settings and
--      channel.connect stay at branch; a domain-less tenant is skipped; revisions of the touched
--      tenants advance (permission caches invalidated, US-TEN-17); app.tenant_id is restored;
--   2. a second run changes nothing;
--   3. provision_tenant grants the 7 keys to Quản lý at all, portal.settings / channel.connect at
--      branch, and no customer.import / customer.export;
--   4. customers.primary_branch_id is nullable and its branch FK is still in place.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set backfill `sed -n '/^DO \$\$/,/^END \$\$;/p' apps/api/db/migrations/0095_s15_customer_scope_manager.sql`
BEGIN;

DO $setup$
DECLARE
	t uuid;
	label text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'customer-manager-scope-grant suite must run as spa_migrator, not %', current_user;
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		t := gen_random_uuid();
		PERFORM set_config('test.' || label, t::text, true);
		PERFORM set_config('app.tenant_id', t::text, true);
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S1506a ' || label, 's-' || replace(t::text, '-', ''));
		IF label <> 'c' THEN
			INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
				VALUES (gen_random_uuid(), t, 's-' || replace(t::text, '-', '') || '.test.invalid', true);
		END IF;
	END LOOP;
END $setup$;

-- Tenant A: the five system roles and a custom clone of Quản lý. The owner role is inserted in this
-- transaction, so its grants are insertable (xmin rule of protect_owner, 0015). The manager holds six
-- of the seven customer keys at branch (customer.package missing), plus portal.settings and
-- channel.connect at branch.
SELECT set_config('app.tenant_id', current_setting('test.a'), true);
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	SELECT gen_random_uuid(), current_setting('test.a')::uuid, k, k, true
	FROM unnest(ARRAY['owner', 'manager', 'sale', 'doctor', 'technician']) AS k;
INSERT INTO roles (id, tenant_id, name, based_on_role_id)
	SELECT gen_random_uuid(), current_setting('test.a')::uuid, 'Quản lý phụ', id FROM roles WHERE system_key = 'manager';
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, g.k, 'all' FROM roles, unnest(ARRAY['customer.view', 'customer.import']) AS g(k)
	WHERE system_key = 'owner';
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, g.k, 'branch' FROM roles, unnest(ARRAY['customer.view', 'customer.edit',
		'customer.clinical.view', 'customer.clinical.note', 'customer.phone.full', 'customer.portal_invite',
		'portal.settings', 'channel.connect']) AS g(k)
	WHERE system_key = 'manager';
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, 'customer.view', CASE system_key WHEN 'doctor' THEN 'all' ELSE 'assigned' END
	FROM roles WHERE system_key IN ('doctor', 'sale', 'technician');
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, 'customer.view', 'branch' FROM roles WHERE name = 'Quản lý phụ';

-- Tenant B: a manager already holding customer.view at all and customer.edit at branch.
SELECT set_config('app.tenant_id', current_setting('test.b'), true);
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	VALUES (gen_random_uuid(), current_setting('test.b')::uuid, 'manager', 'manager', true);
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, g.k, g.s FROM roles,
		(VALUES ('customer.view', 'all'), ('customer.edit', 'branch')) AS g(k, s)
	WHERE system_key = 'manager';

-- Tenant C (no domain row): a manager at branch, never backfilled.
SELECT set_config('app.tenant_id', current_setting('test.c'), true);
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	VALUES (gen_random_uuid(), current_setting('test.c')::uuid, 'manager', 'manager', true);
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, 'customer.view', 'branch' FROM roles WHERE system_key = 'manager';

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

CREATE FUNCTION public.s1506_grants_of(label text) RETURNS text LANGUAGE plpgsql AS $fn$
DECLARE
	got text;
BEGIN
	PERFORM set_config('app.tenant_id', current_setting('test.' || label), true);
	SELECT string_agg(coalesce(ro.system_key, ro.name) || ':' || p.permission_key || '=' || p.scope, ','
			ORDER BY coalesce(ro.system_key, ro.name) COLLATE "C", p.permission_key COLLATE "C") INTO got
		FROM role_permissions p JOIN roles ro ON ro.tenant_id = p.tenant_id AND ro.id = p.role_id;
	RETURN got;
END $fn$;

CREATE FUNCTION public.s1506_expected_grants(label text) RETURNS text LANGUAGE sql AS $fn$
	SELECT CASE label
		WHEN 'a' THEN 'Quản lý phụ:customer.view=branch,doctor:customer.view=all,'
			'manager:channel.connect=branch,manager:customer.clinical.note=all,manager:customer.clinical.view=all,'
			'manager:customer.edit=all,manager:customer.package=all,manager:customer.phone.full=all,'
			'manager:customer.portal_invite=all,manager:customer.view=all,manager:portal.settings=branch,'
			'owner:customer.import=all,owner:customer.view=all,sale:customer.view=assigned,'
			'technician:customer.view=assigned'
		WHEN 'b' THEN 'manager:customer.clinical.note=all,manager:customer.clinical.view=all,'
			'manager:customer.edit=all,manager:customer.package=all,manager:customer.phone.full=all,'
			'manager:customer.portal_invite=all,manager:customer.view=all'
		ELSE 'manager:customer.view=branch' END
$fn$;

DO $check1$
DECLARE
	label text;
	got text;
	rev bigint;
	t uuid;
	missing integer;
BEGIN
	IF current_setting('app.tenant_id', true) IS DISTINCT FROM current_setting('test.a') THEN
		RAISE EXCEPTION 'tenant context was not restored';
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		got := public.s1506_grants_of(label);
		IF got IS DISTINCT FROM public.s1506_expected_grants(label) THEN
			RAISE EXCEPTION 'tenant % grants after run 1: %', label, got;
		END IF;
		SELECT revision INTO rev FROM rbac_revisions;
		IF label <> 'c' AND rev <= current_setting('test.rev_' || label)::bigint THEN
			RAISE EXCEPTION 'tenant % revision did not advance', label;
		END IF;
		IF label = 'c' AND rev IS DISTINCT FROM current_setting('test.rev_c')::bigint THEN
			RAISE EXCEPTION 'domain-less tenant revision changed';
		END IF;
	END LOOP;
	-- Every tenant with a domain row (not only the fixtures): each Quản lý system role holds the 7
	-- keys at all, and never customer.import / customer.export.
	FOR t IN SELECT DISTINCT d.tenant_id FROM tenant_domains AS d LOOP
		PERFORM set_config('app.tenant_id', t::text, true);
		SELECT count(*) INTO missing FROM roles AS r
			CROSS JOIN unnest(ARRAY['customer.view', 'customer.edit', 'customer.clinical.view',
				'customer.clinical.note', 'customer.phone.full', 'customer.portal_invite', 'customer.package']) AS k(key)
			WHERE r.is_system AND r.system_key = 'manager'
			AND NOT EXISTS (SELECT 1 FROM role_permissions AS p WHERE p.tenant_id = r.tenant_id AND p.role_id = r.id
				AND p.permission_key = k.key AND p.scope = 'all');
		IF missing <> 0 THEN RAISE EXCEPTION 'tenant % lacks % manager customer grants at all', t, missing; END IF;
		SELECT count(*) INTO missing FROM role_permissions AS p JOIN roles AS r ON r.tenant_id = p.tenant_id AND r.id = p.role_id
			WHERE r.is_system AND r.system_key = 'manager' AND p.permission_key IN ('customer.import', 'customer.export');
		IF missing <> 0 THEN RAISE EXCEPTION 'tenant % manager holds customer.import/export', t; END IF;
	END LOOP;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $check1$;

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
BEGIN
	IF current_setting('app.tenant_id', true) IS DISTINCT FROM current_setting('test.a') THEN
		RAISE EXCEPTION 'tenant context was not restored';
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		got := public.s1506_grants_of(label);
		IF got IS DISTINCT FROM public.s1506_expected_grants(label) THEN
			RAISE EXCEPTION 'tenant % grants after run 2: %', label, got;
		END IF;
		IF (SELECT count(*) FROM role_permissions) <> current_setting('test.count_' || label)::bigint THEN
			RAISE EXCEPTION 'tenant % gained rows on the second run', label;
		END IF;
	END LOOP;
	IF current_setting('app.tenant_id', true) IS DISTINCT FROM current_setting('test.c') THEN
		RAISE EXCEPTION 'grants_of did not set the tenant context';
	END IF;
	PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $check2$;

-- 3. provision_tenant (new tenants): the manager template line.
DO $provision$
DECLARE
	src text := (SELECT pg_get_functiondef(p.oid) FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
		WHERE n.nspname = 'public' AND p.proname = 'provision_tenant');
	line text;
	manager_line text;
	key text;
BEGIN
	IF src IS NULL THEN RAISE EXCEPTION 'provision_tenant is missing'; END IF;
	FOREACH line IN ARRAY string_to_array(src, E'\n') LOOP
		IF line ~ '^\s*"manager":' THEN manager_line := line; END IF;
	END LOOP;
	IF manager_line IS NULL THEN RAISE EXCEPTION 'provision_tenant has no manager template line'; END IF;
	FOREACH key IN ARRAY ARRAY['customer.view', 'customer.edit', 'customer.clinical.view', 'customer.clinical.note',
			'customer.phone.full', 'customer.portal_invite', 'customer.package'] LOOP
		IF position(format('"%s":"all"', key) IN manager_line) = 0 THEN
			RAISE EXCEPTION 'manager template lacks % all', key;
		END IF;
	END LOOP;
	IF position('"portal.settings":"branch"' IN manager_line) = 0 THEN
		RAISE EXCEPTION 'manager template lacks portal.settings branch';
	END IF;
	IF position('"channel.connect":"branch"' IN manager_line) = 0 THEN
		RAISE EXCEPTION 'manager template lacks channel.connect branch';
	END IF;
	IF manager_line ~ '"customer\.(import|export)"' THEN
		RAISE EXCEPTION 'manager template grants customer.import/export';
	END IF;
	IF manager_line ~ '"customer\.[a-z_.]+":"branch"' THEN
		RAISE EXCEPTION 'manager template still holds a customer key at branch';
	END IF;
END $provision$;

-- 4. customers.primary_branch_id is nullable; the composite branch FK is unchanged.
DO $nullable$
BEGIN
	IF (SELECT a.attnotnull FROM pg_attribute AS a
			WHERE a.attrelid = 'public.customers'::regclass AND a.attname = 'primary_branch_id' AND NOT a.attisdropped)
			IS DISTINCT FROM false THEN
		RAISE EXCEPTION 'customers.primary_branch_id is still NOT NULL';
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint AS c
			WHERE c.conrelid = 'public.customers'::regclass AND c.conname = 'customers_primary_branch_fk'
			AND c.contype = 'f' AND c.confrelid = 'public.branches'::regclass) THEN
		RAISE EXCEPTION 'customers_primary_branch_fk is missing';
	END IF;
END $nullable$;

ROLLBACK;
