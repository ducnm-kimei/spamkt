-- S1-04d owner-side suite (migration 0013; docs/plan/erd.md §2-§3; CLAUDE.md invariant 1), run as
-- spa_migrator in the Compose migrate service, in one transaction that is always rolled back
-- (ROLLBACK at the end, or psql stopping on the first failure). Tenant rows only under their own
-- app.tenant_id (FORCE RLS applies to the owner too).
--   1. Catalog: ENABLE + FORCE RLS, exactly four policies: tenant_isolation (FOR ALL, spa_app and
--      spa_migrator only) and, for spa_platform (0023), platform_directory (SELECT USING true) with
--      (platform_insert / platform_update dropped in 0029); no other policy; the two foreign keys (tenant, plan
--      ON DELETE RESTRICT); table ACL spa_app SELECT and spa_platform nothing on the table (INSERT revoked in 0029); column UPDATE
--      spa_app (used_branches, used_users) and, for spa_platform, SELECT of every column (0023) and no UPDATE (0029);
--      nothing for spa_relay or PUBLIC. The trial plan row exists.
--   2. Constraints: positive quotas, non-negative counters, usage above a quota allowed, ends_at
--      after starts_at, one subscription per tenant, a plan in use cannot be deleted (23503, RESTRICT).
--   3. The migration's backfill block, EXECUTEd from the file's own text: an existing demo tenant
--      and a routed tenant get a trial subscription counting their active branches; an existing
--      subscription is kept; an unknown routed id is skipped; app.tenant_id is reset.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set migration_sql `cat apps/api/db/migrations/0013_subscriptions.sql`
BEGIN;
SELECT set_config('s104d.migration_sql', :'migration_sql', true) IS NOT NULL AS loaded \gset

