-- S6-02a, migration 0066: exact catalog and owner-side data contract of opt_outs and
-- opt_out_events (erd.md sections 2.3 and 16); always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 cust uuid := gen_random_uuid(); cust2 uuid := gen_random_uuid(); custb uuid := gen_random_uuid();
 msg uuid := gen_random_uuid();
 tbl regclass; got text; expected text; n int; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.opt_outs'::regclass,'public.opt_out_events'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 FOREACH tbl IN ARRAY tables LOOP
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
  expected := CASE tbl WHEN 'public.opt_outs'::regclass THEN 'spa_app:INSERT,spa_app:SELECT' ELSE 'spa_app:SELECT' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;
  IF has_table_privilege('spa_app', tbl, 'UPDATE') OR has_table_privilege('spa_app', tbl, 'DELETE')
   OR has_table_privilege('spa_app', tbl, 'TRUNCATE')
   THEN RAISE EXCEPTION '%: spa_app has table UPDATE/DELETE/TRUNCATE', tbl; END IF;
  IF tbl = 'public.opt_out_events'::regclass AND has_any_column_privilege('spa_app', tbl, 'UPDATE')
   THEN RAISE EXCEPTION '%: spa_app can update history', tbl; END IF;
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
  expected := CASE tbl WHEN 'public.opt_outs'::regclass THEN 'no_truncate:refuse_truncate()' ELSE 'append_only:refuse_update_delete(),no_truncate:refuse_truncate()' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: triggers are %', tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
  expected := CASE tbl WHEN 'public.opt_outs'::regclass THEN 'tenant_id,customer_id,status,source,source_message_id,source_message_sent_at,changed_by,changed_at,created_at,updated_at' ELSE 'id,tenant_id,customer_id,action,source,reason_code,actor_user_id,source_message_id,source_message_sent_at,created_at' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: columns are %', tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
  expected := CASE tbl WHEN 'public.opt_outs'::regclass THEN 'opt_outs_changed_by_fk,opt_outs_customer_fk,opt_outs_keyword_message,opt_outs_message_pair,opt_outs_pkey,opt_outs_source,opt_outs_staff_actor,opt_outs_status' ELSE 'opt_out_events_action,opt_out_events_actor,opt_out_events_actor_fk,opt_out_events_customer_fk,opt_out_events_message_pair,opt_out_events_message_source,opt_out_events_pkey,opt_out_events_reason_code,opt_out_events_reason_source,opt_out_events_source,opt_out_events_tenant_id_id_key' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: constraints are %', tbl, got; END IF;
  -- Every foreign key is tenant-leading and ON DELETE RESTRICT.
  SELECT count(*) INTO n FROM pg_constraint
   WHERE conrelid = tbl AND contype = 'f' AND (confdeltype <> 'r' OR conkey[1] <> (SELECT attnum FROM pg_attribute WHERE attrelid = tbl AND attname = 'tenant_id'));
  IF n <> 0 THEN RAISE EXCEPTION '%: % foreign keys are not tenant-leading RESTRICT', tbl, n; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END
     || ':' || acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
     FROM pg_attribute col, aclexplode(col.attacl) acl WHERE col.attrelid = tbl) grants;
  expected := CASE tbl WHEN 'public.opt_outs'::regclass THEN 'changed_at:spa_app:UPDATE,changed_by:spa_app:UPDATE,source:spa_app:UPDATE,source_message_id:spa_app:UPDATE,source_message_sent_at:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE' ELSE 'action:spa_app:INSERT,actor_user_id:spa_app:INSERT,customer_id:spa_app:INSERT,id:spa_app:INSERT,reason_code:spa_app:INSERT,source:spa_app:INSERT,source_message_id:spa_app:INSERT,source_message_sent_at:spa_app:INSERT,tenant_id:spa_app:INSERT' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: column ACL is %', tbl, got; END IF;
 END LOOP;

 got := pg_get_indexdef('public.opt_outs_changed_by_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX opt_outs_changed_by_idx ON public.opt_outs USING btree (tenant_id, changed_by) WHERE (changed_by IS NOT NULL)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.opt_out_events_message_key'::regclass);
 IF got IS DISTINCT FROM 'CREATE UNIQUE INDEX opt_out_events_message_key ON public.opt_out_events USING btree (tenant_id, source_message_id) WHERE (source_message_id IS NOT NULL)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.opt_out_events_customer_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX opt_out_events_customer_idx ON public.opt_out_events USING btree (tenant_id, customer_id, created_at, id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.opt_out_events_actor_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX opt_out_events_actor_idx ON public.opt_out_events USING btree (tenant_id, actor_user_id) WHERE (actor_user_id IS NOT NULL)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 SELECT string_agg(c.relname || '.' || a.attname || '=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '-'), ',' ORDER BY c.relname, a.attname) INTO got
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = ANY(tables) AND a.attname IN ('created_at', 'updated_at', 'changed_at');
 IF got IS DISTINCT FROM 'opt_out_events.created_at=clock_timestamp(),opt_outs.changed_at=-,opt_outs.created_at=now(),opt_outs.updated_at=now()'
 THEN RAISE EXCEPTION 'timestamp defaults are %', got; END IF;

 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (custb,b,bb,'manual');
 INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (b,custb,'opted_out','staff',ub,now());
 INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (gen_random_uuid(),b,custb,'opted_out','staff','customer_request',ub);
 -- Same message id as tenant a uses below: the unique key is per tenant.
 INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,source_message_id,source_message_sent_at) VALUES (gen_random_uuid(),b,custb,'opted_out','customer_keyword','keyword',msg,now());
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (cust,a,ba,'manual'), (cust2,a,ba,'manual');

 -- RLS: tenant a sees none of tenant b's rows and cannot write them.
 FOREACH tbl IN ARRAY tables LOOP
  EXECUTE format('SELECT count(*) FROM %s', tbl) INTO n;
  IF n <> 0 THEN RAISE EXCEPTION '%: tenant a sees % rows of tenant b', tbl, n; END IF;
 END LOOP;
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (b,custb,'opted_in','staff',ub,now());
  RAISE EXCEPTION 'expected 42501: INSERT foreign tenant_id';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (gen_random_uuid(),b,custb,'opted_in','staff','customer_request',ub);
  RAISE EXCEPTION 'expected 42501: INSERT foreign tenant_id';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 UPDATE opt_outs SET status = 'opted_in' WHERE tenant_id = b;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant a updated % rows of tenant b', n; END IF;
 -- Without tenant context every read fails instead of returning nothing.
 PERFORM set_config('app.tenant_id', '', true);
 FOREACH tbl IN ARRAY tables LOOP
  BEGIN
   EXECUTE format('SELECT count(*) FROM %s', tbl) INTO n;
   RAISE EXCEPTION '%: read without tenant context returned % rows', tbl, n;
  EXCEPTION WHEN sqlstate '22P02' OR sqlstate '42704' THEN NULL; END;
 END LOOP;
 PERFORM set_config('app.tenant_id', a::text, true);

 -- Composite foreign keys: a customer or user of another tenant is refused.
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (a,custb,'opted_out','staff',ua,now());
  RAISE EXCEPTION 'expected 23503: opt_outs customer';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (a,cust,'opted_out','staff',ub,now());
  RAISE EXCEPTION 'expected 23503: opt_outs changed_by';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (gen_random_uuid(),a,custb,'opted_out','staff','customer_request',ua);
  RAISE EXCEPTION 'expected 23503: opt_out_events customer';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (gen_random_uuid(),a,cust,'opted_out','staff','customer_request',ub);
  RAISE EXCEPTION 'expected 23503: opt_out_events actor';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;

 -- opt_outs CHECKs.
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (a,cust,'unsubscribed','staff',ua,now());
  RAISE EXCEPTION 'expected 23514: opt_outs_status';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (a,cust,'opted_out','import',ua,now());
  RAISE EXCEPTION 'expected 23514: opt_outs_source';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (a,cust,'opted_out','customer_keyword',NULL,now());
  RAISE EXCEPTION 'expected 23514: opt_outs_keyword_message';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (a,cust,'opted_out','staff',NULL,now());
  RAISE EXCEPTION 'expected 23514: opt_outs_staff_actor';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,source_message_id,changed_by,changed_at) VALUES (a,cust,'opted_out','staff',gen_random_uuid(),ua,now());
  RAISE EXCEPTION 'expected 23514: opt_outs_message_pair (id only)';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,source_message_sent_at,changed_by,changed_at) VALUES (a,cust,'opted_out','staff',now(),ua,now());
  RAISE EXCEPTION 'expected 23514: opt_outs_message_pair (sent_at only)';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by) VALUES (a,cust,'opted_out','staff',ua);
  RAISE EXCEPTION 'expected 23502: changed_at has no default';
 EXCEPTION WHEN sqlstate '23502' THEN NULL; END;
 -- Boundaries: staff without a message; keyword with the full message pair and no user.
 INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (a,cust,'opted_out','staff',ua,now());
 INSERT INTO opt_outs (tenant_id,customer_id,status,source,source_message_id,source_message_sent_at,changed_at) VALUES (a,cust2,'opted_out','customer_keyword',msg,now(),now());

 -- Primary key: one row per profile; the upsert moves status and changed_at.
 BEGIN
  INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at) VALUES (a,cust,'opted_in','staff',ua,now());
  RAISE EXCEPTION 'expected 23505: opt_outs_pkey';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 INSERT INTO opt_outs (tenant_id,customer_id,status,source,changed_by,changed_at)
 VALUES (a,cust,'opted_in','staff',ua,'2030-01-01T00:00:00Z')
 ON CONFLICT (tenant_id, customer_id) DO UPDATE
 SET status = excluded.status, source = excluded.source, changed_by = excluded.changed_by,
  changed_at = excluded.changed_at, updated_at = now();
 SELECT status || '@' || to_char(changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') INTO got FROM opt_outs WHERE customer_id = cust;
 IF got IS DISTINCT FROM 'opted_in@2030-01-01' THEN RAISE EXCEPTION 'upsert left %', got; END IF;
 SELECT count(*) INTO n FROM opt_outs WHERE customer_id = cust;
 IF n <> 1 THEN RAISE EXCEPTION 'upsert left % rows', n; END IF;

 -- opt_out_events CHECKs.
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (gen_random_uuid(),a,cust,'paused','staff','customer_request',ua);
  RAISE EXCEPTION 'expected 23514: opt_out_events_action';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (gen_random_uuid(),a,cust,'opted_out','import','customer_request',ua);
  RAISE EXCEPTION 'expected 23514: opt_out_events_source';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (gen_random_uuid(),a,cust,'opted_out','staff','spam',ua);
  RAISE EXCEPTION 'expected 23514: opt_out_events_reason_code';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,source_message_id,source_message_sent_at) VALUES (gen_random_uuid(),a,cust,'opted_out','customer_keyword','customer_request',gen_random_uuid(),now());
  RAISE EXCEPTION 'expected 23514: opt_out_events_reason_source (keyword + customer_request)';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (gen_random_uuid(),a,cust,'opted_out','staff','keyword',ua);
  RAISE EXCEPTION 'expected 23514: opt_out_events_reason_source (staff + keyword)';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code) VALUES (gen_random_uuid(),a,cust,'opted_out','staff','customer_request');
  RAISE EXCEPTION 'expected 23514: opt_out_events_actor (staff without user)';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id,source_message_id,source_message_sent_at) VALUES (gen_random_uuid(),a,cust,'opted_out','customer_keyword','keyword',ua,gen_random_uuid(),now());
  RAISE EXCEPTION 'expected 23514: opt_out_events_actor (keyword with user)';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,source_message_id) VALUES (gen_random_uuid(),a,cust,'opted_out','customer_keyword','keyword',gen_random_uuid());
  RAISE EXCEPTION 'expected 23514: opt_out_events_message_pair';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code) VALUES (gen_random_uuid(),a,cust,'opted_out','customer_keyword','keyword');
  RAISE EXCEPTION 'expected 23514: opt_out_events_message_source (keyword without message)';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id,source_message_id,source_message_sent_at) VALUES (gen_random_uuid(),a,cust,'opted_out','staff','customer_request',ua,gen_random_uuid(),now());
  RAISE EXCEPTION 'expected 23514: opt_out_events_message_source (staff with message)';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 -- Boundaries: staff rows with the null message pair (several, both reasons); one keyword row.
 INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (gen_random_uuid(),a,cust,'opted_out','staff','customer_request',ua);
 INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,actor_user_id) VALUES (gen_random_uuid(),a,cust,'opted_in','staff','entered_by_mistake',ua);
 INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,source_message_id,source_message_sent_at) VALUES (gen_random_uuid(),a,cust2,'opted_out','customer_keyword','keyword',msg,now());
 -- One event per source message and tenant (keyword replay).
 BEGIN
  INSERT INTO opt_out_events (id,tenant_id,customer_id,action,source,reason_code,source_message_id,source_message_sent_at) VALUES (gen_random_uuid(),a,cust,'opted_out','customer_keyword','keyword',msg,now());
  RAISE EXCEPTION 'expected 23505: opt_out_events_message_key';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 SELECT count(*) INTO n FROM opt_out_events WHERE source_message_id IS NULL;
 IF n <> 2 THEN RAISE EXCEPTION 'expected 2 staff events, got %', n; END IF;

 -- Append-only history, even for the table owner; no TRUNCATE of either table.
 BEGIN
  UPDATE opt_out_events SET action = 'opted_in';
  RAISE EXCEPTION 'expected 42501: UPDATE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  DELETE FROM opt_out_events;
  RAISE EXCEPTION 'expected 42501: DELETE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  TRUNCATE opt_out_events;
  RAISE EXCEPTION 'expected 42501: TRUNCATE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  TRUNCATE opt_outs;
  RAISE EXCEPTION 'expected 42501: TRUNCATE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;

 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO n FROM opt_outs;
 IF n <> 1 THEN RAISE EXCEPTION 'opt_outs: FORCE RLS row count %', n; END IF;
 SELECT count(*) INTO n FROM opt_out_events;
 IF n <> 2 THEN RAISE EXCEPTION 'opt_out_events: FORCE RLS row count %', n; END IF;
 RAISE NOTICE 'S6-02a: exact catalog, column grants, constraints, composite FKs, unique source message, upsert, owner append-only/TRUNCATE guards and FORCE RLS verified';
END
$suite$;
ROLLBACK;
