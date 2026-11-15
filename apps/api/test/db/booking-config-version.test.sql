-- S4-05b, migration 0059: optimistic-lock column "version" of services, resources and
-- branch_booking_settings (erd.md §14); run as spa_migrator, always rolled back. Full table
-- catalogs stay in booking-config.test.sql (0052) and booking-hours.test.sql (0053).
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); ba uuid := gen_random_uuid();
 svc uuid := gen_random_uuid(); res uuid := gen_random_uuid();
 tbl regclass; role text; priv text; got text; n int; code text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.services'::regclass, 'public.resources'::regclass,
  'public.branch_booking_settings'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 FOREACH tbl IN ARRAY tables LOOP
  -- Column: integer NOT NULL DEFAULT 1.
  SELECT count(*) INTO n FROM pg_attribute att
   LEFT JOIN pg_attrdef d ON d.adrelid = att.attrelid AND d.adnum = att.attnum
   WHERE att.attrelid = tbl AND att.attname = 'version' AND NOT att.attisdropped
    AND att.atttypid = 'integer'::regtype AND att.attnotnull
    AND pg_get_expr(d.adbin, d.adrelid) = '1';
  IF n <> 1 THEN RAISE EXCEPTION '%: version is not integer NOT NULL DEFAULT 1', tbl; END IF;
  -- CHECK <table>_version_positive.
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conrelid = tbl AND conname = (SELECT relname FROM pg_class WHERE oid = tbl) || '_version_positive';
  IF got IS DISTINCT FROM 'CHECK ((version >= 1))' THEN RAISE EXCEPTION '%: version CHECK is %', tbl, got; END IF;
  -- spa_app: UPDATE of version (SELECT and INSERT come from the table grant).
  IF NOT has_column_privilege('spa_app', tbl, 'version', 'UPDATE') THEN
   RAISE EXCEPTION '%: spa_app cannot UPDATE version', tbl;
  END IF;
  SELECT string_agg(x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END || ':' ||
    CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END, ',' ORDER BY x.grantee, x.privilege_type)
   INTO got FROM pg_attribute col, aclexplode(col.attacl) x
   WHERE col.attrelid = tbl AND col.attname = 'version';
  IF got IS DISTINCT FROM 'UPDATE:spa_app' THEN RAISE EXCEPTION '%: version column ACL is %', tbl, got; END IF;
  -- No right at all for the other runtime roles.
  FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_gateway', 'spa_relay'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege(role, tbl, priv) THEN RAISE EXCEPTION '%: % has %', tbl, role, priv; END IF;
   END LOOP;
   FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
    IF has_column_privilege(role, tbl, 'version', priv) OR has_any_column_privilege(role, tbl, priv) THEN
     RAISE EXCEPTION '%: % has column %', tbl, role, priv;
    END IF;
   END LOOP;
  END LOOP;
  -- Policies unchanged: only tenant_isolation, ENABLE + FORCE RLS.
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
  SELECT count(*) INTO n FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity;
  IF n <> 1 THEN RAISE EXCEPTION '%: ENABLE/FORCE RLS differs', tbl; END IF;
 END LOOP;

 -- ===== Data: new rows start at 1; version 0 is refused (23514) on INSERT and UPDATE.
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (svc,a,'Massage',60);
 INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (res,a,ba,'Room 1','room');
 INSERT INTO branch_booking_settings (tenant_id,branch_id) VALUES (a,ba);
 SELECT (SELECT version FROM services WHERE id = svc) + (SELECT version FROM resources WHERE id = res)
  + (SELECT version FROM branch_booking_settings WHERE branch_id = ba) INTO n;
 IF n <> 3 THEN RAISE EXCEPTION 'new rows do not start at version 1 (sum %)', n; END IF;
 UPDATE services SET version = version + 1 WHERE id = svc AND version = 1;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'optimistic UPDATE of services.version failed'; END IF;
 FOREACH got IN ARRAY ARRAY[
  format('INSERT INTO services (id,tenant_id,name,duration_minutes,version) VALUES (%L,%L,''X'',60,0)', gen_random_uuid(), a),
  format('INSERT INTO resources (id,tenant_id,branch_id,name,kind,version) VALUES (%L,%L,%L,''R2'',''bed'',0)', gen_random_uuid(), a, ba),
  format('UPDATE services SET version = 0 WHERE id = %L', svc),
  format('UPDATE resources SET version = 0 WHERE id = %L', res),
  format('UPDATE branch_booking_settings SET version = 0 WHERE branch_id = %L', ba)
 ] LOOP
  code := NULL;
  BEGIN
   EXECUTE got;
  EXCEPTION WHEN OTHERS THEN code := SQLSTATE;
  END;
  IF code IS DISTINCT FROM '23514' THEN RAISE EXCEPTION '% gave %, expected 23514', got, coalesce(code, 'success'); END IF;
 END LOOP;
END $suite$;
ROLLBACK;
