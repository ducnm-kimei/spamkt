-- S3-03a, migration 0044: profile, merge guards and identity grants; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); ca2 uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 k uuid := gen_random_uuid(); m uuid := gen_random_uuid(); child uuid := gen_random_uuid();
 x uuid := gen_random_uuid(); kb uuid := gen_random_uuid(); cv uuid := gen_random_uuid();
 xv uuid := gen_random_uuid(); grp uuid := gen_random_uuid(); mid uuid := gen_random_uuid();
 tbl regclass; got text; expected text; n int; role text; priv text; fn regprocedure;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 tbl := 'public.customer_merges'::regclass;
 IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
   AND pg_get_userbyid(relowner) = 'spa_migrator') THEN RAISE EXCEPTION 'merge owner/RLS differs'; END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
    || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
  expected := 'spa_app:SELECT';
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;

 SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
 WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'id,tenant_id,kept_customer_id,merged_customer_id,actor_user_id,moved,created_at,actor_kind'
 THEN RAISE EXCEPTION 'merge columns differ'; END IF;
 SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
 IF got IS DISTINCT FROM 'customer_merges_actor_fk,customer_merges_actor_kind,customer_merges_actor_kind_pair,customer_merges_distinct,customer_merges_kept_fk,customer_merges_merged_fk,customer_merges_merged_once,customer_merges_moved_object,customer_merges_pkey,customer_merges_tenant_id_id_key'
 THEN RAISE EXCEPTION 'merge constraints differ'; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got FROM
 (SELECT col.attname || ':' || CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END
 || ':' || acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END e
 FROM pg_attribute col, aclexplode(col.attacl) acl WHERE col.attrelid = tbl) grants;
 IF got IS DISTINCT FROM 'actor_kind:spa_app:INSERT,actor_user_id:spa_app:INSERT,id:spa_app:INSERT,kept_customer_id:spa_app:INSERT,merged_customer_id:spa_app:INSERT,moved:spa_app:INSERT,tenant_id:spa_app:INSERT'
 THEN RAISE EXCEPTION 'merge column grants differ'; END IF;
 FOREACH tbl IN ARRAY ARRAY['public.customers'::regclass, 'public.customer_identities'::regclass,
 'public.conversations'::regclass, 'public.customer_merges'::regclass] LOOP
  FOREACH role IN ARRAY ARRAY['spa_platform','spa_relay','spa_gateway'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege(role,tbl,priv) OR (priv IN ('SELECT','INSERT','UPDATE','REFERENCES') AND has_any_column_privilege(role,tbl,priv))
    THEN RAISE EXCEPTION 'unexpected role privilege'; END IF;
   END LOOP;
  END LOOP;
  SELECT string_agg(t.tgname || ':' || p.oid::regprocedure::text, ',' ORDER BY t.tgname COLLATE "C")
  INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid WHERE t.tgrelid=tbl AND NOT t.tgisinternal;
  expected := CASE tbl
   WHEN 'public.customers'::regclass THEN 'merge_guard:customers_merge_guard(),no_truncate:refuse_truncate()'
   WHEN 'public.customer_identities'::regclass THEN 'customer_follows_merge:customer_follows_merge(),delete_guard:customer_identities_delete_guard(),no_truncate:refuse_truncate()'
   WHEN 'public.conversations'::regclass THEN 'customer_follows_merge:customer_follows_merge(),no_truncate:refuse_truncate()'
   ELSE 'append_only:refuse_update_delete(),no_truncate:refuse_truncate()' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'trigger contract differs'; END IF;
 END LOOP;
 SELECT count(*) INTO n FROM pg_trigger WHERE NOT tgisinternal AND
 ((tgrelid='customers'::regclass AND tgname='merge_guard' AND pg_get_triggerdef(oid) LIKE '%BEFORE UPDATE OF merged_into_id, merged_at%') OR
 (tgrelid IN ('customer_identities'::regclass,'conversations'::regclass) AND tgname='customer_follows_merge' AND pg_get_triggerdef(oid) LIKE '%BEFORE UPDATE OF customer_id%') OR
 (tgrelid='customer_identities'::regclass AND tgname='delete_guard' AND pg_get_triggerdef(oid) LIKE '%BEFORE DELETE%FOR EACH ROW%'));
 IF n <> 4 THEN RAISE EXCEPTION 'trigger events differ'; END IF;
 FOREACH fn IN ARRAY ARRAY['public.customers_merge_guard()'::regprocedure,'public.customer_follows_merge()'::regprocedure,
 'public.customer_identities_delete_guard()'::regprocedure,'public.customer_name_fold(text)'::regprocedure] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=fn AND NOT prosecdef AND pg_get_userbyid(proowner)='spa_migrator')
  THEN RAISE EXCEPTION 'function owner/security differs'; END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) acl WHERE p.oid=fn AND acl.grantee=0 AND acl.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION 'PUBLIC function execution'; END IF;
  FOREACH role IN ARRAY ARRAY['spa_platform','spa_relay','spa_gateway'] LOOP
   IF has_function_privilege(role,fn,'EXECUTE') THEN RAISE EXCEPTION 'unexpected function execution'; END IF;
  END LOOP;
  IF fn = 'public.customer_name_fold(text)'::regprocedure THEN
   IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=fn AND provolatile='i' AND proisstrict AND proparallel='s') OR NOT has_function_privilege('spa_app',fn,'EXECUTE')
   THEN RAISE EXCEPTION 'name function contract differs'; END IF;
  ELSE
   IF (SELECT proconfig FROM pg_proc WHERE oid=fn) IS DISTINCT FROM '{search_path=pg_catalog}'::text[] OR has_function_privilege('spa_app',fn,'EXECUTE')
   THEN RAISE EXCEPTION 'trigger function contract differs'; END IF;
  END IF;
 END LOOP;
 IF pg_get_indexdef('public.customers_recent_idx'::regclass) IS DISTINCT FROM 'CREATE INDEX customers_recent_idx ON public.customers USING btree (tenant_id, created_at DESC, id DESC) WHERE (merged_into_id IS NULL)' THEN RAISE EXCEPTION 'customers_recent_idx differs'; END IF;
 IF pg_get_indexdef('public.customers_branch_recent_idx'::regclass) IS DISTINCT FROM 'CREATE INDEX customers_branch_recent_idx ON public.customers USING btree (tenant_id, primary_branch_id, created_at DESC, id DESC) WHERE (merged_into_id IS NULL)' THEN RAISE EXCEPTION 'customers_branch_recent_idx differs'; END IF;
 IF pg_get_indexdef('public.customers_name_idx'::regclass) IS DISTINCT FROM 'CREATE INDEX customers_name_idx ON public.customers USING btree (tenant_id, name_fold text_pattern_ops) WHERE (merged_into_id IS NULL)' THEN RAISE EXCEPTION 'customers_name_idx differs'; END IF;
 IF pg_get_indexdef('public.customers_tier_idx'::regclass) IS DISTINCT FROM 'CREATE INDEX customers_tier_idx ON public.customers USING btree (tenant_id, tier) WHERE (merged_into_id IS NULL)' THEN RAISE EXCEPTION 'customers_tier_idx differs'; END IF;
 IF pg_get_indexdef('public.customers_stage_idx'::regclass) IS DISTINCT FROM 'CREATE INDEX customers_stage_idx ON public.customers USING btree (tenant_id, stage) WHERE (merged_into_id IS NULL)' THEN RAISE EXCEPTION 'customers_stage_idx differs'; END IF;
 IF pg_get_indexdef('public.customers_merged_into_idx'::regclass) IS DISTINCT FROM 'CREATE INDEX customers_merged_into_idx ON public.customers USING btree (tenant_id, merged_into_id) WHERE (merged_into_id IS NOT NULL)' THEN RAISE EXCEPTION 'customers_merged_into_idx differs'; END IF;
 IF pg_get_indexdef('public.customer_identities_phone_tail_idx'::regclass) IS DISTINCT FROM 'CREATE INDEX customer_identities_phone_tail_idx ON public.customer_identities USING btree (tenant_id, phone_tail) WHERE (phone_tail IS NOT NULL)' THEN RAISE EXCEPTION 'customer_identities_phone_tail_idx differs'; END IF;
 IF pg_get_indexdef('public.customer_merges_kept_recent_idx'::regclass) IS DISTINCT FROM 'CREATE INDEX customer_merges_kept_recent_idx ON public.customer_merges USING btree (tenant_id, kept_customer_id, created_at DESC)' THEN RAISE EXCEPTION 'customer_merges_kept_recent_idx differs'; END IF;
 IF pg_get_indexdef('public.customer_identities_zalo_uid_key'::regclass) IS DISTINCT FROM 'CREATE UNIQUE INDEX customer_identities_zalo_uid_key ON public.customer_identities USING btree (tenant_id, channel_account_id, value) WHERE (kind = ''zalo_uid''::text)' THEN RAISE EXCEPTION 'customer_identities_zalo_uid_key differs'; END IF;
 IF pg_get_indexdef('public.customer_identities_phone_key'::regclass) IS DISTINCT FROM 'CREATE UNIQUE INDEX customer_identities_phone_key ON public.customer_identities USING btree (tenant_id, value_bidx) WHERE (kind = ''phone''::text)' THEN RAISE EXCEPTION 'customer_identities_phone_key differs'; END IF;
 -- Exact names are also checked by the S2 catalog suite; verify validated kinds and FK keys here.
 SELECT count(*) INTO n FROM pg_constraint WHERE conrelid='customers'::regclass AND convalidated AND contype='c'
 AND conname IN ('customers_full_name_length','customers_address_length','customers_gender','customers_tier',
 'customers_stage','customers_custom_fields_object','customers_custom_fields_size','customers_not_merged_into_self',
 'customers_merged_pair','customers_version_positive');
 IF n<>10 THEN RAISE EXCEPTION 'profile CHECK catalog differs'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid='customers'::regclass
 AND c.conname='customers_merged_into_fk' AND c.contype='f' AND c.convalidated
 AND c.confrelid='customers'::regclass AND c.confupdtype='a' AND c.confdeltype='a'
 AND (SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(c.conkey) WITH ORDINALITY u(num,ord)
 JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=u.num)=ARRAY['tenant_id','merged_into_id']
 AND (SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(c.confkey) WITH ORDINALITY u(num,ord)
 JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=u.num)=ARRAY['tenant_id','id'])
 THEN RAISE EXCEPTION 'merge tenant-leading FK differs'; END IF;
 -- Stored projections keep non-leakproof functions out of query predicates under RLS.
 -- Planner checks below use this non-bypass owner under FORCE RLS; spa_app functional checks stay in isolation.
 FOREACH tbl IN ARRAY ARRAY['customers'::regclass,'customer_identities'::regclass] LOOP
  expected := CASE tbl WHEN 'customers'::regclass THEN 'name_fold' ELSE 'phone_tail' END;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid=tbl AND a.attname=expected AND a.attgenerated='s' AND a.atttypid='text'::regtype
    AND position(CASE WHEN expected='name_fold' THEN 'customer_name_fold' ELSE '"right"' END
      IN pg_get_expr(d.adbin,d.adrelid))>0)
  THEN RAISE EXCEPTION 'stored search projection differs'; END IF;
  IF has_column_privilege('spa_app',tbl,expected,'UPDATE') THEN RAISE EXCEPTION 'generated search column is writable'; END IF;
 END LOOP;
 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='pg_catalog.right(text,integer)'::regprocedure AND provolatile='i')
 THEN RAISE EXCEPTION 'phone tail function must be immutable'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='customer_identities'::regclass AND attname='kind' AND atttypid='text'::regtype)
 THEN RAISE EXCEPTION 'phone kind must not require a mutable enum cast'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.customers_merge_guard()'::regprocedure
   AND prosrc ~ 'INTO parent[^;]+FOR SHARE' AND prosrc ~ 'INTO previous_target[^;]+FOR SHARE')
 THEN RAISE EXCEPTION 'merge guard must lock both target reads FOR SHARE'; END IF;
 IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='customers'::regclass
   AND conname='customers_custom_fields_size') NOT LIKE '%octet_length((custom_fields)::text)%16384%'
 THEN RAISE EXCEPTION 'custom field size must measure serialized UTF-8 bytes'; END IF;
 IF customer_name_fold('Nguyễn Thị Hồng') IS DISTINCT FROM 'nguyen thi hong'
 OR customer_name_fold('ĐẶNG Văn Đức') IS DISTINCT FROM 'dang van duc'
 OR customer_name_fold(normalize('Hồng', NFD)) IS DISTINCT FROM 'hong'
 OR customer_name_fold(NULL) IS NOT NULL
 THEN RAISE EXCEPTION 'Vietnamese name folding differs'; END IF;
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Merge B','s-'||replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'B');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'B','b@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (cb,b,bb,'zalo_personal');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (kb,b,bb,'manual');
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Merge A','s-'||replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'A');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'A','a@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (ca,a,ba,'zalo_personal'),(ca2,a,ba,'zalo_personal');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (k,a,ba,'manual'),(m,a,ba,'zalo'),(child,a,ba,'manual'),(x,a,ba,'manual');
 IF NOT EXISTS (SELECT 1 FROM customers WHERE id=k AND gender='unknown' AND tier='new' AND stage='consulting'
 AND custom_fields='{}'::jsonb AND version=1 AND merged_into_id IS NULL AND merged_at IS NULL)
 THEN RAISE EXCEPTION 'profile defaults differ'; END IF;
 BEGIN
  UPDATE customers SET gender='x' WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET tier='gold' WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET stage='lost' WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET full_name='' WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET full_name=repeat('x',201) WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET address=repeat('x',501) WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET custom_fields='[]'::jsonb WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET custom_fields=jsonb_build_object('k',(SELECT string_agg(md5(i::text),'') FROM generate_series(1,1000) i)) WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET version=0 WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET merged_into_id=id,merged_at=now() WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET merged_into_id=m WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
   UPDATE customers SET source='excel' WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET custom_fields=jsonb_build_object('k',repeat('é',8192)) WHERE id=x;
  RAISE EXCEPTION 'expected 23514 for serialized bytes';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 UPDATE customers SET full_name='Nguyễn Thị Hồng' WHERE id=k;
 IF (SELECT name_fold FROM customers WHERE id=k) IS DISTINCT FROM 'nguyen thi hong'
 THEN RAISE EXCEPTION 'stored name fold differs'; END IF;
 UPDATE customers SET display_name='Nguyễn Văn Tám',full_name='Lê Văn Tám' WHERE id=m;
 UPDATE customers SET full_name='XNguyễn Văn Tám' WHERE id=x;
 SELECT count(*), min(id::text) INTO n, got FROM customers
 WHERE tenant_id=a AND merged_into_id IS NULL
 AND name_fold ~>=~ 'nguyen' AND name_fold ~<~ 'nguyeo';
 IF n<>1 OR got IS DISTINCT FROM k::text THEN RAISE EXCEPTION 'prefix search result differs'; END IF;
 -- Display names remain searchable when full_name is absent.
 UPDATE customers SET display_name='Nguyễn Văn An' WHERE id=child;
 IF NOT EXISTS (SELECT 1 FROM customers WHERE tenant_id=a AND id=child AND merged_into_id IS NULL
   AND name_fold ~>=~ 'nguyen' AND name_fold ~<~ 'nguyeo')
 THEN RAISE EXCEPTION 'display name prefix fallback differs'; END IF;
 -- Word-anywhere search is a tenant-scoped filter: array @> cannot be a GIN qual under RLS.
 SELECT count(*), min(id::text) INTO n, got FROM customers
 WHERE tenant_id=a AND merged_into_id IS NULL
 AND (name_fold LIKE '% hong%' OR name_fold LIKE 'hong%');
 IF n<>1 OR got IS DISTINCT FROM k::text THEN RAISE EXCEPTION 'word search result differs'; END IF;
 UPDATE customers SET merged_into_id=m,merged_at=now() WHERE id=child;
 UPDATE customers SET merged_into_id=k,merged_at=now() WHERE id=m;
 UPDATE customers SET merged_into_id=k WHERE id=child;
 BEGIN
  UPDATE customers SET merged_into_id=m,merged_at=now() WHERE id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE customers SET merged_into_id=kb,merged_at=now() WHERE id=x;
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  UPDATE customers SET merged_into_id=gen_random_uuid(),merged_at=now() WHERE id=x;
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  UPDATE customers SET merged_into_id=NULL,merged_at=NULL WHERE id=m;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  UPDATE customers SET merged_at=merged_at+interval '1 second' WHERE id=m;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  UPDATE customers SET merged_into_id=x WHERE id=m;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 UPDATE customers SET display_name=display_name WHERE id=m;
 INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value) VALUES (gen_random_uuid(),a,m,'zalo_uid',ca,'same'),(gen_random_uuid(),a,x,'zalo_uid',ca,'other');
 INSERT INTO customer_identities (id,tenant_id,customer_id,kind,value,value_bidx) VALUES (gen_random_uuid(),a,m,'phone','+84900000001',decode(repeat('aa',32),'hex'));
 IF NOT EXISTS (SELECT 1 FROM customer_identities WHERE customer_id=m AND kind='phone' AND phone_tail='0001')
 OR EXISTS (SELECT 1 FROM customer_identities WHERE kind='zalo_uid' AND phone_tail IS NOT NULL)
 THEN RAISE EXCEPTION 'stored phone tail differs'; END IF;
 -- Isolate index usability from equal-cost plans on tiny fixtures. All DDL rolls back
 -- in this exception block, even when a plan assertion fails; the entire suite also rolls back.
 BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls))
  THEN RAISE EXCEPTION 'planner probe requires a non-bypass role'; END IF;
  DROP INDEX public.customers_stage_idx, public.customers_tier_idx,
   public.customers_recent_idx, public.customers_branch_recent_idx,
   public.customers_primary_branch_idx, public.customer_identities_customer_idx;
  SET LOCAL enable_seqscan = off;
  EXECUTE format('EXPLAIN (FORMAT JSON) SELECT id FROM customers WHERE tenant_id=%L::uuid AND merged_into_id IS NULL AND name_fold ~>=~ ''nguyen'' AND name_fold ~<~ ''nguyeo''',a) INTO got;
  IF got !~ '"Index Cond"[[:space:]]*:[[:space:]]*"[^"]*name_fold'
  THEN RAISE EXCEPTION 'name range must appear in Index Cond'; END IF;
  EXECUTE format('EXPLAIN (FORMAT JSON) SELECT id FROM customer_identities WHERE tenant_id=%L::uuid AND phone_tail IS NOT NULL AND phone_tail = ''0001''',a) INTO got;
  IF got !~ '"Index Cond"[[:space:]]*:[[:space:]]*"[^"]*phone_tail'
  THEN RAISE EXCEPTION 'phone tail must appear in Index Cond'; END IF;
  RAISE EXCEPTION USING ERRCODE = 'ZP001', MESSAGE = 'rollback planner-only index drops';
 EXCEPTION WHEN sqlstate 'ZP001' THEN NULL; END;
 FOREACH expected IN ARRAY ARRAY['customers_stage_idx','customers_tier_idx','customers_recent_idx',
  'customers_branch_recent_idx','customers_primary_branch_idx','customer_identities_customer_idx'] LOOP
  IF to_regclass('public.' || expected) IS NULL THEN RAISE EXCEPTION 'planner probe did not restore its indexes'; END IF;
 END LOOP;
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
 VALUES (cv,a,ca,ba,'user','m',m,now(),now()),(xv,a,ca,ba,'user','x',x,now(),now()),(grp,a,ca,ba,'group','g',NULL,now(),now());
 -- A late inbound thread must remain persistable for a merged customer (invariant 4).
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
 VALUES (gen_random_uuid(),a,ca2,ba,'user','late-inbound',m,now(),now());
 UPDATE customer_identities SET customer_id=k WHERE customer_id=m;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n<>2 THEN RAISE EXCEPTION 'identity move count differs'; END IF;
 UPDATE conversations SET customer_id=k WHERE id=cv;
 IF NOT FOUND THEN RAISE EXCEPTION 'conversation did not move'; END IF;
 BEGIN
  UPDATE customer_identities SET customer_id=k WHERE customer_id=x;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE conversations SET customer_id=k WHERE id=xv;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE conversations SET customer_id=k WHERE id=grp;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  DELETE FROM customer_identities WHERE kind='zalo_uid';
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value) VALUES (gen_random_uuid(),a,x,'zalo_uid',ca,'same');
  RAISE EXCEPTION 'expected 23505';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 DELETE FROM customer_identities WHERE kind='phone';
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n<>1 THEN RAISE EXCEPTION 'phone deletion count differs'; END IF;
 INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value) VALUES (gen_random_uuid(),a,x,'zalo_uid',ca2,'same');
 INSERT INTO customer_merges (id,tenant_id,kept_customer_id,merged_customer_id,actor_user_id,moved)
 VALUES (mid,a,k,m,ua,'{"identities":2,"conversations":1,"assignees":0,"tags":0,"merged_children":1}');
 BEGIN
  INSERT INTO customer_merges (id,tenant_id,kept_customer_id,merged_customer_id,actor_user_id,moved) VALUES (gen_random_uuid(),a,k,m,ua,'{}');
  RAISE EXCEPTION 'expected 23505';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 BEGIN
  INSERT INTO customer_merges (id,tenant_id,kept_customer_id,merged_customer_id,actor_user_id,moved) VALUES (gen_random_uuid(),a,x,x,ua,'{}');
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_merges (id,tenant_id,kept_customer_id,merged_customer_id,actor_user_id,moved) VALUES (gen_random_uuid(),a,k,x,ua,'[]');
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_merges (id,tenant_id,kept_customer_id,merged_customer_id,actor_user_id,moved) VALUES (gen_random_uuid(),a,k,x,NULL,'{}');
  RAISE EXCEPTION 'expected 23514 (customer_merges_actor_kind_pair)';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
  IF got IS DISTINCT FROM 'customer_merges_actor_kind_pair' THEN RAISE EXCEPTION 'NULL actor hit %', got; END IF;
 END;
 BEGIN
  INSERT INTO customer_merges (id,tenant_id,kept_customer_id,merged_customer_id,actor_user_id,moved) VALUES (gen_random_uuid(),a,kb,x,ua,'{}');
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  UPDATE customer_merges SET moved=moved WHERE id=mid;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  DELETE FROM customer_merges WHERE id=mid;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  TRUNCATE customer_merges;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 PERFORM set_config('app.tenant_id', b::text, true);
 IF (SELECT count(*) FROM customer_merges)<>0 OR EXISTS (SELECT 1 FROM customers WHERE tenant_id=a)
 THEN RAISE EXCEPTION 'tenant isolation differs'; END IF;
END $suite$;
ROLLBACK;
