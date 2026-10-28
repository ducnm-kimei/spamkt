-- S1-08c owner-side suite (migration 0021; docs/plan/erd.md §4, permissions.md §4.4; CLAUDE.md
-- invariants 1-3), run as spa_migrator in the Compose migrate service, in one transaction that is
-- always rolled back (ROLLBACK at the end, or psql stopping on the first failure). Source rows
-- only under their own app.tenant_id (FORCE RLS applies to the owner too); rbac_revisions likewise
-- (only the tenant policy, no cross-tenant read even for the owner). spa_app's view, a whole-transaction
-- rollback and concurrency: test/db/migration.test.ts; concurrent last-owner removals:
-- test/isolation/user-branch-roles.test.ts.
--   1. Catalog: ENABLE + FORCE RLS; exactly the tenant policy (no cross-tenant policy);
--      keys, CHECK, tenant FK; table ACL spa_app SELECT only, no column grant; the guards
--      (keep_rows, no_truncate, revision_forward); the ten statement-level bump triggers with
--      transition tables, none on roles; the bump SECURITY DEFINER owned by spa_migrator with a
--      fixed search_path, EXECUTE for nobody else, locking tenants in tenant_id order (ORDER BY).
--   2. No row before a tenant's first change; then exactly one increment per changing statement
--      (however many rows) for grants, assignments, user status and branch insert / status /
--      delete; none for a role insert, rename or version bump, a branch rename, a login stamp, an
--      updated_at-only update. A role delete cascading to its grants counts once.
--   3. A failed statement (savepoint) takes its increment with it.
--   4. One transaction touching two tenants (per-tenant set_config, as a data migration does)
--      bumps each exactly once and leaves the caller's app.tenant_id as it was; one statement
--      over two tenants (only a role bypassing RLS on the source table can issue it: here the
--      owner with FORCE lifted on branches inside this rolled-back transaction) bumps each tenant
--      once, under the tenant policy, and restores the caller's value: a tenant, or '' when the
--      caller had none.
--   5. The escape hatch of 0015 / 0016 (DISABLE TRIGGER, DML, ENABLE TRIGGER) still works.
--   6. Forward only (23514); DELETE and TRUNCATE refused for the owner (42501); without a tenant
--      context the owner's read and write of rbac_revisions fail (22P02), never return rows.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;
-- 0016's deferred last-owner check (not 0021) would leave pending events before the escape hatch
-- of section 5; the hatch migrations run it IMMEDIATE (or disable it) the same way.
SET CONSTRAINTS last_owner IMMEDIATE;

