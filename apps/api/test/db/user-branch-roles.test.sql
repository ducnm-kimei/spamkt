-- S1-05c owner-side suite (migration 0016; docs/plan/erd.md §2 and §4; CLAUDE.md invariants 1-3),
-- run as spa_migrator in the Compose migrate service, in one transaction that is always rolled back
-- (ROLLBACK at the end, or psql stopping on the first failure). Tenant rows only under their own
-- app.tenant_id (FORCE RLS applies to the owner too). The trigger holds for the table owner as well;
-- spa_app's view is in test/isolation/user-branch-roles.test.ts.
--   1. Catalog: ENABLE + FORCE RLS and exactly the tenant policy; keys (UNIQUE NULLS NOT DISTINCT)
--      and tenant-leading FKs without cascade, one index per FK; exact table and column ACL
--      (spa_app only); the three triggers (owner_chain_wide on role_id / branch_id, the deferred
--      last_owner constraint trigger, no_truncate), plain SECURITY INVOKER with a fixed
--      search_path, owned by spa_migrator.
--   2. One role per user per branch and one chain-wide role; distinct branches are fine.
--   3. Owner: chain-wide accepted; with a branch refused on INSERT and on UPDATE (moving an
--      assignment onto owner, or a chain-wide owner row onto a branch).
--   4. FKs refuse another tenant's user, branch, role and creator; an assigned role and an assigned
--      branch cannot be deleted; TRUNCATE is refused.
--   5. Last owner (LAST_OWNER, 42501): removing or re-roling the only chain-wide owner assignment
--      fails; with two owners one may go; a hand-over (remove first, add later) passes at COMMIT
--      thanks to the deferred check. last_owner runs IMMEDIATE in sections 2-5 so each statement
--      is checked on its own; concurrent removals: test/isolation/user-branch-roles.test.ts.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;
SET CONSTRAINTS last_owner IMMEDIATE;

