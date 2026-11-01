-- S1-14h owner-side suite (migration 0026; permissions.md §2, owner decision (a) of 1/11/2026), run as
-- spa_migrator in the Compose migrate service from the repository root, in one transaction that is
-- always rolled back. Re-runs the backfill block of the migration (read from the file, so the test
-- cannot drift from it) against a tenant whose system manager role predates the grant:
--   1. every is_system manager role gets shift.register = own, in every tenant;
--   2. a custom role, the other system roles and the manager's other grants are untouched;
--      (tenant ids come from tenant_domains); each tenant's RBAC revision advances; app.tenant_id is
--      restored to what it was;
--   3. a second run changes nothing (idempotent) and leaves app.tenant_id as before.
-- New tenants are covered by test/db/platform-provisioning.test.ts (parity with SYSTEM_ROLE_TEMPLATES).
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set backfill `sed -n '/^DO \$\$/,/^END \$\$;/p' apps/api/db/migrations/0026_manager_shift_register.sql`
BEGIN;

DO $setup$
DECLARE
	a uuid := gen_random_uuid();
	b uuid := gen_random_uuid();
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'manager-shift-register suite must run as spa_migrator, not %', current_user;
	END IF;
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'S114h A', 's-' || replace(a::text, '-', ''));
	INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
		VALUES (gen_random_uuid(), a, 's-' || replace(a::text, '-', '') || '.test.invalid', true);
	INSERT INTO roles (id, tenant_id, name, system_key, is_system) VALUES
		(gen_random_uuid(), a, 'Quản lý', 'manager', true),
		(gen_random_uuid(), a, 'KTV', 'technician', true),
		(gen_random_uuid(), a, 'Sale', 'sale', true),
		(gen_random_uuid(), a, 'Bác sỹ', 'doctor', true);
	INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
		SELECT a, id, 'shift.register', 'own' FROM roles WHERE tenant_id = a AND system_key = 'technician';
	INSERT INTO roles (id, tenant_id, name) VALUES (gen_random_uuid(), a, 'Quản lý phụ');
	INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
		SELECT a, id, 'shift.view', 'branch' FROM roles WHERE tenant_id = a AND name IN ('Quản lý', 'Quản lý phụ');
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'S114h B', 's-' || replace(b::text, '-', ''));
	INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
		VALUES (gen_random_uuid(), b, 's-' || replace(b::text, '-', '') || '.test.invalid', true);
	INSERT INTO roles (id, tenant_id, name, system_key, is_system) VALUES (gen_random_uuid(), b, 'Quản lý', 'manager', true);
	PERFORM set_config('test.b', b::text, true);
	PERFORM set_config('test.rev_b', (SELECT revision FROM rbac_revisions WHERE tenant_id = b)::text, true);
	PERFORM set_config('app.tenant_id', a::text, true);
	PERFORM set_config('test.a', a::text, true);
	PERFORM set_config('test.rev_a', (SELECT revision FROM rbac_revisions WHERE tenant_id = a)::text, true);
END $setup$;

SELECT :'backfill' \gexec

DO $check1$
DECLARE
	a uuid := current_setting('test.a')::uuid;
	b uuid := current_setting('test.b')::uuid;
	got text;
	rev bigint;
BEGIN
	-- The backfill leaves app.tenant_id as it found it (tenant A, set by the setup).
	IF current_setting('app.tenant_id', true) IS DISTINCT FROM a::text THEN
		RAISE EXCEPTION 'app.tenant_id after the backfill: %', current_setting('app.tenant_id', true);
	END IF;
	SELECT revision INTO rev FROM rbac_revisions WHERE tenant_id = a;
	IF rev <= current_setting('test.rev_a')::bigint THEN RAISE EXCEPTION 'tenant A revision did not advance'; END IF;
	PERFORM set_config('app.tenant_id', b::text, true);
	SELECT revision INTO rev FROM rbac_revisions WHERE tenant_id = b;
	IF rev <= current_setting('test.rev_b')::bigint THEN RAISE EXCEPTION 'tenant B revision did not advance'; END IF;
	PERFORM set_config('app.tenant_id', a::text, true);
	SELECT string_agg(ro.name || ':' || p.permission_key || '=' || p.scope, ',' ORDER BY ro.name, p.permission_key) INTO got
	  FROM role_permissions p JOIN roles ro ON ro.tenant_id = p.tenant_id AND ro.id = p.role_id;
	IF got IS DISTINCT FROM 'KTV:shift.register=own,Quản lý:shift.register=own,Quản lý:shift.view=branch,Quản lý phụ:shift.view=branch' THEN RAISE EXCEPTION 'tenant A grants after backfill (technician, sale, doctor and the custom role must not change): %', got; END IF;
	PERFORM set_config('app.tenant_id', b::text, true);
	SELECT string_agg(ro.name || ':' || p.permission_key || '=' || p.scope, ',' ORDER BY ro.name, p.permission_key) INTO got
	  FROM role_permissions p JOIN roles ro ON ro.tenant_id = p.tenant_id AND ro.id = p.role_id;
	IF got IS DISTINCT FROM 'Quản lý:shift.register=own' THEN RAISE EXCEPTION 'tenant B grants after backfill: %', got; END IF;
END $check1$;

SELECT :'backfill' \gexec

DO $check2$
DECLARE
	a uuid := current_setting('test.a')::uuid;
	b uuid := current_setting('test.b')::uuid;
	got text;
BEGIN
	PERFORM set_config('app.tenant_id', a::text, true);
	SELECT string_agg(ro.name || ':' || p.permission_key || '=' || p.scope, ',' ORDER BY ro.name, p.permission_key) INTO got
	  FROM role_permissions p JOIN roles ro ON ro.tenant_id = p.tenant_id AND ro.id = p.role_id;
	IF got IS DISTINCT FROM 'KTV:shift.register=own,Quản lý:shift.register=own,Quản lý:shift.view=branch,Quản lý phụ:shift.view=branch' THEN RAISE EXCEPTION 'tenant A grants after the second run: %', got; END IF;
END $check2$;

ROLLBACK;
