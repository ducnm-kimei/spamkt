-- S2-02 owner-side regression suite (0031, P-03 (a), Q-24 (a)), run as spa_migrator
-- from the repository root. Replays the actual backfill, always rolls back. Existing owners
-- have subtransaction xmin values, so owner protection must require the migration escape hatch.
-- Covers exact grants, custom roles, domain-less tenants, revision bumps, context restoration,
-- trigger restoration and idempotence. New tenant parity: platform-provisioning.test.ts.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set backfill `sed -n '/^DO \$\$/,/^END \$\$;/p' apps/api/db/migrations/0031_s2_chat_queue_channel_view.sql`
BEGIN;

DO $setup$
DECLARE
	t uuid;
	label text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 's2-permission-catalogue suite must run as spa_migrator, not %', current_user;
	END IF;
	FOREACH label IN ARRAY ARRAY['a', 'b', 'c'] LOOP
		t := gen_random_uuid();
		PERFORM set_config('test.' || label, t::text, true);
		PERFORM set_config('app.tenant_id', t::text, true);
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S202 ' || label, 's-' || replace(t::text, '-', ''));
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
-- Seed the historical grant via the documented escape hatch: subtransaction xmin already
-- differs from the top-level xid, even before RELEASE. Restore protection before testing it.
ALTER TABLE public.role_permissions DISABLE TRIGGER protect_owner;
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, 'chat.view', 'all' FROM roles WHERE system_key = 'owner';
ALTER TABLE public.role_permissions ENABLE TRIGGER protect_owner;
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	SELECT gen_random_uuid(), current_setting('test.a')::uuid, k, k, true
	FROM unnest(ARRAY['manager', 'sale', 'doctor', 'technician']) AS k;
INSERT INTO roles (id, tenant_id, name) VALUES (gen_random_uuid(), current_setting('test.a')::uuid, 'Sale phụ');
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, 'chat.view', 'assigned' FROM roles WHERE name = 'Sale phụ';
INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
	SELECT tenant_id, id, 'chat.queue', 'branch' FROM roles WHERE system_key = 'manager';

SELECT set_config('app.tenant_id', current_setting('test.b'), true);
SAVEPOINT owner_b;
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	VALUES (gen_random_uuid(), current_setting('test.b')::uuid, 'Owner', 'owner', true);
RELEASE SAVEPOINT owner_b;
INSERT INTO roles (id, tenant_id, name, system_key, is_system)
	VALUES (gen_random_uuid(), current_setting('test.b')::uuid, 'sale', 'sale', true);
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
			SELECT tenant_id, id, 'chat.queue', 'all' FROM roles WHERE system_key = 'owner';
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
      WHEN 'a' THEN 'Sale phụ:chat.view=assigned,manager:channel.view=branch,manager:chat.queue=branch,owner:channel.view=all,owner:chat.queue=all,owner:chat.view=all,sale:chat.queue=branch'
      WHEN 'b' THEN 'owner:channel.view=all,owner:chat.queue=all,sale:chat.queue=branch'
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

SELECT :'backfill' \gexec

DO $check2$
DECLARE
  label text;
  got text;
  expected text;
  rev bigint;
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
      WHEN 'a' THEN 'Sale phụ:chat.view=assigned,manager:channel.view=branch,manager:chat.queue=branch,owner:channel.view=all,owner:chat.queue=all,owner:chat.view=all,sale:chat.queue=branch'
      WHEN 'b' THEN 'owner:channel.view=all,owner:chat.queue=all,sale:chat.queue=branch'
      ELSE NULL END;
    IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'tenant % grants after run 2: %', label, got; END IF;
    SELECT revision INTO rev FROM rbac_revisions;
    IF label <> 'c' AND rev <= current_setting('test.rev_' || label)::bigint THEN
      RAISE EXCEPTION 'tenant % revision did not advance', label;
    END IF;
    IF label = 'c' AND rev IS DISTINCT FROM current_setting('test.rev_c')::bigint THEN
      RAISE EXCEPTION 'domain-less tenant revision changed';
    END IF;
  END LOOP;
  PERFORM set_config('app.tenant_id', current_setting('test.a'), true);
END $check2$;

ROLLBACK;
