-- S1-08c owner-side suite (migration 0021; docs/plan/erd.md §4, permissions.md §4.4; CLAUDE.md
-- invariants 1-3), run as spa_migrator in the Compose migrate service, in one transaction that is
-- always rolled back (ROLLBACK at the end, or psql stopping on the first failure). Tenant rows only
-- under their own app.tenant_id (FORCE RLS applies to the owner too). spa_app's view, rollback of a
-- whole transaction and concurrent changes: test/db/migration.test.ts ("rbac_revisions").
--   1. Catalog: ENABLE + FORCE RLS and exactly the tenant policy; keys, CHECK and the tenant FK;
--      exact table and column ACL (spa_app only); revision_forward and no_truncate on the table;
--      the deferred bump constraint triggers on roles, role_permissions, user_branch_roles, users
--      (status), branches (rows, status); every function plain SECURITY INVOKER with a fixed search_path, owned by
--      spa_migrator.
--   2. No row before a tenant's first change (revision 0 for readers); then exactly one increment
--      per changed row for every permission-affecting change, cascades included, and none for a
--      change that cannot affect permissions (a branch rename, a login stamp).
--   3. A failed statement (savepoint) takes its increment with it.
--   4. Tenants are separate: B's changes leave A's revision alone and A cannot see B's row.
--   5. The revision only goes up (23514); TRUNCATE is refused (42501); no context is an error.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;
-- The bump triggers are deferred (they run at COMMIT); this suite rolls back, so it runs them per
-- statement. Deferral itself is asserted by the catalog check and by migration.test.ts.
SET CONSTRAINTS rbac_revision, rbac_revision_status, rbac_revision_rows IMMEDIATE;