DO $suite$
DECLARE
	tbl regclass := 'public.user_branch_roles'::regclass;
	a uuid := gen_random_uuid();
	b uuid := gen_random_uuid();
	ua uuid := gen_random_uuid();
	ua2 uuid := gen_random_uuid();
	ub uuid := gen_random_uuid();
	br1 uuid := gen_random_uuid();
	br2 uuid := gen_random_uuid();
	br_b uuid := gen_random_uuid();
	owner_a uuid := gen_random_uuid();
	sale_a uuid := gen_random_uuid();
	tech_a uuid := gen_random_uuid();
	ua3 uuid := gen_random_uuid();
	second_owner uuid := gen_random_uuid();
	role_b uuid := gen_random_uuid();
	chain_owner uuid := gen_random_uuid();
	at_br1 uuid := gen_random_uuid();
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
		RAISE EXCEPTION 'user-branch-roles suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	SELECT count(*) INTO n FROM pg_class
	 WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner) = 'spa_migrator';
	IF n <> 1 THEN RAISE EXCEPTION 'user_branch_roles: owner spa_migrator with ENABLE + FORCE RLS missing'; END IF;
	SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
	                  polroles::regrole[]::text || ':' ||
	                  pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
	  INTO got FROM pg_policy WHERE polrelid = tbl;
	IF got IS DISTINCT FROM 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
		RAISE EXCEPTION 'user_branch_roles: policies are %', got;
	END IF;
	SELECT string_agg(e, ',' ORDER BY e) INTO got
	  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
	               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_class c, aclexplode(c.relacl) a
	         WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
	IF got IS DISTINCT FROM 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT' THEN
		RAISE EXCEPTION 'user_branch_roles: table ACL is %', got;
	END IF;
	SELECT string_agg(e, ',' ORDER BY e) INTO got
	  FROM (SELECT col.attname || ':' || pg_get_userbyid(a.grantee) || ':' || a.privilege_type
	               || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_attribute col, aclexplode(col.attacl) a WHERE col.attrelid = tbl) AS acl;
	IF got IS DISTINCT FROM 'role_id:spa_app:UPDATE,updated_at:spa_app:UPDATE' THEN
		RAISE EXCEPTION 'user_branch_roles: column ACL is %', got;
	END IF;
	FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_relay'] LOOP
		FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
			IF has_table_privilege(role, tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
					AND has_any_column_privilege(role, tbl, priv)) THEN
				RAISE EXCEPTION 'user_branch_roles: % has %', role, priv;
			END IF;
		END LOOP;
	END LOOP;
	SELECT string_agg(conname || ' ' || pg_get_constraintdef(oid), ';' ORDER BY conname) INTO got
	  FROM pg_constraint WHERE conrelid = tbl AND contype IN ('f', 'p', 'u');
	IF got IS DISTINCT FROM
		'user_branch_roles_branch_fk FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id);'
		'user_branch_roles_created_by_fk FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id);'
		'user_branch_roles_pkey PRIMARY KEY (id);'
		'user_branch_roles_role_fk FOREIGN KEY (tenant_id, role_id) REFERENCES roles(tenant_id, id);'
		'user_branch_roles_tenant_id_id_key UNIQUE (tenant_id, id);'
		'user_branch_roles_user_branch_key UNIQUE NULLS NOT DISTINCT (tenant_id, user_id, branch_id);'
		'user_branch_roles_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)' THEN
		RAISE EXCEPTION 'user_branch_roles: keys are %', got;
	END IF;
	SELECT string_agg(pg_get_indexdef(indexrelid), ';' ORDER BY indexrelid::regclass::text) INTO got
	  FROM pg_index WHERE indrelid = tbl AND NOT indisunique;
	IF got IS DISTINCT FROM
		'CREATE INDEX user_branch_roles_branch_idx ON public.user_branch_roles USING btree (tenant_id, branch_id);'
		'CREATE INDEX user_branch_roles_created_by_idx ON public.user_branch_roles USING btree (tenant_id, created_by);'
		'CREATE INDEX user_branch_roles_role_idx ON public.user_branch_roles USING btree (tenant_id, role_id)' THEN
		RAISE EXCEPTION 'user_branch_roles: indexes are %', got;
	END IF;
	-- rbac_revision_* (0021, S1-08c; lock and truncate 0022, #244): the statement-level RBAC
	-- revision bump, lock order and TRUNCATE refusal, asserted in rbac-revision.test.sql.
	SELECT string_agg(pg_get_triggerdef(t.oid) || ' | ' || p.prosecdef::text || ':' ||
	                  coalesce(array_to_string(p.proconfig, ','), '') || ':' || pg_get_userbyid(p.proowner)
	                  || ':' || t.tgenabled::text, ';' ORDER BY t.tgname)
	  INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
	 WHERE t.tgrelid = tbl AND NOT t.tgisinternal;
	IF got IS DISTINCT FROM
		'CREATE CONSTRAINT TRIGGER last_owner AFTER DELETE OR UPDATE OF role_id, branch_id ON public.user_branch_roles DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION user_branch_roles_last_owner() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.user_branch_roles FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER owner_chain_wide BEFORE INSERT OR UPDATE OF role_id, branch_id ON public.user_branch_roles FOR EACH ROW EXECUTE FUNCTION user_branch_roles_owner_chain_wide() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_delete AFTER DELETE ON public.user_branch_roles REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_insert AFTER INSERT ON public.user_branch_roles REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_lock BEFORE INSERT OR DELETE OR UPDATE ON public.user_branch_roles FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_lock() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_truncate BEFORE TRUNCATE ON public.user_branch_roles FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_update AFTER UPDATE ON public.user_branch_roles REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O' THEN
		RAISE EXCEPTION 'user_branch_roles: triggers are %', got;
	END IF;

	-- Fixtures: tenant B with a user, a branch, a role; tenant A with two users, two branches, the
	-- owner role and a sale role.
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'S105c B', 's-' || replace(b::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ub, b, 'B', 'b@spa.vn');
	INSERT INTO branches (id, tenant_id, name) VALUES (br_b, b, 'B1');
	INSERT INTO roles (id, tenant_id, name) VALUES (role_b, b, 'Lễ tân');
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'S105c A', 's-' || replace(a::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email) VALUES
		(ua, a, 'Chủ', 'owner@spa.vn'), (ua2, a, 'Sale', 'sale@spa.vn'), (ua3, a, 'Chủ 2', 'owner2@spa.vn');
	INSERT INTO branches (id, tenant_id, name) VALUES (br1, a, 'A1'), (br2, a, 'A2');
	INSERT INTO roles (id, tenant_id, name, system_key, is_system) VALUES
		(owner_a, a, 'Chủ sở hữu', 'owner', true), (sale_a, a, 'Sale', 'sale', true),
		(tech_a, a, 'KTV', 'technician', true);

	-- 2 and 3. Accepted: owner chain-wide; sale at two branches; a chain-wide sale for another user.
	INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (chain_owner, a, ua, NULL, owner_a);
	INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id, created_by) VALUES
		(at_br1, a, ua2, br1, sale_a, ua), (gen_random_uuid(), a, ua2, br2, sale_a, ua),
		(gen_random_uuid(), a, ua2, NULL, sale_a, ua);
	SELECT count(*) INTO n FROM user_branch_roles;
	IF n <> 4 THEN RAISE EXCEPTION 'user_branch_roles: expected 4 assignments, got %', n; END IF;

	cases := ARRAY[
		-- One role per user per branch; one chain-wide role (NULLS NOT DISTINCT).
		'23505', format('INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (gen_random_uuid(), %L, %L, %L, %L)', a, ua2, br1, sale_a),
		'23505', format('INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (gen_random_uuid(), %L, %L, NULL, %L)', a, ua2, sale_a),
		'23505', format('INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (gen_random_uuid(), %L, %L, NULL, %L)', a, ua, sale_a),
		-- Owner with a branch: INSERT, an assignment moved onto owner, the chain-wide owner row moved to a branch.
		'42501', format('INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (gen_random_uuid(), %L, %L, %L, %L)', a, ua, br1, owner_a),
		'42501', format('UPDATE user_branch_roles SET role_id = %L WHERE id = %L', owner_a, at_br1),
		'42501', format('UPDATE user_branch_roles SET branch_id = %L WHERE id = %L', br2, chain_owner),
		-- Tenant-leading FKs: B's user, branch, role, creator do not exist under (tenant_id = A, ...).
		'23503', format('INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (gen_random_uuid(), %L, %L, NULL, %L)', a, ub, sale_a),
		'23503', format('INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (gen_random_uuid(), %L, %L, %L, %L)', a, ua, br_b, sale_a),
		'23503', format('INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (gen_random_uuid(), %L, %L, %L, %L)', a, ua, br1, role_b),
		'23503', format('INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id, created_by) VALUES (gen_random_uuid(), %L, %L, %L, %L, %L)', a, ua, br1, sale_a, ub),
		-- An assigned role or branch cannot be deleted (no cascade). sale_a is a system role but
		-- not owner, so its delete reaches the FK.
		'23503', format('DELETE FROM roles WHERE id = %L', sale_a),
		'23503', format('DELETE FROM branches WHERE id = %L', br1),
		'42501', 'TRUNCATE user_branch_roles',
		-- The only chain-wide owner assignment: no removal, no re-role (LAST_OWNER).
		'42501', format('DELETE FROM user_branch_roles WHERE id = %L', chain_owner),
		'42501', format('UPDATE user_branch_roles SET role_id = %L WHERE id = %L', sale_a, chain_owner)];
	FOR i IN 1 .. array_length(cases, 1) BY 2 LOOP
		expected := cases[i];
		stmt := cases[i + 1];
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM expected THEN
			RAISE EXCEPTION 'user-branch-roles: [%] expected %, got %', stmt, expected, coalesce(state, 'success');
		END IF;
	END LOOP;
	-- Allowed: changing a branch assignment's role to another non-owner role; owner rows unchanged.
	UPDATE user_branch_roles SET role_id = tech_a WHERE id = at_br1;
	SELECT count(*) INTO n FROM user_branch_roles WHERE id = at_br1 AND role_id = tech_a;
	IF n <> 1 THEN RAISE EXCEPTION 'user_branch_roles: the role change did not apply'; END IF;
	SELECT count(*) INTO n FROM user_branch_roles WHERE role_id = owner_a AND branch_id IS NULL AND user_id = ua;
	IF n <> 1 THEN RAISE EXCEPTION 'user_branch_roles: chain-wide owner assignment changed'; END IF;

	-- 5. With a second owner, one owner assignment may go; then the remaining one is the last.
	INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (second_owner, a, ua3, NULL, owner_a);
	DELETE FROM user_branch_roles WHERE id = chain_owner;
	state := NULL;
	BEGIN DELETE FROM user_branch_roles WHERE id = second_owner;
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '42501' THEN
		RAISE EXCEPTION 'user_branch_roles: removing the last owner expected 42501, got %', coalesce(state, 'success');
	END IF;
	-- Deferred (the shipped mode): remove the last owner first, add the new one, check at the end.
	SET CONSTRAINTS last_owner DEFERRED;
	DELETE FROM user_branch_roles WHERE id = second_owner;
	INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (gen_random_uuid(), a, ua, NULL, owner_a);
	SET CONSTRAINTS last_owner IMMEDIATE;
	-- Deferred, removed and not replaced: the check fires when it turns IMMEDIATE (as at COMMIT).
	SET CONSTRAINTS last_owner DEFERRED;
	state := NULL;
	BEGIN
		DELETE FROM user_branch_roles WHERE user_id = ua AND branch_id IS NULL;
		SET CONSTRAINTS last_owner IMMEDIATE;
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '42501' THEN
		RAISE EXCEPTION 'user_branch_roles: deferred last-owner removal expected 42501, got %', coalesce(state, 'success');
	END IF;
	SELECT count(*) INTO n FROM user_branch_roles WHERE role_id = owner_a;
	IF n <> 1 THEN RAISE EXCEPTION 'user_branch_roles: expected one owner assignment, got %', n; END IF;
	PERFORM set_config('app.tenant_id', '', true);

	RAISE NOTICE 'user-branch-roles: FORCE RLS + tenant policy, NULLS NOT DISTINCT key, tenant-leading FKs, exact ACL, invoker trigger; one role per branch and one chain-wide; owner chain-wide only (INSERT, UPDATE); cross-tenant references and deleting an assigned role / branch refused; TRUNCATE refused; last owner kept (immediate and deferred)';
END
$suite$;

ROLLBACK;
