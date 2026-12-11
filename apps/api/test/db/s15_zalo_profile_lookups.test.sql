-- S15-09a, migration 0096 (ADR 0003 M14/M16): owner-side catalog and constraint contract.
-- Runtime roles cannot be assumed by spa_migrator; real-role probes are in the companion .test.ts.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 aa uuid := gen_random_uuid(); ab uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); oa uuid := gen_random_uuid();
 cb uuid := gen_random_uuid(); ob uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid(); conflict uuid := gen_random_uuid();
 r record; tbl regclass; got text; state text; cname text; actor text; priv text; n int;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'profile suite must run as spa_migrator'; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('zalo_profile_lookups', 'tenant_id,channel_account_id,uid,status,attempts,next_attempt_at,last_error,created_at,updated_at',
   'attempts:spa_app:UPDATE,last_error:spa_app:UPDATE,next_attempt_at:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE'),
  ('customer_identity_conflicts', 'id,tenant_id,kind,customer_id,other_customer_id,channel_account_id,status,created_at,updated_at,resolved_at,resolved_by',
   'resolved_at:spa_app:UPDATE,resolved_by:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE')
 ) AS cases(name, columns, updates) LOOP
  tbl := format('public.%I', r.name)::regclass;
  SELECT count(*) INTO n FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
   AND pg_get_userbyid(relowner) = 'spa_migrator';
  IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', tbl; END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' || polroles::regrole[]::text
   || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';') INTO got
   FROM pg_policy WHERE polrelid = tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got
   FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
  IF got IS DISTINCT FROM r.columns THEN RAISE EXCEPTION '%: columns are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got FROM (
   SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) grants;
  IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got FROM (
   SELECT c.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_attribute c, aclexplode(c.attacl) x WHERE c.attrelid = tbl) grants;
  IF got IS DISTINCT FROM r.updates THEN RAISE EXCEPTION '%: column ACL is %', tbl, got; END IF;
  FOREACH actor IN ARRAY ARRAY['spa_gateway','spa_platform','spa_relay'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege(actor, tbl, priv) OR (priv IN ('SELECT','INSERT','UPDATE','REFERENCES')
     AND has_any_column_privilege(actor, tbl, priv)) THEN RAISE EXCEPTION '% has % on %', actor, priv, tbl; END IF;
   END LOOP;
  END LOOP;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('zalo_profile_lookups_due_idx', false, '%USING btree (tenant_id, next_attempt_at) WHERE (status = ''pending''::text)'),
  ('customer_identity_conflicts_open_key', true, '%USING btree (tenant_id, kind, customer_id, other_customer_id) WHERE (status = ''open''::text)'),
  ('customer_identity_conflicts_other_customer_idx', false, '%USING btree (tenant_id, other_customer_id)')
 ) AS cases(name, is_unique, pattern) LOOP
  SELECT pg_get_indexdef(indexrelid) INTO got FROM pg_index
   WHERE indexrelid = format('public.%I', r.name)::regclass AND indisunique = r.is_unique;
  IF got IS NULL OR got NOT LIKE r.pattern THEN RAISE EXCEPTION '%: index is %', r.name, got; END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES (a, ba, aa, ca, oa, ua), (b, bb, ab, cb, ob, ub))
  AS fixtures(tenant, branch, account, customer, other_customer, resolver) LOOP
  PERFORM set_config('app.tenant_id', r.tenant::text, true);
  INSERT INTO tenants (id, tenant_id, name, slug) VALUES (r.tenant, r.tenant, 'Profiles', 's-' || replace(r.tenant::text, '-', ''));
  INSERT INTO branches (id, tenant_id, name) VALUES (r.branch, r.tenant, 'Branch');
  INSERT INTO users (id, tenant_id, full_name, email) VALUES (r.resolver, r.tenant, 'Resolver', 'profile@example.test');
  INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES (r.account, r.tenant, r.branch, 'zalo_personal');
  INSERT INTO customers (id, tenant_id, primary_branch_id, source)
   VALUES (r.customer, r.tenant, r.branch, 'zalo'), (r.other_customer, r.tenant, r.branch, 'manual');
 END LOOP;
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO zalo_profile_lookups (tenant_id, channel_account_id, uid) VALUES (a, aa, 'uid-a');
 INSERT INTO customer_identity_conflicts (id, tenant_id, kind, customer_id, other_customer_id, channel_account_id)
  VALUES (conflict, a, 'phone', ca, oa, aa);
 FOR r IN SELECT * FROM (VALUES
  ('UPDATE zalo_profile_lookups SET status = ''bogus''', '23514', 'zalo_profile_lookups_status'),
  ('UPDATE zalo_profile_lookups SET uid = ''''', '23514', 'zalo_profile_lookups_uid_length'),
  ('UPDATE zalo_profile_lookups SET uid = repeat(''u'', 129)', '23514', 'zalo_profile_lookups_uid_length'),
  ('UPDATE zalo_profile_lookups SET last_error = ''Has Space''', '23514', 'zalo_profile_lookups_last_error'),
  ('UPDATE zalo_profile_lookups SET last_error = ''error1''', '23514', 'zalo_profile_lookups_last_error'),
  ('UPDATE zalo_profile_lookups SET last_error = repeat(''e'', 41)', '23514', 'zalo_profile_lookups_last_error'),
  ('UPDATE zalo_profile_lookups SET attempts = -1', '23514', 'zalo_profile_lookups_attempts'),
  ('UPDATE zalo_profile_lookups SET attempts = 1001', '23514', 'zalo_profile_lookups_attempts'),
  ('UPDATE customer_identity_conflicts SET kind = ''bogus''', '23514', 'customer_identity_conflicts_kind'),
  ('UPDATE customer_identity_conflicts SET status = ''bogus''', '23514', 'customer_identity_conflicts_status'),
  ('UPDATE customer_identity_conflicts SET customer_id = other_customer_id', '23514', 'customer_identity_conflicts_distinct'),
  ('UPDATE customer_identity_conflicts SET status = ''resolved''', '23514', 'customer_identity_conflicts_resolved_pair'),
  ('UPDATE customer_identity_conflicts SET resolved_at = now()', '23514', 'customer_identity_conflicts_resolved_pair'),
  (format('INSERT INTO zalo_profile_lookups (tenant_id, channel_account_id, uid) VALUES (%L, %L, ''uid-a'')', a, aa), '23505', 'zalo_profile_lookups_pkey'),
  (format('INSERT INTO customer_identity_conflicts (id, tenant_id, kind, customer_id, other_customer_id) VALUES (gen_random_uuid(), %L, ''phone'', %L, %L)', a, ca, oa), '23505', 'customer_identity_conflicts_open_key'),
  (format('UPDATE zalo_profile_lookups SET channel_account_id = %L', ab), '23503', 'zalo_profile_lookups_account_fk'),
  (format('UPDATE customer_identity_conflicts SET channel_account_id = %L', ab), '23503', 'customer_identity_conflicts_account_fk'),
  (format('UPDATE customer_identity_conflicts SET customer_id = %L', cb), '23503', 'customer_identity_conflicts_customer_fk'),
  (format('UPDATE customer_identity_conflicts SET other_customer_id = %L', ob), '23503', 'customer_identity_conflicts_other_customer_fk'),
  (format('UPDATE customer_identity_conflicts SET resolved_by = %L', ub), '23503', 'customer_identity_conflicts_resolved_by_fk')
 ) AS cases(statement, expected_state, expected_constraint) LOOP
  BEGIN
   EXECUTE r.statement;
   RAISE EXCEPTION 'expected % from %', r.expected_state, r.statement;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, cname = CONSTRAINT_NAME;
   IF state <> r.expected_state OR cname <> r.expected_constraint THEN
    RAISE EXCEPTION 'expected %/%, got %/%', r.expected_state, r.expected_constraint, state, cname;
   END IF;
  END;
 END LOOP;
 UPDATE customer_identity_conflicts SET status = 'resolved', resolved_at = now(), resolved_by = ua WHERE id = conflict;
 INSERT INTO customer_identity_conflicts (id, tenant_id, kind, customer_id, other_customer_id)
  VALUES (gen_random_uuid(), a, 'phone', ca, oa);
 SELECT count(*) INTO n FROM customer_identity_conflicts WHERE kind = 'phone' AND customer_id = ca AND other_customer_id = oa;
 IF n <> 2 THEN RAISE EXCEPTION 'resolved and open conflicts must coexist'; END IF;
END $suite$;
ROLLBACK;
