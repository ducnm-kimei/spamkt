-- S3-11a, migration 0050: exact catalog and owner-side data contract of customer_phone_claims;
-- always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 cust uuid := gen_random_uuid(); custb uuid := gen_random_uuid();
 bidx bytea := decode(repeat('ab', 32), 'hex');
 tbl constant regclass := 'public.customer_phone_claims'::regclass;
 got text; n int; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 SELECT count(*) INTO n FROM pg_class
  WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
   AND pg_get_userbyid(relowner) = 'spa_migrator';
 IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', tbl; END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
  polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
  INTO got FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
   || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
 IF got IS DISTINCT FROM 'spa_app:SELECT' THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT col.attname || ':' || CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END
    || ':' || acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_attribute col, aclexplode(col.attacl) acl WHERE col.attrelid = tbl) grants;
 IF got IS DISTINCT FROM 'created_by:spa_app:INSERT,customer_id:spa_app:INSERT,tenant_id:spa_app:INSERT,value_bidx:spa_app:INSERT'
 THEN RAISE EXCEPTION '%: column ACL is %', tbl, got; END IF;
 FOREACH priv IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
  IF has_table_privilege('spa_app', tbl, priv) OR (priv IN ('UPDATE', 'REFERENCES')
   AND has_any_column_privilege('spa_app', tbl, priv)) THEN
   RAISE EXCEPTION '%: spa_app has %', tbl, priv;
  END IF;
 END LOOP;
 IF has_column_privilege('spa_app', tbl, 'created_at', 'INSERT') THEN
  RAISE EXCEPTION '%: spa_app can INSERT created_at', tbl;
 END IF;
 FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_relay', 'spa_gateway'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
   IF has_table_privilege(role, tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
    AND has_any_column_privilege(role, tbl, priv)) THEN
    RAISE EXCEPTION '%: % has %', tbl, role, priv;
   END IF;
  END LOOP;
 END LOOP;
 SELECT string_agg(t.tgname || ':' || p.oid::regprocedure::text, ',' ORDER BY t.tgname COLLATE "C")
  INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE t.tgrelid = tbl AND NOT t.tgisinternal;
 IF got IS DISTINCT FROM 'append_only:refuse_update_delete(),no_truncate:refuse_truncate()'
 THEN RAISE EXCEPTION '%: triggers are %', tbl, got; END IF;
 SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull::text, ',' ORDER BY attnum)
  INTO got FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'tenant_id:uuid:true,customer_id:uuid:true,value_bidx:bytea:true,created_by:uuid:true,created_at:timestamp with time zone:true'
 THEN RAISE EXCEPTION '%: columns are %', tbl, got; END IF;
 SELECT string_agg(conname || '=' || pg_get_constraintdef(oid), ';' ORDER BY conname COLLATE "C")
  INTO got FROM pg_constraint WHERE conrelid = tbl;
 IF got IS DISTINCT FROM
  'customer_phone_claims_bidx_length=CHECK ((octet_length(value_bidx) = 32));'
  'customer_phone_claims_created_by_fk=FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id);'
  'customer_phone_claims_customer_fk=FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id);'
  'customer_phone_claims_pkey=PRIMARY KEY (tenant_id, customer_id, value_bidx)'
 THEN RAISE EXCEPTION '%: constraints are %', tbl, got; END IF;
 got := pg_get_indexdef('public.customer_phone_claims_bidx_idx'::regclass);
 IF got NOT LIKE 'CREATE INDEX %' OR got NOT LIKE '%USING btree (tenant_id, value_bidx)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 SELECT count(*) INTO n FROM pg_index WHERE indrelid = tbl;
 IF n <> 2 THEN RAISE EXCEPTION '%: % indexes (expected pkey + bidx)', tbl, n; END IF;

 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (custb,b,bb,'manual');
 INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by) VALUES (b,custb,bidx,ub);
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (cust,a,ba,'manual');
 INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by) VALUES (a,cust,bidx,ua);
 IF (SELECT created_at FROM customer_phone_claims WHERE customer_id = cust) IS NULL THEN
  RAISE EXCEPTION 'created_at not server-stamped';
 END IF;
 BEGIN
  INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by) VALUES (a,cust,bidx,ua);
  RAISE EXCEPTION 'expected 23505';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by) VALUES (a,cust,bidx,ua) ON CONFLICT DO NOTHING;
 BEGIN
  INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by) VALUES (a,cust,decode(repeat('ab', 31), 'hex'),ua);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by) VALUES (a,cust,decode(repeat('ab', 33), 'hex'),ua);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by) VALUES (a,custb,decode(repeat('cd', 32), 'hex'),ua);
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO customer_phone_claims (tenant_id,customer_id,value_bidx,created_by) VALUES (a,cust,decode(repeat('cd', 32), 'hex'),ub);
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 -- The owner is also refused by the triggers (append-only for every role).
 BEGIN
  UPDATE customer_phone_claims SET created_by = created_by WHERE customer_id = cust;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  DELETE FROM customer_phone_claims WHERE customer_id = cust;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  TRUNCATE customer_phone_claims;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 SELECT count(*) INTO n FROM customer_phone_claims;
 IF n <> 1 THEN RAISE EXCEPTION 'FORCE RLS row count in A %', n; END IF;
 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO n FROM customer_phone_claims;
 IF n <> 1 THEN RAISE EXCEPTION 'FORCE RLS row count in B %', n; END IF;
END
$suite$;
ROLLBACK;