DO $suite$
DECLARE
	tbl regclass := 'public.subscriptions'::regclass;
	backfill text := substring(current_setting('s104d.migration_sql') FROM '(DO \$backfill\$.*\$backfill\$)');
	demo constant uuid := '0199f000-0000-7000-8000-00000000d001';
	trial uuid;
	plan_b uuid := gen_random_uuid();
	routed uuid := gen_random_uuid();
	kept uuid := gen_random_uuid();
	got text;
	n int;
	state text;
	stmt text;
	priv text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'subscriptions suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	SELECT count(*) INTO n FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity;
	IF n <> 1 THEN RAISE EXCEPTION 'subscriptions: ENABLE + FORCE RLS missing'; END IF;
	SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
	                  coalesce(pg_get_expr(polqual, polrelid), '') || ':' || coalesce(pg_get_expr(polwithcheck, polrelid), ''), ';' ORDER BY polname)
	  INTO got FROM pg_policy WHERE polrelid = tbl;
	-- tenant_isolation for spa_app + spa_migrator; spa_platform: read-all directory, tenant-bound writes (0023).
	IF got IS DISTINCT FROM 'platform_directory:r:true:true:;tenant_isolation:*:true:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
		RAISE EXCEPTION 'subscriptions: policies are %', got;
	END IF;
	SELECT string_agg(conname || ' ' || pg_get_constraintdef(oid), ';' ORDER BY conname) INTO got
	  FROM pg_constraint WHERE conrelid = tbl AND contype = 'f';
	IF got IS DISTINCT FROM 'subscriptions_plan_fk FOREIGN KEY (plan_id) REFERENCES plans(id) ON DELETE RESTRICT;subscriptions_tenant_fk FOREIGN KEY (tenant_id, tenant_id) REFERENCES tenants(tenant_id, id)' THEN
		RAISE EXCEPTION 'subscriptions: foreign keys are %', got;
	END IF;
	SELECT string_agg(e, ',' ORDER BY e) INTO got
	  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
	               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_class c, aclexplode(c.relacl) a
	         WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
	IF got IS DISTINCT FROM 'spa_app:SELECT' THEN
		RAISE EXCEPTION 'subscriptions: table ACL is %', got;
	END IF;
	SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
	  FROM (SELECT pg_get_userbyid(a.grantee) || '.' || col.attname || ':' || a.privilege_type
	               || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_attribute col, aclexplode(col.attacl) a
	         WHERE col.attrelid = tbl AND col.attacl IS NOT NULL) AS acl;
	IF got IS DISTINCT FROM 'spa_app.used_branches:UPDATE,spa_app.used_users:UPDATE,spa_platform.branch_quota:SELECT,'
	    'spa_platform.created_at:SELECT,spa_platform.ends_at:SELECT,spa_platform.id:SELECT,'
	    'spa_platform.plan_id:SELECT,spa_platform.starts_at:SELECT,spa_platform.tenant_id:SELECT,'
	    'spa_platform.updated_at:SELECT,spa_platform.used_branches:SELECT,spa_platform.used_users:SELECT,'
	    'spa_platform.user_quota:SELECT' THEN
		RAISE EXCEPTION 'subscriptions: column ACL is %', got;
	END IF;
	FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
		IF has_table_privilege('spa_relay', tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
				AND has_any_column_privilege('spa_relay', tbl, priv)) THEN
			RAISE EXCEPTION 'subscriptions: spa_relay has %', priv;
		END IF;
	END LOOP;
	SELECT id INTO trial FROM plans WHERE code = 'trial';
	IF trial IS NULL THEN RAISE EXCEPTION 'subscriptions: the trial plan is missing'; END IF;

	-- 2. Constraints, on a fresh tenant and plan.
	PERFORM set_config('app.tenant_id', kept::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (kept, kept, 'S104d kept', 's-' || replace(kept::text, '-', ''));
	INSERT INTO plans (id, code, name, max_branches, max_users) VALUES (plan_b, 's104d_b', 'B', 3, 3);
	INSERT INTO subscriptions (id, tenant_id, plan_id, branch_quota, user_quota)
		VALUES (gen_random_uuid(), kept, plan_b, 3, 3);
	SELECT count(*) INTO n FROM subscriptions
	 WHERE used_branches = 0 AND used_users = 0 AND ends_at IS NULL AND starts_at IS NOT NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'subscriptions: defaults differ'; END IF;
	-- Usage above the quota is representable (US-ADM-05).
	UPDATE subscriptions SET used_branches = 10, used_users = 99;
	UPDATE subscriptions SET ends_at = starts_at + interval '1 day';
	FOREACH stmt IN ARRAY ARRAY[
		'UPDATE subscriptions SET branch_quota = 0', 'UPDATE subscriptions SET user_quota = -1',
		'UPDATE subscriptions SET used_branches = -1', 'UPDATE subscriptions SET used_users = -1',
		'UPDATE subscriptions SET ends_at = starts_at'] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN
			RAISE EXCEPTION 'subscriptions: [%] expected 23514, got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;
	state := NULL;
	BEGIN
		INSERT INTO subscriptions (id, tenant_id, plan_id, branch_quota, user_quota)
			VALUES (gen_random_uuid(), kept, trial, 1, 1);
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23505' THEN
		RAISE EXCEPTION 'subscriptions: second row expected 23505, got %', coalesce(state, 'success');
	END IF;
	state := NULL;
	BEGIN DELETE FROM plans WHERE id = plan_b;
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23503' THEN
		RAISE EXCEPTION 'subscriptions: deleting a plan in use expected 23503, got %', coalesce(state, 'success');
	END IF;

	-- 3. The backfill block from the migration file.
	IF backfill IS NULL OR strpos(backfill, demo::text) = 0 THEN
		RAISE EXCEPTION 'subscriptions: backfill block or demo id not found in 0013';
	END IF;
	-- The demo tenant (unless an earlier run committed it) with two active and one archived branch,
	-- and no subscription; a routed tenant with one active branch; the kept tenant, routed too.
	PERFORM set_config('app.tenant_id', demo::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (demo, demo, 'Spa Demo', 'demo') ON CONFLICT DO NOTHING;
	DELETE FROM subscriptions;
	-- S16-02/S16-04: every branch carries the default booking frame (settings, opening hours, resources,
	-- branch_services, shift templates); none of those FKs cascades, so clear them before the branches.
	DELETE FROM branch_services;
	DELETE FROM resources;
	DELETE FROM branch_opening_hours;
	DELETE FROM branch_booking_settings;
	DELETE FROM staff_weekly_schedules;
	DELETE FROM shift_template_segments;
	DELETE FROM shift_templates;
	-- S27-03: provisioned branches own a default warehouse (warehouses_branch_fk RESTRICT).
	DELETE FROM warehouses;
	DELETE FROM branches;
	INSERT INTO branches (id, tenant_id, name) VALUES (gen_random_uuid(), demo, 'D1'), (gen_random_uuid(), demo, 'D2');
	INSERT INTO branches (id, tenant_id, name, status, archived_at) VALUES (gen_random_uuid(), demo, 'D3', 'archived', now());
	PERFORM set_config('app.tenant_id', routed::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (routed, routed, 'S104d routed', 's-' || replace(routed::text, '-', ''));
	INSERT INTO branches (id, tenant_id, name) VALUES (gen_random_uuid(), routed, 'R1');
	PERFORM set_config('app.tenant_id', '', true);
	INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES
		(gen_random_uuid(), routed, 's104d-routed.spa.localhost'),
		(gen_random_uuid(), kept, 's104d-kept.spa.localhost');

	EXECUTE backfill;
	IF current_setting('app.tenant_id', true) <> '' THEN
		RAISE EXCEPTION 'subscriptions: backfill left a tenant context behind';
	END IF;
	PERFORM set_config('app.tenant_id', demo::text, true);
	SELECT format('%s/%s/%s/%s/%s', s.plan_id = trial, s.branch_quota = p.max_branches,
	              s.user_quota = p.max_users, s.used_branches, s.used_users) INTO got
	  FROM subscriptions s JOIN plans p ON p.id = s.plan_id;
	IF got IS DISTINCT FROM 't/t/t/2/0' THEN RAISE EXCEPTION 'backfill: demo is %', got; END IF;
	PERFORM set_config('app.tenant_id', routed::text, true);
	SELECT format('%s/%s', s.plan_id = trial, s.used_branches) INTO got FROM subscriptions s;
	IF got IS DISTINCT FROM 't/1' THEN RAISE EXCEPTION 'backfill: routed is %', got; END IF;
	PERFORM set_config('app.tenant_id', kept::text, true);
	SELECT format('%s/%s/%s', s.plan_id = plan_b, s.branch_quota, s.used_branches) INTO got FROM subscriptions s;
	IF got IS DISTINCT FROM 't/3/10' THEN RAISE EXCEPTION 'backfill: kept subscription changed to %', got; END IF;
	PERFORM set_config('app.tenant_id', '', true);

	RAISE NOTICE 'subscriptions: FORCE RLS + tenant policy, FKs, exact ACL; quotas, counters, over-quota, dates, one per tenant, plan RESTRICT; backfill demo / routed / kept';
END
$suite$;

ROLLBACK;