DO $suite$
DECLARE
	tbl regclass := 'public.rbac_revisions'::regclass;
	a uuid := gen_random_uuid();
	b uuid := gen_random_uuid();
	ua uuid := gen_random_uuid();
	ub uuid := gen_random_uuid();
	br1 uuid := gen_random_uuid();
	br2 uuid := gen_random_uuid();
	br_b uuid := gen_random_uuid();
	role_a uuid := gen_random_uuid();
	owner_a uuid := gen_random_uuid();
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
	                  coalesce(pg_get_expr(polqual, polrelid), '-') || ':' ||
	                  coalesce(pg_get_expr(polwithcheck, polrelid), '-'), ';' ORDER BY polname)
	  INTO got FROM pg_policy WHERE polrelid = tbl;
	IF got IS DISTINCT FROM
		'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
		RAISE EXCEPTION 'rbac_revisions: policies are %', got;
	END IF;
	SELECT string_agg(e, ',' ORDER BY e) INTO got
	  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
	               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_class c, aclexplode(c.relacl) a
	         WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
	IF got IS DISTINCT FROM 'spa_app:SELECT' THEN RAISE EXCEPTION 'rbac_revisions: table ACL is %', got; END IF;
	SELECT count(*) INTO n FROM pg_attribute WHERE attrelid = tbl AND attacl IS NOT NULL;
	IF n <> 0 THEN RAISE EXCEPTION 'rbac_revisions: % column grants', n; END IF;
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
		'CREATE TRIGGER rbac_revision_delete AFTER DELETE ON public.branches REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | true:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_insert AFTER INSERT ON public.branches REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | true:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_update AFTER UPDATE ON public.branches REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | true:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER keep_rows BEFORE DELETE ON public.rbac_revisions FOR EACH ROW EXECUTE FUNCTION rbac_revisions_keep() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.rbac_revisions FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER revision_forward BEFORE UPDATE OF revision ON public.rbac_revisions FOR EACH ROW EXECUTE FUNCTION rbac_revisions_forward() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_delete AFTER DELETE ON public.role_permissions REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | true:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_insert AFTER INSERT ON public.role_permissions REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | true:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_update AFTER UPDATE ON public.role_permissions REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | true:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_delete AFTER DELETE ON public.user_branch_roles REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | true:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_insert AFTER INSERT ON public.user_branch_roles REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | true:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_update AFTER UPDATE ON public.user_branch_roles REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | true:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_update AFTER UPDATE ON public.users REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | true:search_path=pg_catalog:spa_migrator:O' THEN
		RAISE EXCEPTION 'rbac_revisions: triggers are %', got;
	END IF;
	IF has_function_privilege('spa_app', 'public.rbac_revision_bump()', 'EXECUTE')
			OR has_function_privilege('spa_platform', 'public.rbac_revision_bump()', 'EXECUTE')
			OR has_function_privilege('spa_relay', 'public.rbac_revision_bump()', 'EXECUTE') THEN
		RAISE EXCEPTION 'rbac_revision_bump: EXECUTE granted to a runtime role';
	END IF;
	IF pg_get_functiondef('public.rbac_revision_bump()'::regprocedure) !~ 'unnest\(tids\) AS t ORDER BY t LOOP' THEN
		RAISE EXCEPTION 'rbac_revision_bump: tenants are not bumped in tenant_id order';
	END IF;

	-- 2. Fixtures: tenants A and B; no revision row before a change.
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'S108c B', 's-' || replace(b::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ub, b, 'B', 'b@spa.vn');
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'S108c A', 's-' || replace(a::text, '-', ''));
	SELECT count(*) INTO n FROM rbac_revisions WHERE tenant_id IN (a, b);
	IF n <> 0 THEN RAISE EXCEPTION 'rbac_revisions: new tenants have % rows, expected none', n; END IF;

	-- Branches: a 2-row insert counts once; rename / same status nothing; archive, un-archive.
	INSERT INTO branches (id, tenant_id, name) VALUES (br1, a, 'A1'), (br2, a, 'A2');
	UPDATE branches SET name = name || ' mới' WHERE tenant_id = a;
	UPDATE branches SET status = 'active' WHERE id = br1;
	UPDATE branches SET status = 'archived', archived_at = now() WHERE id = br1;
	UPDATE branches SET status = 'active', archived_at = NULL WHERE id = br1;
	expected := expected + 3;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'branches: revision %, expected %', n, expected; END IF;
	-- Users: insert and login stamp nothing; status change once.
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ua, a, 'Lan', 'lan@spa.vn');
	UPDATE users SET last_login_at = now() WHERE id = ua;
	UPDATE users SET status = 'active' WHERE id = ua;
	expected := expected + 1;
	-- Roles: insert, rename, version bump nothing; grants: 2-row insert once, scope change once,
	-- updated_at-only nothing.
	INSERT INTO roles (id, tenant_id, name) VALUES (role_a, a, 'Lễ tân');
	UPDATE roles SET name = 'Lễ tân 2', version = version + 1 WHERE id = role_a;
	INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES
		(a, role_a, 'chat.view', 'branch'), (a, role_a, 'chat.send', 'assigned');
	UPDATE role_permissions SET scope = 'all' WHERE role_id = role_a AND permission_key = 'chat.view';
	UPDATE role_permissions SET updated_at = now() WHERE role_id = role_a;
	expected := expected + 2;
	-- Assignments: insert once, updated_at-only nothing, role change once, delete once.
	INSERT INTO roles (id, tenant_id, name, system_key, is_system) VALUES (owner_a, a, 'Chủ sở hữu', 'owner', true);
	INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (asg, a, ua, br1, role_a);
	UPDATE user_branch_roles SET updated_at = now() WHERE id = asg;
	expected := expected + 1;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'users / roles / grants / assignments: revision %, expected %', n, expected; END IF;
	DELETE FROM user_branch_roles WHERE id = asg;
	-- A role delete cascades to both grants: one cascaded statement, one increment.
	DELETE FROM roles WHERE id = role_a;
	DELETE FROM branches WHERE id = br2;
	expected := expected + 3;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'deletes: revision %, expected %', n, expected; END IF;

	-- 3. A failed statement takes its increment with it.
	BEGIN
		INSERT INTO branches (id, tenant_id, name) VALUES (gen_random_uuid(), a, 'Tạm');
		RAISE EXCEPTION 'rolled back' USING ERRCODE = 'P0001';
	EXCEPTION WHEN raise_exception THEN NULL;
	END;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'savepoint rollback: revision %, expected %', n, expected; END IF;

	-- 4. One transaction, two tenants (per-tenant context, as a data migration): once each.
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO branches (id, tenant_id, name) VALUES (br_b, b, 'B1');
	IF current_setting('app.tenant_id') IS DISTINCT FROM b::text THEN
		RAISE EXCEPTION 'bump changed the caller''s app.tenant_id to %', current_setting('app.tenant_id');
	END IF;
	UPDATE users SET status = 'active' WHERE id = ub;
	SELECT revision INTO n FROM rbac_revisions; -- tenant B's row only (tenant policy)
	IF n IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'two tenants in one transaction: B at %, expected 2', n; END IF;
	PERFORM set_config('app.tenant_id', a::text, true);
	UPDATE branches SET status = 'archived', archived_at = now() WHERE id = br1;
	expected := expected + 1;
	SELECT string_agg(r.tenant_id::text || '=' || r.revision, ',') INTO got FROM rbac_revisions AS r;
	IF got IS DISTINCT FROM a::text || '=' || expected THEN
		RAISE EXCEPTION 'two tenants in one transaction: tenant A context sees %', got;
	END IF;

	-- One statement over both tenants: un-archive br1 (A), archive br_b (B). Only a role that
	-- bypasses RLS on branches can issue it; the owner does once FORCE is lifted (rolled back).
	-- First with no caller context (restored as ''), then with tenant A's (restored as A).
	ALTER TABLE branches NO FORCE ROW LEVEL SECURITY;
	PERFORM set_config('app.tenant_id', '', true);
	UPDATE branches
	   SET status = CASE WHEN id = br1 THEN 'active' ELSE 'archived' END,
	       archived_at = CASE WHEN id = br1 THEN NULL ELSE now() END
	 WHERE id IN (br1, br_b);
	IF current_setting('app.tenant_id') IS DISTINCT FROM '' THEN
		RAISE EXCEPTION 'multi-tenant bump: caller without context got %', current_setting('app.tenant_id');
	END IF;
	PERFORM set_config('app.tenant_id', a::text, true);
	UPDATE branches
	   SET status = CASE WHEN id = br1 THEN 'archived' ELSE 'active' END,
	       archived_at = CASE WHEN id = br1 THEN now() ELSE NULL END
	 WHERE id IN (br1, br_b);
	IF current_setting('app.tenant_id') IS DISTINCT FROM a::text THEN
		RAISE EXCEPTION 'multi-tenant bump: caller A got %', current_setting('app.tenant_id');
	END IF;
	ALTER TABLE branches FORCE ROW LEVEL SECURITY;
	expected := expected + 2;
	SELECT revision INTO n FROM rbac_revisions;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'multi-tenant statement: A at %, expected %', n, expected; END IF;
	PERFORM set_config('app.tenant_id', b::text, true);
	SELECT revision INTO n FROM rbac_revisions;
	IF n IS DISTINCT FROM 4 THEN RAISE EXCEPTION 'multi-tenant statement: B at %, expected 4', n; END IF;
	PERFORM set_config('app.tenant_id', a::text, true);

	-- 5. Escape hatch: DISABLE TRIGGER, DML, ENABLE TRIGGER (no pending event, no 55006).
	ALTER TABLE user_branch_roles DISABLE TRIGGER owner_chain_wide;
	ALTER TABLE user_branch_roles DISABLE TRIGGER last_owner;
	INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (asg, a, ua, br1, owner_a);
	DELETE FROM user_branch_roles WHERE id = asg;
	ALTER TABLE user_branch_roles ENABLE TRIGGER owner_chain_wide;
	ALTER TABLE user_branch_roles ENABLE TRIGGER last_owner;
	expected := expected + 2;
	SELECT revision INTO n FROM rbac_revisions WHERE tenant_id = a;
	IF n IS DISTINCT FROM expected THEN RAISE EXCEPTION 'escape hatch: revision %, expected %', n, expected; END IF;

	-- 6. Forward only; DELETE and TRUNCATE refused for the owner too.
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
	FOREACH got IN ARRAY ARRAY['DELETE FROM rbac_revisions WHERE tenant_id = $1', 'TRUNCATE rbac_revisions'] LOOP
		state := NULL;
		BEGIN
			EXECUTE got USING a;
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '42501' THEN
			RAISE EXCEPTION 'rbac_revisions: % expected 42501, got %', got, coalesce(state, 'success');
		END IF;
	END LOOP;
	-- No tenant context: the owner's read and write fail (no cross-tenant policy), never empty.
	PERFORM set_config('app.tenant_id', '', true);
	FOREACH got IN ARRAY ARRAY[
		'SELECT count(*) FROM rbac_revisions',
		'SELECT count(*) FROM rbac_revisions WHERE tenant_id = $1',
		'UPDATE rbac_revisions SET revision = revision + 1 WHERE tenant_id = $1',
		'INSERT INTO rbac_revisions (tenant_id) VALUES (gen_random_uuid())'] LOOP
		state := NULL;
		BEGIN
			EXECUTE got USING a;
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '22P02' THEN
			RAISE EXCEPTION 'rbac_revisions without context: % expected 22P02, got %', got, coalesce(state, 'success');
		END IF;
	END LOOP;

	RAISE NOTICE 'rbac-revision: FORCE RLS + tenant policy only, tenant FK, spa_app SELECT only, definer statement-level bump on grants / assignments / user status / branches (none on roles), tenant_id order; no row before the first change; one increment per changing statement, none for renames, version bumps, login stamps or updated_at; cascade once; savepoint rollback; two tenants in one transaction and in one statement, caller context restored; escape hatch; forward only; DELETE and TRUNCATE refused; no context fails';
END
$suite$;

ROLLBACK;
