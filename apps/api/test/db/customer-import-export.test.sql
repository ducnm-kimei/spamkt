-- S7-02b: catalog, constraints, tenant isolation and TRUNCATE guards for customer import/export.
-- Runtime role probes live in migration.test.ts. Run as spa_migrator and always roll back.
\set ON_ERROR_STOP 1
BEGIN;
CREATE FUNCTION public.s7_ie_test_expect_state(command_text text, expected text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE actual text;
BEGIN
 EXECUTE command_text;
 RAISE EXCEPTION 'expected SQLSTATE %, statement succeeded: %', expected, command_text;
EXCEPTION WHEN OTHERS THEN
 GET STACKED DIAGNOSTICS actual = RETURNED_SQLSTATE;
 IF actual <> expected THEN
  RAISE EXCEPTION 'expected SQLSTATE %, got % for %', expected, actual, command_text;
 END IF;
END $$;
CREATE FUNCTION public.s7_ie_test_add_import(
 p_id uuid, p_tenant uuid, p_creator uuid, p_status text DEFAULT 'previewed',
 p_key text DEFAULT NULL, p_bytes integer DEFAULT 1, p_rows integer DEFAULT 0,
 p_branches uuid[] DEFAULT '{}', p_confirmer uuid DEFAULT NULL,
 p_confirmed_at timestamptz DEFAULT NULL, p_failure text DEFAULT NULL,
 p_completed_at timestamptz DEFAULT NULL, p_deleted_at timestamptz DEFAULT NULL
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO public.customer_imports
  (id, tenant_id, created_by, confirmed_by, confirmed_at, status, file_key, file_bytes, row_count,
   branch_ids, preview_valid, preview_duplicate, preview_invalid, failure_code, completed_at,
   file_deleted_at, file_expires_at)
 VALUES
  (p_id, p_tenant, p_creator, p_confirmer, p_confirmed_at, p_status,
   coalesce(p_key, 'tenants/' || p_tenant || '/imports/test.xlsx'), p_bytes, p_rows, p_branches,
   0, 0, 0, p_failure, p_completed_at, p_deleted_at, now() + interval '168 hours');
END $$;
CREATE FUNCTION public.s7_ie_test_add_export(
 p_id uuid, p_tenant uuid, p_creator uuid, p_status text DEFAULT 'pending',
 p_key text DEFAULT NULL, p_expiry timestamptz DEFAULT NULL, p_failure text DEFAULT NULL,
 p_completed_at timestamptz DEFAULT NULL, p_full_phone boolean DEFAULT false,
 p_rows integer DEFAULT 0, p_filter jsonb DEFAULT '{}', p_branches uuid[] DEFAULT ARRAY[gen_random_uuid()]
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO public.customer_exports
  (id, tenant_id, created_by, status, format, filter, branch_ids, full_phone, row_count, file_key,
   file_expires_at, failure_code, completed_at)
 VALUES
  (p_id, p_tenant, p_creator, p_status, 'xlsx', p_filter, p_branches, p_full_phone, p_rows,
   p_key, p_expiry, p_failure, p_completed_at);
END $$;
DO $suite$
DECLARE
 imports constant regclass := 'public.customer_imports'::regclass;
 exports constant regclass := 'public.customer_exports'::regclass;
 tenant uuid := gen_random_uuid(); other uuid := gen_random_uuid();
 creator uuid := gen_random_uuid(); other_creator uuid := gen_random_uuid(); second_creator uuid := gen_random_uuid();
 branch uuid := gen_random_uuid(); import_id uuid := gen_random_uuid();
 running_id uuid := gen_random_uuid(); completed_id uuid := gen_random_uuid(); export_id uuid := gen_random_uuid();
 r record; got text; role_name text;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Owner, forced RLS, exact tenant policy, table/column ACL, and no other-role privileges.
 FOR r IN SELECT * FROM (VALUES
  (imports, 'completed_at:spa_app:UPDATE,confirmed_at:spa_app:UPDATE,confirmed_by:spa_app:UPDATE,created_count:spa_app:UPDATE,duplicate_count:spa_app:UPDATE,errors:spa_app:UPDATE,failure_code:spa_app:UPDATE,file_deleted_at:spa_app:UPDATE,file_expires_at:spa_app:UPDATE,invalid_count:spa_app:UPDATE,lookup_account_id:spa_app:UPDATE,lookup_status:spa_app:UPDATE,processed_rows:spa_app:UPDATE,segment_id:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE'),
  (exports, 'completed_at:spa_app:UPDATE,failure_code:spa_app:UPDATE,file_deleted_at:spa_app:UPDATE,file_expires_at:spa_app:UPDATE,file_key:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE')
 ) AS v(tbl, columns_acl) LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = r.tbl AND relrowsecurity AND relforcerowsecurity
   AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
   RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', r.tbl;
  END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = r.tbl;
  IF got IS DISTINCT FROM 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
   RAISE EXCEPTION '%: policies are %', r.tbl, got;
  END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type AS e FROM pg_class c, aclexplode(c.relacl) x
    WHERE c.oid = r.tbl AND x.grantee <> c.relowner) acl;
  IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN
   RAISE EXCEPTION '%: table ACL is %', r.tbl, got;
  END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || pg_get_userbyid(x.grantee) || ':' || x.privilege_type AS e
    FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = r.tbl) acl;
  IF got IS DISTINCT FROM r.columns_acl THEN RAISE EXCEPTION '%: column ACL is %', r.tbl, got; END IF;
  FOREACH role_name IN ARRAY ARRAY['spa_platform', 'spa_gateway', 'spa_relay'] LOOP
   IF has_table_privilege(role_name, r.tbl, 'SELECT') OR has_table_privilege(role_name, r.tbl, 'INSERT')
    OR has_table_privilege(role_name, r.tbl, 'UPDATE') OR has_table_privilege(role_name, r.tbl, 'DELETE') THEN
    RAISE EXCEPTION '%: % has a table privilege', r.tbl, role_name;
   END IF;
  END LOOP;
  IF has_table_privilege('spa_app', r.tbl, 'DELETE') THEN RAISE EXCEPTION '%: spa_app has DELETE', r.tbl; END IF;
  IF (SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") FROM pg_trigger
      WHERE tgrelid = r.tbl AND NOT tgisinternal AND tgenabled = 'O') IS DISTINCT FROM 'no_truncate' THEN
   RAISE EXCEPTION '%: triggers differ', r.tbl;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = r.tbl AND t.tgname = 'no_truncate'
   AND pg_get_triggerdef(t.oid) LIKE 'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON % FOR EACH STATEMENT EXECUTE FUNCTION %refuse_truncate()') THEN
   RAISE EXCEPTION '%: no_truncate definition differs', r.tbl;
  END IF;
 END LOOP;

 PERFORM set_config('app.tenant_id', other::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (other, other, 'Other', 's-' || replace(other::text,'-',''));
 INSERT INTO users (id, tenant_id, full_name, email) VALUES (other_creator, other, 'Other', other_creator::text || '@spa.vn');
 PERFORM set_config('app.tenant_id', tenant::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (tenant, tenant, 'Import test', 's-' || replace(tenant::text,'-',''));
 INSERT INTO branches (id, tenant_id, name) VALUES (branch, tenant, 'Branch');
 INSERT INTO users (id, tenant_id, full_name, email)
  VALUES (creator, tenant, 'Creator', creator::text || '@spa.vn'), (second_creator, tenant, 'Other creator', second_creator::text || '@spa.vn');

 -- Import: both inclusive row-count bounds are accepted, as is an empty branch set.
 PERFORM public.s7_ie_test_add_import(import_id, tenant, creator, p_rows => 0);
 IF (SELECT branch_ids FROM customer_imports WHERE id = import_id) <> '{}'::uuid[] THEN RAISE EXCEPTION 'empty branches differ'; END IF;
 PERFORM public.s7_ie_test_add_import(gen_random_uuid(), tenant, creator, p_rows => 5000);
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L,p_rows => 5001)', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L,p_bytes => 0)', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L,p_bytes => 5242881)', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L,p_key => %L)', gen_random_uuid(), tenant, creator, 'tenants/' || other || '/imports/x'), '23514');
 PERFORM public.s7_ie_test_expect_state(format('INSERT INTO customer_imports (id,tenant_id,created_by,file_key,file_bytes,row_count,branch_ids,preview_valid,preview_duplicate,preview_invalid,file_expires_at) VALUES (%L,%L,%L,%L,1,0,''{}'',0,0,0,now()+interval ''169 hours'')', gen_random_uuid(), tenant, creator, 'tenants/' || tenant || '/imports/x'), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L,p_confirmer => %L,p_confirmed_at => now())', gen_random_uuid(), tenant, creator, second_creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L,p_status => ''running'')', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L,p_confirmer => %L,p_confirmed_at => now())', gen_random_uuid(), tenant, creator, creator), '23514');
 PERFORM public.s7_ie_test_add_import(running_id, tenant, creator, p_status => 'running', p_confirmer => creator, p_confirmed_at => now());
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L,p_status => ''running'',p_confirmer => %L,p_confirmed_at => now())', gen_random_uuid(), tenant, creator, creator), '23505');
 PERFORM set_config('app.tenant_id', other::text, true);
 PERFORM public.s7_ie_test_add_import(gen_random_uuid(), other, other_creator, p_status => 'running', p_confirmer => other_creator, p_confirmed_at => now());
 PERFORM set_config('app.tenant_id', tenant::text, true);
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L,p_status => ''failed'',p_confirmer => %L,p_confirmed_at => now(),p_completed_at => now())', gen_random_uuid(), tenant, creator, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L,p_status => ''expired'')', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_add_import(completed_id, tenant, creator, p_status => 'completed', p_confirmer => creator, p_confirmed_at => now(), p_completed_at => now());
 PERFORM public.s7_ie_test_expect_state(format('UPDATE customer_imports SET status=''expired'',file_deleted_at=now() WHERE id=%L', completed_id), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L)', gen_random_uuid(), tenant, other_creator), '23503');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L)', gen_random_uuid(), tenant, other_creator), '23503');
 -- A row for another tenant is refused by the policy's WITH CHECK, also for the owner (FORCE RLS).
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_import(%L,%L,%L)', gen_random_uuid(), other, other_creator), '42501');

 -- Export: pending/ready/file-pair, filter, redacted phone and bounds.
 PERFORM public.s7_ie_test_add_export(export_id, tenant, creator);
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_key => %L,p_expiry => now()+interval ''1 hour'')', gen_random_uuid(), tenant, creator, 'tenants/' || tenant || '/exports/x'), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_status => ''ready'',p_completed_at => now())', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_key => %L)', gen_random_uuid(), tenant, creator, 'tenants/' || tenant || '/exports/x'), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_status => ''ready'',p_key => %L,p_expiry => now()+interval ''25 hours'',p_completed_at => now())', gen_random_uuid(), tenant, creator, 'tenants/' || tenant || '/exports/x'), '23514');
 PERFORM public.s7_ie_test_add_export(gen_random_uuid(), tenant, creator, p_status => 'failed', p_key => 'tenants/' || tenant || '/exports/failed.xlsx', p_expiry => now()+interval '1 hour', p_failure => 'job_failed', p_completed_at => now());
 UPDATE customer_exports SET file_deleted_at = now() WHERE status = 'failed' AND created_by = creator AND file_key IS NOT NULL;
 PERFORM public.s7_ie_test_add_export(gen_random_uuid(), tenant, creator, p_status => 'failed', p_failure => 'job_failed', p_completed_at => now());
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_filter => ''{"q":"name"}'')', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_full_phone => true)', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_rows => 20001)', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_rows => NULL)', gen_random_uuid(), tenant, creator), '23502');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_branches => ''{}'')', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_branches => ARRAY[NULL::uuid])', gen_random_uuid(), tenant, creator), '23514');
 PERFORM public.s7_ie_test_expect_state(format('SELECT public.s7_ie_test_add_export(%L,%L,%L,p_branches => NULL)', gen_random_uuid(), tenant, creator), '23502');

 -- Source accepts import and continues to reject values outside the source list.
 INSERT INTO customers (id, tenant_id, source) VALUES (gen_random_uuid(), tenant, 'import');
 PERFORM public.s7_ie_test_expect_state(format('INSERT INTO customers (id,tenant_id,source) VALUES (%L,%L,''excel'')', gen_random_uuid(), tenant), '23514');

 -- Isolation and owner-side TRUNCATE refusal.
 PERFORM set_config('app.tenant_id', other::text, true);
 IF EXISTS (SELECT 1 FROM customer_imports WHERE tenant_id = tenant) OR EXISTS (SELECT 1 FROM customer_exports WHERE tenant_id = tenant) THEN
  RAISE EXCEPTION 'cross-tenant rows visible';
 END IF;
 PERFORM set_config('app.tenant_id', tenant::text, true);
 BEGIN TRUNCATE customer_imports CASCADE; RAISE EXCEPTION 'expected no_truncate'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN TRUNCATE customer_exports; RAISE EXCEPTION 'expected no_truncate'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END
$suite$;
DO $no_tenant$
BEGIN
 PERFORM set_config('app.tenant_id', '', true);
 BEGIN PERFORM count(*) FROM customer_imports; RAISE EXCEPTION 'expected missing tenant error';
 EXCEPTION WHEN invalid_text_representation THEN NULL; END;
END
$no_tenant$;
ROLLBACK;
