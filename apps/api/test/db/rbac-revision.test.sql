-- S1-08c owner-side suite (migration 0021; docs/plan/erd.md §4, permissions.md §4.4; CLAUDE.md
-- invariants 1-3), run as spa_migrator in the Compose migrate service, in one transaction that is
-- always rolled back (ROLLBACK at the end, or psql stopping on the first failure). Source rows
-- only under their own app.tenant_id (FORCE RLS applies to the owner too); rbac_revisions likewise
-- (only the tenant policy, no cross-tenant read even for the owner). spa_app's view, a whole-transaction
-- rollback and concurrency: test/db/migration.test.ts; concurrent last-owner removals:
-- test/isolation/user-branch-roles.test.ts.
--   1. Catalog: ENABLE + FORCE RLS; exactly the tenant policy (no cross-tenant policy);
--      keys, CHECK, tenant FK; table ACL spa_app SELECT plus exactly INSERT (tenant_id) and
--      UPDATE (updated_at); the guards (keep_rows, no_truncate, revision_forward assigning
--      nextval on INSERT and UPDATE); the nine statement-level bump triggers with transition
--      tables and the users row bump (0022), none on roles; the BEFORE statement lock triggers and
--      the TRUNCATE refusals of 0022 (#244); the bump SECURITY INVOKER (not a definer) with a fixed search_path,
--      EXECUTE for no runtime role, never changing app.tenant_id; the sequence owned by
--      spa_migrator, CACHE 1, spa_app USAGE only.
--   2. A change with no tenant context (a role bypassing RLS: the owner with FORCE lifted) is
--      refused 42501; the bump refuses a table outside public (55000);
--      no row before a tenant's first RBAC statement (a users INSERT locks and so creates it, 0022); then each grant, assignment, user status and branch
--      insert / status / delete statement advances the revision to a value never seen before
--      (at least once per statement: values are drawn from a sequence, so not consecutive); a role
--      insert, rename or version bump, a branch rename, a login stamp, an updated_at-only update
--      leave it unchanged. A role delete cascading to its grants advances it.
--   3. A failed statement (savepoint) takes its row change with it, not its value: the next
--      advance is larger than the value seen inside the rolled-back part (never reused).
--   4. One transaction touching two tenants (per-tenant set_config, as a data migration does)
--      advances each and leaves the caller's app.tenant_id as it was; one statement over two
--      tenants (only a role bypassing RLS on the source table can issue it: here the owner with
--      FORCE lifted on branches inside this rolled-back transaction) is refused 42501, with or
--      without a context, and bumps nothing.
--   5. The escape hatch of 0015 / 0016 (DISABLE TRIGGER, DML, ENABLE TRIGGER) still works; with
--      no_truncate disabled, TRUNCATE is still refused (rbac_revision_truncate, 0022).
--   6. Any write to a revision gets a fresh nextval, whatever value the writer set (lower, equal,
--      1, max bigint): never chosen; DELETE and TRUNCATE refused for the owner (42501); without a tenant
--      context the owner's read and write of rbac_revisions fail closed (42704 or 22P02,
--      depending on whether the session ever defined app.tenant_id), never return rows.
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
	tc uuid := gen_random_uuid();
	got text;
	n bigint;
	last bigint := 0;
	last_b bigint;
	inside bigint;
	seen bigint[] := '{}';
	steps text[];
	advances boolean[];
	i int;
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
	SELECT string_agg(pg_get_userbyid(x.grantee) || ':' || x.privilege_type || '(' || a.attname || ')', ','
	                  ORDER BY a.attname, x.privilege_type) INTO got
	  FROM pg_attribute a, aclexplode(a.attacl) x
	 WHERE a.attrelid = tbl AND x.grantee <> (SELECT relowner FROM pg_class WHERE oid = tbl);
	IF got IS DISTINCT FROM 'spa_app:INSERT(tenant_id),spa_app:UPDATE(updated_at)' THEN
		RAISE EXCEPTION 'rbac_revisions: column grants are %', got;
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
	 WHERE NOT t.tgisinternal AND (t.tgrelid = tbl OR p.proname IN ('rbac_revision_bump', 'rbac_revision_bump_row',
	       'rbac_revision_lock') OR t.tgname = 'rbac_revision_truncate');
	IF got IS DISTINCT FROM
		'CREATE TRIGGER rbac_revision_delete AFTER DELETE ON public.branches REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_insert AFTER INSERT ON public.branches REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_lock BEFORE INSERT OR DELETE OR UPDATE OF tenant_id, id, status, name ON public.branches FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_lock() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_update AFTER UPDATE ON public.branches REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER keep_rows BEFORE DELETE ON public.rbac_revisions FOR EACH ROW EXECUTE FUNCTION rbac_revisions_keep() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.rbac_revisions FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER revision_forward BEFORE INSERT OR UPDATE ON public.rbac_revisions FOR EACH ROW EXECUTE FUNCTION rbac_revisions_forward() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_delete AFTER DELETE ON public.role_permissions REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_insert AFTER INSERT ON public.role_permissions REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_lock BEFORE INSERT OR DELETE OR UPDATE ON public.role_permissions FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_lock() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_truncate BEFORE TRUNCATE ON public.role_permissions FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_update AFTER UPDATE ON public.role_permissions REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_lock BEFORE INSERT OR DELETE OR UPDATE ON public.roles FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_lock() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_delete AFTER DELETE ON public.user_branch_roles REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_insert AFTER INSERT ON public.user_branch_roles REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_lock BEFORE INSERT OR DELETE OR UPDATE ON public.user_branch_roles FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_lock() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_truncate BEFORE TRUNCATE ON public.user_branch_roles FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_update AFTER UPDATE ON public.user_branch_roles REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_bump() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_lock BEFORE INSERT OR UPDATE OF id, tenant_id, full_name, phone_e164, email, status, disabled_at, created_at ON public.users FOR EACH STATEMENT EXECUTE FUNCTION rbac_revision_lock() | false:search_path=pg_catalog:spa_migrator:O;'
		'CREATE TRIGGER rbac_revision_update AFTER UPDATE OF tenant_id, id, status ON public.users FOR EACH ROW WHEN ((((old.tenant_id IS DISTINCT FROM new.tenant_id) OR (old.id IS DISTINCT FROM new.id)) OR (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION rbac_revision_bump_row() | false:search_path=pg_catalog:spa_migrator:O' THEN
		RAISE EXCEPTION 'rbac_revisions: triggers are %', got;
	END IF;
	IF has_function_privilege('spa_app', 'public.rbac_revision_bump()', 'EXECUTE')
			OR has_function_privilege('spa_platform', 'public.rbac_revision_bump()', 'EXECUTE')
			OR has_function_privilege('spa_relay', 'public.rbac_revision_bump()', 'EXECUTE') THEN
		RAISE EXCEPTION 'rbac_revision_bump: EXECUTE granted to a runtime role';
	END IF;
	IF pg_get_functiondef('public.rbac_revision_bump()'::regprocedure) ~ 'set_config' THEN
		RAISE EXCEPTION 'rbac_revision_bump: must never change app.tenant_id';
	END IF;
	-- 0022 (#244): the users lock covers every users column but the login stamp (last_login_at,
	-- updated_at), so a new column is ordered unless this list is changed on purpose.
	SELECT string_agg(a.attname, ',' ORDER BY a.attname) INTO got
	  FROM pg_trigger t JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr)
	 WHERE t.tgrelid = 'public.users'::regclass AND t.tgname = 'rbac_revision_lock';
	IF got IS DISTINCT FROM (SELECT string_agg(attname, ',' ORDER BY attname) FROM pg_attribute
	                          WHERE attrelid = 'public.users'::regclass AND attnum > 0 AND NOT attisdropped
	                            AND attname NOT IN ('last_login_at', 'updated_at')) THEN
		RAISE EXCEPTION 'users: rbac_revision_lock columns are %', got;
	END IF;
	-- rbac_revision_lock_current: invoker, pinned search_path, EXECUTE for spa_app only.
	IF (SELECT p.prosecdef OR p.proconfig IS DISTINCT FROM '{search_path=pg_catalog}'
	      FROM pg_proc p WHERE p.oid = 'public.rbac_revision_lock_current()'::regprocedure)
			OR NOT has_function_privilege('spa_app', 'public.rbac_revision_lock_current()', 'EXECUTE')
			OR has_function_privilege('spa_platform', 'public.rbac_revision_lock_current()', 'EXECUTE')
			OR has_function_privilege('spa_relay', 'public.rbac_revision_lock_current()', 'EXECUTE')
			OR pg_get_functiondef('public.rbac_revision_lock_current()'::regprocedure) ~ 'set_config' THEN
		RAISE EXCEPTION 'rbac_revision_lock_current: not an invoker with a pinned search_path for spa_app only';
	END IF;
	-- 0022 (#244): the lock and the users row bump, likewise invoker, no runtime EXECUTE, no set_config.
	FOR got IN SELECT unnest(ARRAY['public.rbac_revision_lock()', 'public.rbac_revision_bump_row()']) LOOP
		IF has_function_privilege('spa_app', got, 'EXECUTE') OR has_function_privilege('spa_platform', got, 'EXECUTE')
				OR has_function_privilege('spa_relay', got, 'EXECUTE')
				OR pg_get_functiondef(got::regprocedure) ~ 'set_config' THEN
			RAISE EXCEPTION '%: EXECUTE granted to a runtime role, or changes app.tenant_id', got;
		END IF;
	END LOOP;
	IF pg_get_functiondef('public.rbac_revisions_forward()'::regprocedure) !~ 'NEW\.revision := pg_catalog\.nextval\(''public\.rbac_revision_seq''' THEN
		RAISE EXCEPTION 'rbac_revisions_forward: the revision is not assigned from rbac_revision_seq';
	END IF;
	SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
	                  || ':' || a.privilege_type, ',' ORDER BY a.privilege_type) INTO got
	  FROM pg_class c, aclexplode(c.relacl) a
	 WHERE c.oid = 'public.rbac_revision_seq'::regclass AND c.relkind = 'S'
	   AND pg_get_userbyid(c.relowner) = 'spa_migrator' AND a.grantee <> c.relowner;
	IF got IS DISTINCT FROM 'spa_app:USAGE' THEN RAISE EXCEPTION 'rbac_revision_seq: ACL is %', got; END IF;
	SELECT count(*) INTO n FROM pg_sequence WHERE seqrelid = 'public.rbac_revision_seq'::regclass AND seqcache = 1;
	IF n <> 1 THEN RAISE EXCEPTION 'rbac_revision_seq: cache must be 1 (draws ordered across sessions)'; END IF;

	-- 2a. A change without app.tenant_id (fresh session: never set). Only a role bypassing RLS on
	-- the source table can make one: the owner with FORCE lifted on tenants and branches inside
	-- this rolled-back transaction. Since 0022 the statement's lock trigger refuses it first
	-- (rbac_revision_lock_current: app.tenant_id never defined, 42704; the bump's 42501 is behind
	-- it): fail closed, it never picks a tenant by itself and never touches app.tenant_id.
	IF current_setting('app.tenant_id', true) IS NOT NULL THEN
		RAISE EXCEPTION 'suite needs a fresh session, app.tenant_id is %', current_setting('app.tenant_id', true);
	END IF;
	ALTER TABLE tenants NO FORCE ROW LEVEL SECURITY;
	ALTER TABLE branches NO FORCE ROW LEVEL SECURITY;
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (tc, tc, 'S108c C', 's-' || replace(tc::text, '-', ''));
	state := NULL;
	BEGIN
		INSERT INTO branches (id, tenant_id, name) VALUES (gen_random_uuid(), tc, 'C1');
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '42704' THEN
		RAISE EXCEPTION 'no-context RBAC change: expected 42704, got %', coalesce(state, 'success');
	END IF;
	IF current_setting('app.tenant_id', true) IS NOT NULL THEN
		RAISE EXCEPTION 'no-context RBAC change: app.tenant_id became %', current_setting('app.tenant_id', true);
	END IF;
	-- branches_tenant_fk stays reachable (spa_app hits the lock's 42501 first, migration.test.ts):
	-- under an existing tenant's context, RLS lifted, a branch of a missing tenant fails 23503.
	PERFORM set_config('app.tenant_id', tc::text, true);
	state := NULL;
	BEGIN
		INSERT INTO branches (id, tenant_id, name) VALUES (gen_random_uuid(), gen_random_uuid(), 'FK');
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23503' THEN
		RAISE EXCEPTION 'branches_tenant_fk: expected 23503, got %', coalesce(state, 'success');
	END IF;
	PERFORM set_config('app.tenant_id', '', true);
	ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
	ALTER TABLE branches FORCE ROW LEVEL SECURITY;

	-- 2b. A table outside public with the bump attached is refused (55000), never read as public's.
	CREATE SCHEMA s108c_probe;
	CREATE TABLE s108c_probe.users (tenant_id uuid, id uuid, status text);
	CREATE TRIGGER rbac_revision_insert AFTER INSERT ON s108c_probe.users
		REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.rbac_revision_bump();
	state := NULL;
	BEGIN
		INSERT INTO s108c_probe.users VALUES (tc, gen_random_uuid(), 'active');
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '55000' THEN
		RAISE EXCEPTION 'bump on s108c_probe.users: expected 55000, got %', coalesce(state, 'success');
	END IF;
	DROP SCHEMA s108c_probe CASCADE;

	-- 2c. Fixtures: tenants A and B; no revision row before a change.
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'S108c B', 's-' || replace(b::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ub, b, 'B', 'b@spa.vn');
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'S108c A', 's-' || replace(a::text, '-', ''));
	SELECT count(*) INTO n FROM rbac_revisions WHERE tenant_id IN (a, b);
	IF n <> 0 THEN RAISE EXCEPTION 'rbac_revisions: new tenants have % rows, expected none', n; END IF;
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ua, a, 'Lan', 'lan@spa.vn');
	-- Since 0022 a users INSERT takes the lock (rbac_revision_lock_current), which creates the
	-- tenant's row (only A's is visible under A's context; B's comes from B's user insert).
	SELECT count(*) INTO n FROM rbac_revisions WHERE tenant_id IN (a, b);
	IF n <> 1 THEN RAISE EXCEPTION 'rbac_revisions: % rows after the first users insert, expected 1', n; END IF;
	SELECT revision INTO last FROM rbac_revisions WHERE tenant_id = a;

	-- 2d. Statement by statement under tenant A: each permission-relevant statement advances the
	-- revision (strictly, to a value never seen before), every other one leaves it unchanged.
	steps := ARRAY[
		format('INSERT INTO branches (id, tenant_id, name) VALUES (%L, %L, ''A1''), (%L, %L, ''A2'')', br1, a, br2, a),
		format('UPDATE branches SET name = name || '' mới'' WHERE tenant_id = %L', a),
		format('UPDATE branches SET status = ''active'' WHERE id = %L', br1),
		format('UPDATE branches SET status = ''archived'', archived_at = now() WHERE id = %L', br1),
		format('UPDATE branches SET status = ''active'', archived_at = NULL WHERE id = %L', br1),
		format('UPDATE users SET last_login_at = now() WHERE id = %L', ua),
		format('UPDATE users SET status = ''active'' WHERE id = %L', ua),
		format('INSERT INTO roles (id, tenant_id, name) VALUES (%L, %L, ''Lễ tân'')', role_a, a),
		format('UPDATE roles SET name = ''Lễ tân 2'', version = version + 1 WHERE id = %L', role_a),
		format('INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope) VALUES (%L, %L, ''chat.view'', ''branch''), (%L, %L, ''chat.send'', ''assigned'')', a, role_a, a, role_a),
		format('UPDATE role_permissions SET scope = ''all'' WHERE role_id = %L AND permission_key = ''chat.view''', role_a),
		format('UPDATE role_permissions SET updated_at = now() WHERE role_id = %L', role_a),
		format('INSERT INTO roles (id, tenant_id, name, system_key, is_system) VALUES (%L, %L, ''Chủ sở hữu'', ''owner'', true)', owner_a, a),
		format('INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (%L, %L, %L, %L, %L)', asg, a, ua, br1, role_a),
		format('UPDATE user_branch_roles SET updated_at = now() WHERE id = %L', asg),
		format('DELETE FROM user_branch_roles WHERE id = %L', asg),
		format('DELETE FROM roles WHERE id = %L', role_a), -- cascades to both grants
		format('DELETE FROM branches WHERE id = %L', br2)];
	advances := ARRAY[true, false, false, true, true, false, true, false, false, true, true, false,
		false, true, false, true, true, true];
	FOR i IN 1 .. array_length(steps, 1) LOOP
		EXECUTE steps[i];
		SELECT coalesce(max(r.revision), 0) INTO n FROM rbac_revisions AS r WHERE r.tenant_id = a;
		IF advances[i] AND (n <= last OR n = ANY (seen)) THEN
			RAISE EXCEPTION 'step % did not advance to a new value (% after %): %', i, n, last, steps[i];
		ELSIF NOT advances[i] AND n <> last THEN
			RAISE EXCEPTION 'step % advanced (% after %): %', i, n, last, steps[i];
		END IF;
		IF advances[i] THEN seen := seen || n; END IF;
		last := n;
	END LOOP;

	-- 3. A failed statement (savepoint) takes its row change with it, but not its value: the next
	-- advance is larger than the value seen inside the rolled-back part (never reused).
	BEGIN
		INSERT INTO branches (id, tenant_id, name) VALUES (gen_random_uuid(), a, 'Tạm');
		SELECT revision INTO inside FROM rbac_revisions;
		RAISE EXCEPTION 'rolled back' USING ERRCODE = 'P0001';
	EXCEPTION WHEN raise_exception THEN NULL;
	END;
	SELECT revision INTO n FROM rbac_revisions;
	IF inside IS NULL OR inside <= last OR n <> last THEN
		RAISE EXCEPTION 'savepoint rollback: inside %, after %, before %', inside, n, last;
	END IF;
	UPDATE branches SET status = 'archived', archived_at = now() WHERE id = br1;
	SELECT revision INTO n FROM rbac_revisions;
	IF n <= inside THEN RAISE EXCEPTION 'revision % reused after rollback (rolled back: %)', n, inside; END IF;
	last := n;

	-- 4. One transaction, two tenants (per-tenant context, as a data migration): each advances,
	-- the caller's app.tenant_id is unchanged.
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO branches (id, tenant_id, name) VALUES (br_b, b, 'B1');
	IF current_setting('app.tenant_id') IS DISTINCT FROM b::text THEN
		RAISE EXCEPTION 'bump changed the caller''s app.tenant_id to %', current_setting('app.tenant_id');
	END IF;
	SELECT revision INTO last_b FROM rbac_revisions; -- tenant B's row only (tenant policy)
	UPDATE users SET status = 'active' WHERE id = ub;
	SELECT revision INTO n FROM rbac_revisions;
	IF last_b IS NULL OR n <= last_b THEN RAISE EXCEPTION 'tenant B: % after %', n, last_b; END IF;
	last_b := n;
	PERFORM set_config('app.tenant_id', a::text, true);
	UPDATE branches SET status = 'active', archived_at = NULL WHERE id = br1;
	SELECT string_agg(r.tenant_id::text, ',') INTO got FROM rbac_revisions AS r;
	IF got IS DISTINCT FROM a::text THEN RAISE EXCEPTION 'tenant A context sees rows of %', got; END IF;
	SELECT revision INTO n FROM rbac_revisions;
	IF n <= last THEN RAISE EXCEPTION 'tenant A: % after %', n, last; END IF;
	last := n;

	-- One statement over both tenants (archive br1 of A and br_b of B). Only a role that bypasses
	-- RLS on branches can issue it; the owner does once FORCE is lifted (rolled back). Refused
	-- 42501 with an empty context and with tenant A's: the bump never advances another tenant.
	ALTER TABLE branches NO FORCE ROW LEVEL SECURITY;
	FOREACH got IN ARRAY ARRAY['', a::text] LOOP
		PERFORM set_config('app.tenant_id', got, true);
		state := NULL;
		BEGIN
			UPDATE branches SET status = 'archived', archived_at = now() WHERE id IN (br1, br_b);
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '42501' THEN
			RAISE EXCEPTION 'multi-tenant statement under context %: expected 42501, got %', quote_literal(got),
				coalesce(state, 'success');
		END IF;
	END LOOP;
	ALTER TABLE branches FORCE ROW LEVEL SECURITY;
	PERFORM set_config('app.tenant_id', a::text, true);
	SELECT revision INTO n FROM rbac_revisions;
	IF n <> last THEN RAISE EXCEPTION 'refused multi-tenant statement moved A: % after %', n, last; END IF;
	PERFORM set_config('app.tenant_id', b::text, true);
	SELECT revision INTO n FROM rbac_revisions;
	IF n <> last_b THEN RAISE EXCEPTION 'refused multi-tenant statement moved B: % after %', n, last_b; END IF;
	PERFORM set_config('app.tenant_id', a::text, true);

	-- 5. Escape hatch: DISABLE TRIGGER, DML, ENABLE TRIGGER (no pending event, no 55006).
	ALTER TABLE user_branch_roles DISABLE TRIGGER owner_chain_wide;
	ALTER TABLE user_branch_roles DISABLE TRIGGER last_owner;
	INSERT INTO user_branch_roles (id, tenant_id, user_id, branch_id, role_id) VALUES (asg, a, ua, br1, owner_a);
	DELETE FROM user_branch_roles WHERE id = asg;
	ALTER TABLE user_branch_roles ENABLE TRIGGER owner_chain_wide;
	ALTER TABLE user_branch_roles ENABLE TRIGGER last_owner;
	SELECT revision INTO n FROM rbac_revisions;
	IF n <= last THEN RAISE EXCEPTION 'escape hatch: % after %', n, last; END IF;
	-- 0022 (#244): the hatch never makes TRUNCATE possible: with no_truncate disabled,
	-- rbac_revision_truncate still refuses it (42501) on both tables.
	FOREACH got IN ARRAY ARRAY['role_permissions', 'user_branch_roles'] LOOP
		state := NULL;
		BEGIN
			EXECUTE format('ALTER TABLE %I DISABLE TRIGGER no_truncate', got);
			EXECUTE format('TRUNCATE %I CASCADE', got);
		EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '42501' THEN
			RAISE EXCEPTION '%: TRUNCATE with no_truncate disabled expected 42501, got %', got, coalesce(state, 'success');
		END IF;
	END LOOP;

	-- 6. A writer never chooses the value: whatever it sets (lower, equal, 1, max bigint), the
	-- revision_forward trigger assigns a fresh nextval, larger than before. The owner included.
	SELECT revision INTO last FROM rbac_revisions;
	FOREACH got IN ARRAY ARRAY['revision - 1', 'revision', '1', '9223372036854775807'] LOOP
		EXECUTE format('UPDATE rbac_revisions SET revision = %s WHERE tenant_id = $1', got) USING a;
		SELECT revision INTO n FROM rbac_revisions;
		IF n <= last OR n = 9223372036854775807 OR n = 1 THEN
			RAISE EXCEPTION 'rbac_revisions: SET revision = % left %, after %', got, n, last;
		END IF;
		last := n;
	END LOOP;
	-- DELETE and TRUNCATE refused for the owner too.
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
	-- No tenant context: the owner's read and write fail closed (no cross-tenant policy), never
	-- return rows. The code depends on the session's history: 42704 if app.tenant_id was never set,
	-- 22P02 once a placeholder exists (''); either is a refusal.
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
		IF state IS NULL OR state NOT IN ('42704', '22P02') THEN
			RAISE EXCEPTION 'rbac_revisions without context: % expected 42704 or 22P02, got %', got, coalesce(state, 'success');
		END IF;
	END LOOP;

	RAISE NOTICE 'rbac-revision: FORCE RLS + tenant policy only, tenant FK, spa_app SELECT + INSERT(tenant_id) + UPDATE(updated_at) + sequence USAGE, invoker statement-level bump on grants / assignments / user status / branches (none on roles), caller tenant only, public only; no-context and multi-tenant changes refused; no row before the first change; each changing statement advances to a new value, renames, version bumps, login stamps and updated_at do not; savepoint rollback, value never reused; per-tenant loop; escape hatch; value assigned by trigger, never chosen; DELETE and TRUNCATE refused; no context fails closed';
END
$suite$;

ROLLBACK;
