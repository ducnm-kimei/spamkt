-- Match import, migration 0143: RLS, exact ACL, shape CHECKs, tenant-bound foreign keys and the
-- TRUNCATE guard of customer_import_rows. Runs as spa_migrator, always rolled back.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;
CREATE FUNCTION public.cir_expect(command_text text, expected text) RETURNS void LANGUAGE plpgsql AS $$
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
DO $suite$
DECLARE
 tbl constant regclass := 'public.customer_import_rows'::regclass;
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ia uuid := gen_random_uuid(); ib uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 got text; n integer; role_name text;
 ins constant text := 'INSERT INTO public.customer_import_rows (tenant_id, import_id, row_number, outcome, matched_by, reason, customer_id, hint_customer_id, filled_fields, applied_at) VALUES (%L, %L, %s, %L, %L, %L, %L, %L, %L, %L)';
BEGIN
 IF NOT EXISTS (SELECT FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
   AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
  RAISE EXCEPTION 'owner or ENABLE/FORCE RLS differs';
 END IF;
 SELECT string_agg(g || ':' || p, ',' ORDER BY g, p) INTO got FROM (
  SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END AS g, x.privilege_type AS p
  FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) acl;
 IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN RAISE EXCEPTION 'table ACL is %', got; END IF;
 SELECT string_agg(attname::text, ',' ORDER BY attname::text COLLATE "C") INTO got FROM pg_attribute
  WHERE attrelid = tbl AND attnum > 0 AND has_column_privilege('spa_app', tbl, attnum, 'UPDATE');
 IF got IS DISTINCT FROM 'applied_at,customer_id,filled_fields,found_global_id,found_name,found_uid,hint_customer_id,kept_fields,lookup_at,lookup_attempts,matched_by,outcome,reason,updated_at,warning' THEN
  RAISE EXCEPTION 'spa_app may update %', got;
 END IF;
 FOREACH role_name IN ARRAY ARRAY['spa_platform', 'spa_gateway', 'spa_relay'] LOOP
  IF has_table_privilege(role_name, tbl, 'SELECT') OR has_any_column_privilege(role_name, tbl, 'SELECT,INSERT,UPDATE') THEN
   RAISE EXCEPTION '% has a privilege on %', role_name, tbl;
  END IF;
 END LOOP;

 FOR n IN 1..2 LOOP
  PERFORM set_config('app.tenant_id', CASE n WHEN 1 THEN a ELSE b END::text, true);
  INSERT INTO public.tenants (id, tenant_id, slug, name) VALUES
   (CASE n WHEN 1 THEN a ELSE b END, CASE n WHEN 1 THEN a ELSE b END,
    's-' || replace(CASE n WHEN 1 THEN a ELSE b END::text, '-', ''), 'CIR');
  INSERT INTO public.users (id, tenant_id, email, full_name) VALUES
   (CASE n WHEN 1 THEN ua ELSE ub END, CASE n WHEN 1 THEN a ELSE b END, 'cir' || n || '@example.test', 'CIR');
  INSERT INTO public.customers (id, tenant_id, source) VALUES
   (CASE n WHEN 1 THEN ca ELSE cb END, CASE n WHEN 1 THEN a ELSE b END, 'manual');
  INSERT INTO public.customer_imports (id, tenant_id, created_by, kind, file_key, file_bytes, row_count,
    branch_ids, preview_valid, preview_duplicate, preview_invalid, file_expires_at)
   VALUES (CASE n WHEN 1 THEN ia ELSE ib END, CASE n WHEN 1 THEN a ELSE b END,
    CASE n WHEN 1 THEN ua ELSE ub END, 'match',
    'tenants/' || CASE n WHEN 1 THEN a ELSE b END || '/imports/x.xlsx', 1, 1, '{}', 0, 0, 0, now() + interval '1 hour');
 END LOOP;

 PERFORM set_config('app.tenant_id', a::text, true);
 EXECUTE format(ins, a, ia, 2, 'matched', 'code_name', NULL, ca, NULL, '{phone}', now());
 EXECUTE format(ins, a, ia, 3, 'unmatched', NULL, 'name_only', NULL, ca, '{}', NULL);
 PERFORM public.cir_expect(format(ins, a, ia, 2, 'unmatched', NULL, 'not_found', NULL, NULL, '{}', NULL), '23505');
 PERFORM public.cir_expect(format(ins, a, ia, 4, 'matched', 'code_name', NULL, NULL, NULL, '{}', NULL), '23514');
 PERFORM public.cir_expect(format(ins, a, ia, 4, 'matched', 'code_name', 'changed', ca, NULL, '{}', NULL), '23514');
 PERFORM public.cir_expect(format(ins, a, ia, 4, 'unmatched', NULL, NULL, NULL, NULL, '{}', NULL), '23514');
 PERFORM public.cir_expect(format(ins, a, ia, 4, 'unmatched', NULL, 'other', NULL, NULL, '{}', NULL), '23514');
 PERFORM public.cir_expect(format(ins, a, ia, 4, 'unmatched', NULL, 'not_found', NULL, NULL, '{}', now()), '23514');
 PERFORM public.cir_expect(format(ins, a, ia, 4, 'matched', 'code_name', NULL, ca, NULL, '{nickname}', NULL), '23514');
 PERFORM public.cir_expect(format(ins, a, ia, 1, 'unmatched', NULL, 'not_found', NULL, NULL, '{}', NULL), '23514');
 -- Migration 0145: what Zalo answered is kept only while a person decides, and needs its uid.
 EXECUTE format(ins, a, ia, 5, 'unmatched', NULL, 'needs_review', NULL, NULL, '{}', NULL);
 -- Who shares the name: two to ten ids, written with the row and never changed.
 FOREACH got IN ARRAY ARRAY['ARRAY[gen_random_uuid()]', 'ARRAY[gen_random_uuid(), NULL]'] LOOP
  PERFORM public.cir_expect(format('INSERT INTO public.customer_import_rows (tenant_id, import_id, row_number, outcome, reason, candidate_ids) VALUES (%L, %L, 6, ''unmatched'', ''name_many'', %s)', a, ia, got), '23514');
 END LOOP;
 EXECUTE format('UPDATE public.customer_import_rows SET found_uid = ''u'', found_name = ''n'' WHERE import_id = %L AND row_number = 5', ia);
 PERFORM public.cir_expect(format('UPDATE public.customer_import_rows SET reason = ''lookup_failed'' WHERE import_id = %L AND row_number = 5', ia), '23514');
 PERFORM public.cir_expect(format('UPDATE public.customer_import_rows SET found_uid = NULL WHERE import_id = %L AND row_number = 5', ia), '23514');
 -- A list feeds a segment with an account and a lookup state, or none of them; its file may live longer.
 PERFORM public.cir_expect(format('UPDATE public.customer_imports SET lookup_status = ''running'' WHERE id = %L', ia), '23514');
 PERFORM public.cir_expect(format('UPDATE public.customer_imports SET file_expires_at = created_at + interval ''169 hours'' WHERE id = %L', ia), '23514');
 -- Another tenant's import, customer or row.
 PERFORM public.cir_expect(format(ins, a, ib, 4, 'unmatched', NULL, 'not_found', NULL, NULL, '{}', NULL), '23503');
 PERFORM public.cir_expect(format(ins, a, ia, 4, 'matched', 'code_name', NULL, cb, NULL, '{}', NULL), '23503');
 PERFORM public.cir_expect(format(ins, a, ia, 4, 'unmatched', NULL, 'name_only', NULL, cb, '{}', NULL), '23503');
 PERFORM public.cir_expect(format(ins, b, ib, 4, 'unmatched', NULL, 'not_found', NULL, NULL, '{}', NULL), '42501');
 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO n FROM public.customer_import_rows;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B sees % rows of tenant A', n; END IF;
 BEGIN
  EXECUTE 'TRUNCATE public.customer_import_rows';
  RAISE EXCEPTION 'TRUNCATE succeeded';
 EXCEPTION WHEN OTHERS THEN
  IF SQLERRM = 'TRUNCATE succeeded' THEN RAISE; END IF;
 END;
END $suite$;
ROLLBACK;
