-- S15-14a, migration 0098 (ADR 0003 M13/M15): customer_global_ids, customers.provisional and system
-- merges in customer_merges. Owner-side catalog and constraint contract. spa_migrator cannot SET ROLE,
-- so runtime-role denials (42501) are asserted through has_*_privilege; FORCE RLS applies to the owner,
-- so the tenant policy is exercised directly. The backfill of pre-existing 'done' lookups cannot be seen
-- after migrate; migration.test.ts pins that statement.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 aa uuid := gen_random_uuid(); ab uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); oa uuid := gen_random_uuid(); xa uuid := gen_random_uuid();
 cb uuid := gen_random_uuid(); ob uuid := gen_random_uuid(); xb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 r record; tbl regclass := 'public.customer_global_ids'::regclass; got text; state text; cname text;
 actor text; priv text; n int; flag boolean;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'global id suite must run as spa_migrator'; END IF;

 -- Catalog: owner, ENABLE/FORCE RLS, policy, columns, ACLs, indexes, merge trigger.
 SELECT count(*) INTO n FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator';
 IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', tbl; END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' || polroles::regrole[]::text
  || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';') INTO got
  FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
 SELECT string_agg(attname, ',' ORDER BY attnum) INTO got
  FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'tenant_id,global_id,customer_id,source_channel_account_id,created_at,updated_at' THEN
  RAISE EXCEPTION '%: columns are %', tbl, got;
 END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got FROM (
  SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
  FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) grants;
 IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got FROM (
  SELECT c.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
  FROM pg_attribute c, aclexplode(c.attacl) x WHERE c.attrelid = tbl) grants;
 IF got IS DISTINCT FROM 'customer_id:spa_app:UPDATE,updated_at:spa_app:UPDATE' THEN
  RAISE EXCEPTION '%: column ACL is %', tbl, got;
 END IF;
 -- spa_app: no DELETE, no TRUNCATE, no UPDATE of global_id/source_channel_account_id (42501 at runtime).
 FOREACH priv IN ARRAY ARRAY['DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
  IF has_table_privilege('spa_app', tbl, priv) THEN RAISE EXCEPTION 'spa_app has % on %', priv, tbl; END IF;
 END LOOP;
 FOREACH got IN ARRAY ARRAY['tenant_id','global_id','source_channel_account_id','created_at'] LOOP
  IF has_column_privilege('spa_app', tbl, got, 'UPDATE') THEN RAISE EXCEPTION 'spa_app may UPDATE %.%', tbl, got; END IF;
 END LOOP;
 FOREACH actor IN ARRAY ARRAY['spa_gateway','spa_platform','spa_relay'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   IF has_table_privilege(actor, tbl, priv) OR (priv IN ('SELECT','INSERT','UPDATE','REFERENCES')
    AND has_any_column_privilege(actor, tbl, priv)) THEN RAISE EXCEPTION '% has % on %', actor, priv, tbl; END IF;
  END LOOP;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('customer_global_ids_pkey', true, '%USING btree (tenant_id, global_id)'),
  ('customer_global_ids_customer_idx', false, '%USING btree (tenant_id, customer_id)'),
  ('customer_global_ids_account_idx', false, '%USING btree (tenant_id, source_channel_account_id)')
 ) AS cases(name, is_unique, pattern) LOOP
  SELECT pg_get_indexdef(indexrelid) INTO got FROM pg_index
   WHERE indexrelid = format('public.%I', r.name)::regclass AND indisunique = r.is_unique;
  IF got IS NULL OR got NOT LIKE r.pattern THEN RAISE EXCEPTION '%: index is %', r.name, got; END IF;
 END LOOP;
 SELECT count(*) INTO n FROM pg_trigger
  WHERE tgrelid = tbl AND tgname = 'customer_follows_merge' AND NOT tgisinternal
   AND tgfoid = 'public.customer_follows_merge()'::regprocedure;
 IF n <> 1 THEN RAISE EXCEPTION '%: customer_follows_merge trigger missing', tbl; END IF;

 -- customers.provisional and customer_merges.actor_kind: shape and grants.
 SELECT format_type(atttypid, atttypmod) || ':' || attnotnull::text || ':' || pg_get_expr(d.adbin, d.adrelid) INTO got
  FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = 'public.customers'::regclass AND a.attname = 'provisional';
 IF got IS DISTINCT FROM 'boolean:true:false' THEN RAISE EXCEPTION 'customers.provisional is %', got; END IF;
 IF NOT has_column_privilege('spa_app', 'public.customers', 'provisional', 'UPDATE')
  OR NOT has_column_privilege('spa_app', 'public.customers', 'provisional', 'INSERT') THEN
  RAISE EXCEPTION 'spa_app must INSERT and UPDATE customers.provisional';
 END IF;
 SELECT format_type(atttypid, atttypmod) || ':' || attnotnull::text || ':' || pg_get_expr(d.adbin, d.adrelid) INTO got
  FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = 'public.customer_merges'::regclass AND a.attname = 'actor_kind';
 IF got IS DISTINCT FROM 'text:true:''user''::text' THEN RAISE EXCEPTION 'customer_merges.actor_kind is %', got; END IF;
 SELECT attnotnull INTO flag FROM pg_attribute
  WHERE attrelid = 'public.customer_merges'::regclass AND attname = 'actor_user_id';
 IF flag THEN RAISE EXCEPTION 'customer_merges.actor_user_id must be nullable'; END IF;
 IF NOT has_column_privilege('spa_app', 'public.customer_merges', 'actor_kind', 'INSERT')
  OR has_column_privilege('spa_app', 'public.customer_merges', 'actor_kind', 'UPDATE') THEN
  RAISE EXCEPTION 'spa_app must INSERT, never UPDATE, customer_merges.actor_kind';
 END IF;

 -- Fixtures: two tenants, one account and three customers each.
 FOR r IN SELECT * FROM (VALUES (a, ba, aa, ca, oa, xa, ua), (b, bb, ab, cb, ob, xb, ub))
  AS fixtures(tenant, branch, account, customer, other_customer, third_customer, actor) LOOP
  PERFORM set_config('app.tenant_id', r.tenant::text, true);
  INSERT INTO tenants (id, tenant_id, name, slug) VALUES (r.tenant, r.tenant, 'Global ids', 'g-' || replace(r.tenant::text, '-', ''));
  INSERT INTO branches (id, tenant_id, name) VALUES (r.branch, r.tenant, 'Branch');
  INSERT INTO users (id, tenant_id, full_name, email) VALUES (r.actor, r.tenant, 'Actor', 'global-id@example.test');
  INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES (r.account, r.tenant, r.branch, 'zalo_personal');
  INSERT INTO customers (id, tenant_id, primary_branch_id, source)
   VALUES (r.customer, r.tenant, r.branch, 'zalo'), (r.other_customer, r.tenant, r.branch, 'manual'),
    (r.third_customer, r.tenant, r.branch, 'manual');
 END LOOP;

 -- Tenant A: the globalId lock.
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id)
  VALUES (a, 'g-shared_1', ca, aa), (a, repeat('g', 128), oa, aa);
 FOR r IN SELECT * FROM (VALUES
  (format('INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id) VALUES (%L, ''g-shared_1'', %L, %L)', a, oa, aa), '23505', 'customer_global_ids_pkey'),
  (format('INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id) VALUES (%L, ''g-fk-1'', %L, %L)', a, cb, aa), '23503', 'customer_global_ids_customer_fk'),
  (format('INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id) VALUES (%L, ''g-fk-2'', %L, %L)', a, ca, ab), '23503', 'customer_global_ids_account_fk'),
  (format('INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id) VALUES (%L, '''', %L, %L)', a, ca, aa), '23514', 'customer_global_ids_value'),
  (format('INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id) VALUES (%L, ''has space'', %L, %L)', a, ca, aa), '23514', 'customer_global_ids_value'),
  (format('INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id) VALUES (%L, repeat(''g'', 129), %L, %L)', a, ca, aa), '23514', 'customer_global_ids_value'),
  -- Policy WITH CHECK: a row for tenant B cannot be written from tenant A's context.
  (format('INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id) VALUES (%L, ''g-other'', %L, %L)', b, cb, ab), '42501', ''),
  -- customer_follows_merge: ca is not merged, so its globalId cannot move.
  (format('UPDATE customer_global_ids SET customer_id = %L WHERE global_id = ''g-shared_1''', oa), '23514', '')
 ) AS cases(statement, expected_state, expected_constraint) LOOP
  BEGIN
   EXECUTE r.statement;
   RAISE EXCEPTION 'expected % from %', r.expected_state, r.statement;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, cname = CONSTRAINT_NAME;
   IF state <> r.expected_state OR coalesce(cname, '') <> r.expected_constraint THEN
    RAISE EXCEPTION 'expected %/%, got %/% from %', r.expected_state, r.expected_constraint, state, cname, r.statement;
   END IF;
  END;
 END LOOP;

 -- The same globalId is independent per tenant; tenant B sees only its own row.
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id)
  VALUES (b, 'g-shared_1', cb, ab);
 SELECT string_agg(tenant_id::text || ':' || global_id || ':' || customer_id::text, ',') INTO got FROM customer_global_ids;
 IF got IS DISTINCT FROM b::text || ':g-shared_1:' || cb::text THEN RAISE EXCEPTION 'tenant B reads %', got; END IF;
 -- Missing tenant context fails closed.
 PERFORM set_config('app.tenant_id', '', true);
 BEGIN
  PERFORM count(*) FROM customer_global_ids;
  RAISE EXCEPTION 'expected missing tenant id';
 EXCEPTION WHEN invalid_text_representation OR undefined_object THEN NULL;
 END;

 -- A merge moves the globalId only to the merge target.
 PERFORM set_config('app.tenant_id', a::text, true);
 UPDATE customers SET merged_into_id = oa, merged_at = now() WHERE id = ca;
 BEGIN
  UPDATE customer_global_ids SET customer_id = xa WHERE global_id = 'g-shared_1';
  RAISE EXCEPTION 'expected check_violation moving away from the merge target';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 UPDATE customer_global_ids SET customer_id = oa, updated_at = now() WHERE global_id = 'g-shared_1';
 SELECT count(*) INTO n FROM customer_global_ids WHERE customer_id = oa;
 IF n <> 2 THEN RAISE EXCEPTION 'the merge target must own both globalIds, got %', n; END IF;

 -- customer_merges: system merges carry no actor user; user merges always do.
 INSERT INTO customer_merges (id, tenant_id, kept_customer_id, merged_customer_id, actor_kind, actor_user_id, moved)
  VALUES (gen_random_uuid(), a, oa, ca, 'system', NULL, '{}');
 INSERT INTO customer_merges (id, tenant_id, kept_customer_id, merged_customer_id, actor_user_id, moved)
  VALUES (gen_random_uuid(), a, oa, xa, ua, '{}');
 SELECT string_agg(actor_kind || ':' || coalesce(actor_user_id::text, '-'), ',' ORDER BY actor_kind) INTO got
  FROM customer_merges WHERE kept_customer_id = oa;
 IF got IS DISTINCT FROM 'system:-,user:' || ua::text THEN RAISE EXCEPTION 'customer_merges rows are %', got; END IF;
 FOR r IN SELECT * FROM (VALUES
  (format('INSERT INTO customer_merges (id, tenant_id, kept_customer_id, merged_customer_id, actor_kind, actor_user_id, moved) VALUES (gen_random_uuid(), %L, %L, %L, ''system'', %L, ''{}'')', a, ca, oa, ua), 'customer_merges_actor_kind_pair'),
  (format('INSERT INTO customer_merges (id, tenant_id, kept_customer_id, merged_customer_id, actor_kind, actor_user_id, moved) VALUES (gen_random_uuid(), %L, %L, %L, ''user'', NULL, ''{}'')', a, ca, oa), 'customer_merges_actor_kind_pair'),
  (format('INSERT INTO customer_merges (id, tenant_id, kept_customer_id, merged_customer_id, actor_kind, actor_user_id, moved) VALUES (gen_random_uuid(), %L, %L, %L, ''bogus'', %L, ''{}'')', a, ca, oa, ua), 'customer_merges_actor_kind')
 ) AS cases(statement, expected_constraint) LOOP
  BEGIN
   EXECUTE r.statement;
   RAISE EXCEPTION 'expected 23514 from %', r.statement;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, cname = CONSTRAINT_NAME;
   IF state <> '23514' OR cname <> r.expected_constraint THEN
    RAISE EXCEPTION 'expected 23514/%, got %/%', r.expected_constraint, state, cname;
   END IF;
  END;
 END LOOP;

 -- customers.provisional: new customers default to false; the flag can be set.
 SELECT bool_or(provisional) INTO flag FROM customers;
 IF flag THEN RAISE EXCEPTION 'new customers must not be provisional'; END IF;
 UPDATE customers SET provisional = true WHERE id = xa;
 SELECT provisional INTO flag FROM customers WHERE id = xa;
 IF NOT flag THEN RAISE EXCEPTION 'customers.provisional did not update'; END IF;

 -- The backfill marker satisfies the 0096 last_error check.
 INSERT INTO zalo_profile_lookups (tenant_id, channel_account_id, uid, status, last_error)
  VALUES (a, aa, 'uid-backfill', 'failed', 'global_id_backfill');
END $suite$;
ROLLBACK;
