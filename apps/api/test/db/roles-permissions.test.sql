-- S1-05b owner-side suite (migration 0015; docs/plan/erd.md §2 and §4; CLAUDE.md invariants 1-3),
-- run as spa_migrator in the Compose migrate service, in one transaction that is always rolled back
-- (ROLLBACK at the end, or psql stopping on the first failure). Tenant rows only under their own
-- app.tenant_id (FORCE RLS applies to the owner too). The triggers hold for the table owner as well,
-- so every protection is exercised here as spa_migrator; spa_app's view is in
-- test/isolation/roles-permissions.test.ts.
--   1. Catalog: ENABLE + FORCE RLS and exactly the tenant policy; keys and FK actions; exact table
--      and column ACL (spa_app only), roles_based_on_role_fk ON DELETE SET NULL (based_on_role_id);
--      the four triggers (row protect_owner, statement no_truncate), plain SECURITY INVOKER with a
--      fixed search_path, owned by spa_migrator.
--   2. Constraints: names (blank, unique per tenant case-insensitively), system key values and
--      uniqueness, is_system consistency, system roles without creator / clone source, version,
--      scope and key format, tenant-leading FKs refusing another tenant's role / user.
--   3. Owner protection: owner role UPDATE (also no-op) / DELETE refused; system_key promotion and
--      demotion refused; owner grants UPDATE (also no-op) / DELETE refused, rows moved into or out
--      of owner refused; channel.connect only on the owner and manager system roles (INSERT and
--      UPDATE; 0015, 0093: a manager INSERT succeeds, a custom or unknown role is refused); owner grants insertable
--      only by the transaction that inserted the owner role (a subtransaction does not count; a later
--      transaction is covered by test/isolation/roles-permissions.test.ts); TRUNCATE refused.
--   4. Deleting a custom role cascades its grants and clears based_on_role_id of its clones.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	tbl regclass;
	a uuid := gen_random_uuid();
	b uuid := gen_random_uuid();
	ub uuid := gen_random_uuid();
	owner_a uuid := gen_random_uuid();
	manager_a uuid := gen_random_uuid();
	custom_a uuid := gen_random_uuid();
	clone_a uuid := gen_random_uuid();
	role_b uuid := gen_random_uuid();
	expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
	got text;
	n int;
	state text;
	expected text;
	stmt text;
	priv text;
	role text;
	cases text[];
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'roles-permissions suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	FOREACH tbl IN ARRAY ARRAY['public.roles'::regclass, 'public.role_permissions'::regclass] LOOP
		SELECT count(*) INTO n FROM pg_class
		 WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
		   AND pg_get_userbyid(relowner) = 'spa_migrator';
		IF n <> 1 THEN RAISE EXCEPTION '%: owner spa_migrator with ENABLE + FORCE RLS missing', tbl; END IF;
		SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
		                  polroles::regrole[]::text || ':' ||
		                  pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
		  INTO got FROM pg_policy WHERE polrelid = tbl;
		IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
		SELECT string_agg(e, ',' ORDER BY e) INTO got
		  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
		               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
		          FROM pg_class c, aclexplode(c.relacl) a
		         WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
		IF got IS DISTINCT FROM 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT' THEN
			RAISE EXCEPTION '%: table ACL is %', tbl, got;
		END IF;
		FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_relay'] LOOP
			FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
				IF has_table_privilege(role, tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
						AND has_any_column_privilege(role, tbl, priv)) THEN
					RAISE EXCEPTION '%: % has %', tbl, role, priv;
				END IF;
			END LOOP;
		END LOOP;
	END LOOP;
	SELECT string_agg(e, ',' ORDER BY e) INTO got
	  FROM (SELECT c.relname || '.' || col.attname || ':' || pg_get_userbyid(a.grantee) || ':' ||
	               a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_class c JOIN pg_attribute col ON col.attrelid = c.oid, aclexplode(col.attacl) a
	         WHERE c.oid IN ('public.roles'::regclass, 'public.role_permissions'::regclass)) AS acl;
	IF got IS DISTINCT FROM
		'role_permissions.scope:spa_app:UPDATE,role_permissions.updated_at:spa_app:UPDATE,'
		'roles.name:spa_app:UPDATE,roles.updated_at:spa_app:UPDATE,roles.version:spa_app:UPDATE' THEN
		RAISE EXCEPTION 'roles / role_permissions: column ACL is %', got;
	END IF;
	SELECT string_agg(conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid), ';' ORDER BY conname) INTO got
	  FROM pg_constraint WHERE conrelid IN ('public.roles'::regclass, 'public.role_permissions'::regclass) AND contype IN ('f', 'p', 'u');
	IF got IS DISTINCT FROM
		'role_permissions role_permissions_pkey PRIMARY KEY (tenant_id, role_id, permission_key);'
		'role_permissions role_permissions_role_fk FOREIGN KEY (tenant_id, role_id) REFERENCES roles(tenant_id, id) ON DELETE CASCADE;'
		'roles roles_based_on_role_fk FOREIGN KEY (tenant_id, based_on_role_id) REFERENCES roles(tenant_id, id) ON DELETE SET NULL (based_on_role_id);'
		'roles roles_created_by_fk FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id);'
		'roles roles_pkey PRIMARY KEY (id);'
		'roles roles_tenant_fk FOREIGN KEY (tenant_id, tenant_id) REFERENCES tenants(tenant_id, id);'
		'roles roles_tenant_id_id_key UNIQUE (tenant_id, id);'
		'roles roles_tenant_id_system_key_key UNIQUE (tenant_id, system_key)' THEN
		RAISE EXCEPTION 'roles / role_permissions: keys are %', got;
	END IF;
	-- Hand-written in 0015: drizzle-kit emits plain SET NULL, which would also null tenant_id.
	SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
	 WHERE conrelid = 'public.roles'::regclass AND conname = 'roles_based_on_role_fk';
	IF got IS DISTINCT FROM 'FOREIGN KEY (tenant_id, based_on_role_id) REFERENCES roles(tenant_id, id) ON DELETE SET NULL (based_on_role_id)' THEN
		RAISE EXCEPTION 'roles_based_on_role_fk lost its SET NULL column list: %', got;
	END IF;
	SELECT pg_get_indexdef('public.roles_tenant_id_name_key'::regclass) INTO got;
	IF got IS DISTINCT FROM 'CREATE UNIQUE INDEX roles_tenant_id_name_key ON public.roles USING btree (tenant_id, lower(name))' THEN
		RAISE EXCEPTION 'roles: name index is %', got;
	END IF;
	SELECT string_agg(t.tgrelid::regclass::text || ':' || t.tgname || ':' || t.tgtype::text || ':' ||
	                  t.tgenabled::text || ':' || p.oid::regprocedure::text || ':' || p.prosecdef::text || ':' ||
	                  coalesce(array_to_string(p.proconfig, ','), '') || ':' || pg_get_userbyid(p.proowner), ';'
	                  ORDER BY t.tgrelid::regclass::text, t.tgname)
	  INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
	 WHERE t.tgrelid IN ('public.roles'::regclass, 'public.role_permissions'::regclass) AND NOT t.tgisinternal;
	-- tgtype: ROW (1) | BEFORE (2) | INSERT (4) | DELETE (8) | UPDATE (16) | TRUNCATE (32).
	-- rbac_revision_* (0021, S1-08c): the statement-level RBAC revision bump (SECURITY INVOKER);
	-- rbac_revision_lock / rbac_revision_truncate (0022, #244): the lock order and the TRUNCATE
	-- refusal; all asserted in rbac-revision.test.sql. roles has the lock (INSERT too), no bump.
	IF got IS DISTINCT FROM
		'role_permissions:no_truncate:34:O:role_tables_refuse_truncate():false:search_path=pg_catalog:spa_migrator;'
		'role_permissions:protect_owner:31:O:role_permissions_protect_owner():false:search_path=pg_catalog:spa_migrator;'
		'role_permissions:rbac_revision_delete:8:O:rbac_revision_bump():false:search_path=pg_catalog:spa_migrator;'
		'role_permissions:rbac_revision_insert:4:O:rbac_revision_bump():false:search_path=pg_catalog:spa_migrator;'
		'role_permissions:rbac_revision_lock:30:O:rbac_revision_lock():false:search_path=pg_catalog:spa_migrator;'
		'role_permissions:rbac_revision_truncate:34:O:refuse_truncate():false:search_path=pg_catalog:spa_migrator;'
		'role_permissions:rbac_revision_update:16:O:rbac_revision_bump():false:search_path=pg_catalog:spa_migrator;'
		'roles:no_truncate:34:O:role_tables_refuse_truncate():false:search_path=pg_catalog:spa_migrator;'
		'roles:protect_owner:27:O:roles_protect_owner():false:search_path=pg_catalog:spa_migrator;'
		'roles:rbac_revision_lock:30:O:rbac_revision_lock():false:search_path=pg_catalog:spa_migrator' THEN
		RAISE EXCEPTION 'roles / role_permissions: triggers are %', got;
	END IF;

	-- Fixtures: tenant B with a user and a role; tenant A with owner, manager, a custom role and a
	-- clone of it.
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'S105b B', 's-' || replace(b::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ub, b, 'B', 'b@spa.vn');
	INSERT INTO roles (id, tenant_id, name) VALUES (role_b, b, 'Lễ tân');
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'S105b A', 's-' || replace(a::text, '-', ''));
	INSERT INTO roles (id, tenant_id, name, system_key, is_system) VALUES
		(owner_a, a, 'Chủ sở hữu', 'owner', true), (manager_a, a, 'Quản lý', 'manager', true);
	INSERT INTO roles (id, tenant_id, name) VALUES (custom_a, a, 'Lễ tân');
	INSERT INTO roles (id, tenant_id, name, based_on_role_id) VALUES (clone_a, a, 'Lễ tân 2', custom_a);
	-- Initial owner grants are insertable, channel.connect included.
	INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES
		(a, owner_a, 'chat.view', 'all'), (a, owner_a, 'channel.connect', 'all');
	INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES
		(a, manager_a, 'chat.view', 'branch'), (a, custom_a, 'chat.view', 'assigned'),
		(a, clone_a, 'chat.view', 'assigned');
	SELECT count(*) INTO n FROM roles WHERE id = custom_a AND NOT is_system AND version = 1 AND system_key IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'roles: defaults differ'; END IF;

	-- 2 and 3. Every refused statement, with its expected SQLSTATE.
	cases := ARRAY[
		-- Constraints.
		'23514', format('INSERT INTO roles (id, tenant_id, name) VALUES (gen_random_uuid(), %L, '' '')', a),
		'23505', format('INSERT INTO roles (id, tenant_id, name) VALUES (gen_random_uuid(), %L, ''LỄ TÂN'')', a),
		'23514', format('INSERT INTO roles (id, tenant_id, name, system_key, is_system) VALUES (gen_random_uuid(), %L, ''X'', ''admin'', true)', a),
		'23514', format('INSERT INTO roles (id, tenant_id, name, system_key) VALUES (gen_random_uuid(), %L, ''X'', ''sale'')', a),
		'23514', format('INSERT INTO roles (id, tenant_id, name, is_system) VALUES (gen_random_uuid(), %L, ''X'', true)', a),
		'23505', format('INSERT INTO roles (id, tenant_id, name, system_key, is_system) VALUES (gen_random_uuid(), %L, ''Chủ 2'', ''owner'', true)', a),
		'23514', format('INSERT INTO roles (id, tenant_id, name, system_key, is_system, based_on_role_id) VALUES (gen_random_uuid(), %L, ''X'', ''sale'', true, %L)', a, custom_a),
		'23514', format('UPDATE roles SET version = 0 WHERE id = %L', custom_a),
		'23514', format('UPDATE role_permissions SET scope = ''tenant'' WHERE role_id = %L', custom_a),
		'23514', format('INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES (%L, %L, ''Chat.View'', ''all'')', a, custom_a),
		'23514', format('INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES (%L, %L, ''chat.*'', ''all'')', a, custom_a),
		-- Tenant-leading FKs: B's user and role do not exist under (tenant_id = A, ...).
		'23503', format('INSERT INTO roles (id, tenant_id, name, created_by) VALUES (gen_random_uuid(), %L, ''X'', %L)', a, ub),
		'23503', format('INSERT INTO roles (id, tenant_id, name, based_on_role_id) VALUES (gen_random_uuid(), %L, ''X'', %L)', a, role_b),
		'23503', format('INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES (%L, %L, ''chat.view'', ''all'')', a, role_b),
		-- The owner role: no update (also a no-op one), no delete.
		'42501', format('UPDATE roles SET name = ''Boss'' WHERE id = %L', owner_a),
		'42501', format('UPDATE roles SET name = name WHERE id = %L', owner_a),
		'42501', format('UPDATE roles SET version = version + 1 WHERE id = %L', owner_a),
		'42501', format('DELETE FROM roles WHERE id = %L', owner_a),
		-- No promotion into owner, no demotion of a system role, no custom role turned system.
		'42501', format('UPDATE roles SET system_key = ''owner'', is_system = true WHERE id = %L', custom_a),
		'42501', format('UPDATE roles SET system_key = NULL, is_system = false WHERE id = %L', manager_a),
		'42501', format('UPDATE roles SET system_key = ''sale'' WHERE id = %L', manager_a),
		-- Owner grants: no update (also a no-op one), no delete, no move out; no move in.
		'42501', format('UPDATE role_permissions SET scope = ''branch'' WHERE role_id = %L AND permission_key = ''chat.view''', owner_a),
		'42501', format('UPDATE role_permissions SET scope = scope WHERE role_id = %L', owner_a),
		'42501', format('DELETE FROM role_permissions WHERE role_id = %L AND permission_key = ''chat.view''', owner_a),
		'42501', format('DELETE FROM role_permissions WHERE role_id = %L AND permission_key = ''channel.connect''', owner_a),
		'42501', format('UPDATE role_permissions SET role_id = %L WHERE role_id = %L AND permission_key = ''chat.view''', custom_a, owner_a),
		'42501', format('UPDATE role_permissions SET role_id = %L, permission_key = ''chat.send'' WHERE role_id = %L', owner_a, custom_a),
		-- channel.connect on any role but owner and manager: INSERT, UPDATE of the key, or a move with the key.
		'42501', format('INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES (%L, %L, ''channel.connect'', ''own'')', a, custom_a),
		'42501', format('INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES (%L, gen_random_uuid(), ''channel.connect'', ''all'')', a),
		'42501', format('UPDATE role_permissions SET permission_key = ''channel.connect'' WHERE role_id = %L', custom_a),
		-- TRUNCATE skips row triggers: a statement trigger refuses it, for the owner too.
		'42501', 'TRUNCATE roles CASCADE',
		'42501', 'TRUNCATE role_permissions'];
	FOR i IN 1 .. array_length(cases, 1) BY 2 LOOP
		expected := cases[i];
		stmt := cases[i + 1];
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM expected THEN
			RAISE EXCEPTION 'roles-permissions: [%] expected %, got %', stmt, expected, coalesce(state, 'success');
		END IF;
	END LOOP;
	SELECT string_agg(permission_key || '=' || scope, ',' ORDER BY permission_key) INTO got
	  FROM role_permissions WHERE role_id = owner_a;
	IF got IS DISTINCT FROM 'channel.connect=all,chat.view=all' THEN RAISE EXCEPTION 'owner grants changed: %', got; END IF;
	SELECT name || '/' || version INTO got FROM roles WHERE id = owner_a;
	IF got IS DISTINCT FROM 'Chủ sở hữu/1' THEN RAISE EXCEPTION 'owner role changed: %', got; END IF;
	-- Allowed: renaming / versioning a non-owner role, changing a non-owner grant's scope, more owner
	-- grants in the transaction that created the owner role; same names and system keys in B.
	UPDATE roles SET name = 'Quản lý cơ sở', version = version + 1 WHERE id = manager_a;
	UPDATE role_permissions SET scope = 'branch' WHERE role_id = custom_a;
	INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES (a, owner_a, 'chat.send', 'all');
	-- The manager system role may hold channel.connect (migration 0093, ADR 0003 M9).
	INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES (a, manager_a, 'channel.connect', 'branch');
	SELECT count(*) INTO n FROM role_permissions WHERE role_id = manager_a AND permission_key = 'channel.connect' AND scope = 'branch';
	IF n <> 1 THEN RAISE EXCEPTION 'roles: the manager channel.connect grant was not stored'; END IF;
	-- B's owner role is inserted inside a subtransaction (its own xid): grants added afterwards at
	-- the top level are refused, as from a later transaction.
	PERFORM set_config('app.tenant_id', b::text, true);
	BEGIN
		INSERT INTO roles (id, tenant_id, name, system_key, is_system) VALUES (gen_random_uuid(), b, 'Chủ sở hữu', 'owner', true);
	EXCEPTION WHEN OTHERS THEN RAISE;
	END;
	state := NULL;
	BEGIN
		INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
			SELECT b, id, 'chat.view', 'all' FROM roles WHERE system_key = 'owner';
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '42501' THEN
		RAISE EXCEPTION 'owner grant outside the creating transaction expected 42501, got %', coalesce(state, 'success');
	END IF;
	PERFORM set_config('app.tenant_id', a::text, true);

	-- 4. Deleting a custom role: its grants go (CASCADE), its clone stays with no source.
	DELETE FROM roles WHERE id = custom_a;
	SELECT count(*) INTO n FROM role_permissions WHERE role_id = custom_a;
	IF n <> 0 THEN RAISE EXCEPTION 'roles: grants of a deleted role remain'; END IF;
	SELECT count(*) INTO n FROM roles WHERE id = clone_a AND based_on_role_id IS NULL AND tenant_id = a;
	IF n <> 1 THEN RAISE EXCEPTION 'roles: the clone source was not cleared'; END IF;
	SELECT count(*) INTO n FROM role_permissions WHERE role_id = clone_a;
	IF n <> 1 THEN RAISE EXCEPTION 'roles: the clone lost its grants'; END IF;
	PERFORM set_config('app.tenant_id', '', true);

	RAISE NOTICE 'roles-permissions: FORCE RLS + tenant policy, keys and FK actions, exact ACL, invoker triggers; constraints, tenant-leading FKs; owner role and grants immutable, no promotion, channel.connect on owner and manager only, owner grants only with the owner role, TRUNCATE refused; cascade and clone source cleared';
END
$suite$;

ROLLBACK;