DO $suite$
DECLARE
	tbl regclass := 'public.rbac_revisions'::regclass;
	a uuid := gen_random_uuid();
	b uuid := gen_random_uuid();
	ua uuid := gen_random_uuid();
	br1 uuid := gen_random_uuid();
	br2 uuid := gen_random_uuid();
	role_a uuid := gen_random_uuid();
	asg uuid := gen_random_uuid();
	got text;
	n bigint;
	expected bigint := 0;
	state text;
	role text;
	priv text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'rbac-revision suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	SELECT count(*) INTO n FROM pg_class
	 WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner) = 'spa_migrator';
	IF n <> 1 THEN RAISE EXCEPTION 'rbac_revisions: owner spa_migrator with ENABLE + FORCE RLS missing'; END IF;
	SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
	                  polroles::regrole[]::text || ':' ||
	                  pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
	  INTO got FROM pg_policy WHERE polrelid = tbl;
	IF got IS DISTINCT FROM 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
		RAISE EXCEPTION 'rbac_revisions: policies are %', got;
	END IF;
	SELECT string_agg(e, ',' ORDER BY e) INTO got
	  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
	               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_class c, aclexplode(c.relacl) a
	         WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
	IF got IS DISTINCT FROM 'spa_app:SELECT' THEN RAISE EXCEPTION 'rbac_revisions: table ACL is %', got; END IF;
	SELECT string_agg(e, ',' ORDER BY e) INTO got
	  FROM (SELECT col.attname || ':' || pg_get_userbyid(a.grantee) || ':' || a.privilege_type
	               || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_attribute col, aclexplode(col.attacl) a WHERE col.attrelid = tbl) AS acl;
	IF got IS DISTINCT FROM 'revision:spa_app:UPDATE,tenant_id:spa_app:INSERT,updated_at:spa_app:UPDATE' THEN
		RAISE EXCEPTION 'rbac_revisions: column ACL is %', got;
	END IF;
	FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_relay'] LOOP
		FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
			IF has_table_privilege(role, tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
					AND has_any_column_privilege(role, tbl, priv)) THEN
				RAISE EXCEPTION 'rbac_revisions: % has %', role, priv;
			END IF;
		END LOOP;
	END LOOP;
	SELECT string_agg(conname || ' ' || pg_get_constraintdef(oid), ';' ORDER BY conname) INTO got
	  FROM pg_constraint WHERE conrelid = tbl;
	IF got IS DISTINCT FROM
		'rbac_revisions_pkey PRIMARY KEY (tenant_id);'
		'rbac_revisions_revision_positive CHECK ((revision > 0));'
		'rbac_revisions_tenant_fk FOREIGN KEY (tenant_id, tenant_id) REFERENCES tenants(tenant_id, id)' THEN
		RAISE EXCEPTION 'rbac_revisions: constraints are %', got;
	END IF;
	SELECT string_agg(pg_get_triggerdef(t.oid) || ' | ' || p.prosecdef::text || ':' ||
	                  coalesce(array_to_string(p.proconfig, ','), '') || ':' || pg_get_userbyid(p.proowner)
	                  || ':' || t.tgenabled::text, ';' ORDER BY t.tgrelid::regclass::text, t.tgname)
	  INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
	 WHERE NOT t.tgisinternal AND (t.tgrelid = tbl OR p.proname = 'rbac_revision_bump');
	IF got IS DISTINCT FROM
		'CREATE CONSTRAINT TRIGGER rbac_revision_rows AFTER INSERT OR DELETE ON public.branches DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE CONSTRAINT TRIGGER rbac_revision_status AFTER UPDATE OF status ON public.branches DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.status IS DISTINCT FROM new.status)) EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.rbac_revisions FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER revision_forward BEFORE UPDATE OF revision ON public.rbac_revisions FOR EACH ROW EXECUTE FUNCTION rbac_revisions_forward() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE CONSTRAINT TRIGGER rbac_revision AFTER INSERT OR DELETE OR UPDATE ON public.role_permissions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE CONSTRAINT TRIGGER rbac_revision AFTER INSERT OR DELETE OR UPDATE ON public.roles DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE CONSTRAINT TRIGGER rbac_revision AFTER INSERT OR DELETE OR UPDATE ON public.user_branch_roles DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE CONSTRAINT TRIGGER rbac_revision_status AFTER UPDATE OF status ON public.users DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.status IS DISTINCT FROM new.status)) EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O' THEN
		RAISE EXCEPTION 'rbac_revisions: triggers are %', got;
	END IF;

	-- 2. Fixtures: tenants A and B; no revision row before a change.
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'S108c B', 's-' || replace(b::text, '-', ''));
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'S108c A', 's-' || replace(a::text, '-', ''));
	SELECT count(*) INTO n FROM rbac_revisions;
	IF n <> 0 THEN RAISE EXCEPTION 'rbac_revisions: a new tenant has % rows, expected none', n; END IF;

	-- Each step: the statement, then the expected increments (0: none).
	INSERT INTO branches (id, tenant_id, name) VALUES (br1, a, 'A1');
	expected := expected + 1;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'branch insert: revision %, expected %', n, expected; END IF;
	UPDATE branches SET name = 'A1 mới' WHERE id = br1; -- a rename: no change
	UPDATE branches SET status = 'archived', archived_at = now() WHERE id = br1;
	UPDATE branches SET status = 'active', archived_at = NULL WHERE id = br1;
	UPDATE branches SET status = 'active' WHERE id = br1; -- same status: no change
	expected := expected + 2;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'branch status: revision %, expected %', n, expected; END IF;
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ua, a, 'Lan', 'lan@spa.vn'); -- no change
	UPDATE users SET status = 'active' WHERE id = ua;
	UPDATE users SET last_login_at = now() WHERE id = ua; -- a login stamp: no change
	expected := expected + 1;
	INSERT INTO roles (id, tenant_id, name) VALUES (role_a, a, 'Lễ tân');
	INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES
		(a, role_a, 'chat.view', 'branch'), (a, role_a, 'chat.send', 'assigned');
	UPDATE role_permissions SET scope = 'all' WHERE role_id = role_a AND permission_key = 'chat.view';
	expected := expected + 4;
	INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (asg, a, ua, br1, role_a);
	UPDATE user_branch_roles SET updated_at = now() WHERE id = asg;
	DELETE FROM user_branch_roles WHERE id = asg;
	expected := expected + 3;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'users / roles / assignments: revision %, expected %', n, expected; END IF;
	-- Deleting the role cascades to its two grants: three rows, three increments.
	DELETE FROM roles WHERE id = role_a;
	INSERT INTO branches (id, tenant_id, name) VALUES (br2, a, 'A2');
	DELETE FROM branches WHERE id = br2;
	expected := expected + 5;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'cascade / branch delete: revision %, expected %', n, expected; END IF;

	-- 3. A failed statement takes its increment with it.
	BEGIN
		INSERT INTO roles (id, tenant_id, name) VALUES (gen_random_uuid(), a, 'Tạm');
		RAISE EXCEPTION 'rolled back' USING ERRCODE = 'P0001';
	EXCEPTION WHEN raise_exception THEN NULL;
	END;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'savepoint rollback: revision %, expected %', n, expected; END IF;

	-- 4. Tenants are separate.
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO branches (id, tenant_id, name) VALUES (gen_random_uuid(), b, 'B1');
	SELECT count(*) INTO n FROM rbac_revisions;
	IF n <> 1 THEN RAISE EXCEPTION 'rbac_revisions: tenant B sees % rows', n; END IF;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = b;
	IF n IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'tenant B: revision %, expected 1', n; END IF;
	PERFORM set_config('app.tenant_id', a::text, true);
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'tenant A after B: revision %, expected %', n, expected; END IF;
	SELECT count(*) INTO n FROM rbac_revisions WHERE tenant_id = b;
	IF n <> 0 THEN RAISE EXCEPTION 'rbac_revisions: tenant A sees B''s row'; END IF;

	-- 5. Forward only, no TRUNCATE, no context.
	FOREACH got IN ARRAY ARRAY['revision - 1', 'revision'] LOOP
		state := NULL;
		BEGIN
			EXECUTE format('UPDATE rbac_revisions SET revision = %s WHERE tenant_id = $1', got) USING a;
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '23514' THEN
			RAISE EXCEPTION 'rbac_revisions: SET revision = % expected 23514, got %', got, coalesce(state, 'success');
		END IF;
	END LOOP;
	state := NULL;
	BEGIN
		TRUNCATE rbac_revisions;
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '42501' THEN
		RAISE EXCEPTION 'rbac_revisions: TRUNCATE expected 42501, got %', coalesce(state, 'success');
	END IF;
	PERFORM set_config('app.tenant_id', '', true);
	state := NULL;
	BEGIN
		PERFORM 1 FROM rbac_revisions;
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '22P02' THEN
		RAISE EXCEPTION 'rbac_revisions: no tenant context expected 22P02, got %', coalesce(state, 'success');
	END IF;

	RAISE NOTICE 'rbac-revision: FORCE RLS + tenant policy, tenant FK, exact ACL, invoker triggers; no row before the first change; one increment per permission-affecting row (branches insert/delete/status, users status, roles, role_permissions incl. cascade, user_branch_roles), none for renames or login stamps; savepoint rollback; tenants separate; forward only; TRUNCATE refused; no context is an error';
END
$suite$;

ROLLBACK;
