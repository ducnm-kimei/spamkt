-- S3-02a, migration 0042: exact catalog and owner-side data contract; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 cust uuid := gen_random_uuid(); custb uuid := gen_random_uuid();
 cv uuid := gen_random_uuid(); cvb uuid := gen_random_uuid(); grp uuid := gen_random_uuid();
 tbl regclass; got text; expected text; n int; role text; priv text; statement text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.customer_assignee_events'::regclass, 'public.conversation_response_events'::regclass];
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
  expected := 'spa_app:SELECT';
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;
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
  IF got IS DISTINCT FROM 'append_only:refuse_update_delete(),no_truncate:refuse_truncate()' THEN RAISE EXCEPTION '%: triggers are %', tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
  expected := CASE tbl
   WHEN 'public.customer_assignee_events'::regclass THEN 'id,tenant_id,customer_id,user_id,kind,action,source,actor_user_id,conversation_id,created_at'
   ELSE 'id,tenant_id,conversation_id,branch_id,inbound_at,responded_at,responder_user_id,origin,response_seconds,created_at' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: columns are %', tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
  expected := CASE tbl
   WHEN 'public.customer_assignee_events'::regclass THEN 'customer_assignee_events_action,customer_assignee_events_actor_fk,customer_assignee_events_conversation_fk,customer_assignee_events_customer_fk,customer_assignee_events_kind,customer_assignee_events_manager_has_actor,customer_assignee_events_pkey,customer_assignee_events_source,customer_assignee_events_tenant_id_id_key,customer_assignee_events_user_fk'
   ELSE 'conversation_response_events_conversation_fk,conversation_response_events_inbound_key,conversation_response_events_origin,conversation_response_events_pkey,conversation_response_events_responded_after_inbound,conversation_response_events_responder_fk,conversation_response_events_responder_staff_only,conversation_response_events_response_seconds_nonnegative,conversation_response_events_tenant_id_id_key' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: constraints are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END
     || ':' || acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
     FROM pg_attribute col, aclexplode(col.attacl) acl WHERE col.attrelid = tbl) grants;
  expected := CASE tbl
   WHEN 'public.customer_assignee_events'::regclass THEN 'action:spa_app:INSERT,actor_user_id:spa_app:INSERT,conversation_id:spa_app:INSERT,customer_id:spa_app:INSERT,id:spa_app:INSERT,kind:spa_app:INSERT,source:spa_app:INSERT,tenant_id:spa_app:INSERT,user_id:spa_app:INSERT'
   ELSE 'branch_id:spa_app:INSERT,conversation_id:spa_app:INSERT,id:spa_app:INSERT,inbound_at:spa_app:INSERT,origin:spa_app:INSERT,responded_at:spa_app:INSERT,responder_user_id:spa_app:INSERT,response_seconds:spa_app:INSERT,tenant_id:spa_app:INSERT' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: column ACL is %', tbl, got; END IF;
 END LOOP;

 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.refuse_update_delete()'::regprocedure
   AND NOT prosecdef AND proconfig = '{search_path=pg_catalog}'::text[]
   AND pg_get_userbyid(proowner) = 'spa_migrator'
   AND NOT EXISTS (SELECT 1 FROM aclexplode(COALESCE(proacl, acldefault('f', proowner))) acl
     WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'))
 THEN RAISE EXCEPTION 'refuse_update_delete function contract differs'; END IF;
 SELECT string_agg(pg_get_userbyid(acl.grantee) || ':' || acl.privilege_type, ',' ORDER BY
   (pg_get_userbyid(acl.grantee) || ':' || acl.privilege_type) COLLATE "C")
 INTO got FROM pg_class c, aclexplode(c.relacl) acl
 WHERE c.oid = 'public.customer_assignees'::regclass AND acl.grantee <> c.relowner;
 IF got IS DISTINCT FROM 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT'
 THEN RAISE EXCEPTION 'assignee table ACL is %', got; END IF;
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.customer_assignees'::regclass AND attacl IS NOT NULL)
 THEN RAISE EXCEPTION 'assignee column ACL must be empty'; END IF;
 SELECT count(*) INTO n FROM pg_attribute WHERE attrelid = 'public.conversations'::regclass
  AND attname IN ('awaiting_reply_since','sla_notified_since') AND atttypid = 'timestamptz'::regtype
  AND NOT attnotnull AND has_column_privilege('spa_app', attrelid, attname, 'UPDATE');
 IF n <> 2 THEN RAISE EXCEPTION 'SLA columns or UPDATE grants differ'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.conversations'::regclass
   AND conname = 'conversations_awaiting_user_only' AND contype = 'c')
 THEN RAISE EXCEPTION 'missing user-only SLA CHECK'; END IF;
 IF pg_get_indexdef('public.conversations_branch_key'::regclass) IS DISTINCT FROM
  'CREATE UNIQUE INDEX conversations_branch_key ON public.conversations USING btree (tenant_id, id, branch_id)'
 THEN RAISE EXCEPTION 'conversation branch key differs'; END IF;
 IF pg_get_indexdef('public.conversations_awaiting_idx'::regclass) IS DISTINCT FROM
  'CREATE INDEX conversations_awaiting_idx ON public.conversations USING btree (tenant_id, branch_id, awaiting_reply_since) WHERE (awaiting_reply_since IS NOT NULL)'
 THEN RAISE EXCEPTION 'conversation awaiting index differs'; END IF;

 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'SLA B','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'B');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'B','b@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (cb,b,bb,'zalo_personal');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (custb,b,bb,'zalo');
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
 VALUES (cvb,b,cb,bb,'user','b',custb,now(),now());
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'SLA A','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'A'),(ba2,a,'A2');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'A','a@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (ca,a,ba,'zalo_personal');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (cust,a,ba,'zalo');
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
 VALUES (cv,a,ca,ba,'user','a',cust,now(),now()),(grp,a,ca,ba,'group','g',NULL,now(),now());
 INSERT INTO customer_assignee_events (id,tenant_id,customer_id,user_id,kind,action,source,actor_user_id,conversation_id)
 VALUES (gen_random_uuid(),a,cust,ua,'sale','assigned','manager',ua,cv);
 INSERT INTO conversation_response_events (id,tenant_id,conversation_id,branch_id,inbound_at,responded_at,responder_user_id,origin,response_seconds)
 VALUES (gen_random_uuid(),a,cv,ba,now(),now(),ua,'staff',0);
 FOREACH tbl IN ARRAY tables LOOP
  FOREACH statement IN ARRAY ARRAY[
   format('UPDATE %s SET id = id', tbl), format('DELETE FROM %s', tbl), format('TRUNCATE %s', tbl)
  ] LOOP
   BEGIN
    EXECUTE statement;
    RAISE EXCEPTION 'expected 42501 for %', statement;
   EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
  END LOOP;
 END LOOP;
 BEGIN
  INSERT INTO customer_assignee_events (id,tenant_id,customer_id,user_id,kind,action,source,actor_user_id,conversation_id) VALUES (gen_random_uuid(),a,cust,ua,'sale','assigned','manager',NULL,cv);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_assignee_events (id,tenant_id,customer_id,user_id,kind,action,source,actor_user_id,conversation_id) VALUES (gen_random_uuid(),a,cust,ua,'invalid','assigned','system',NULL,cv);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_assignee_events (id,tenant_id,customer_id,user_id,kind,action,source,actor_user_id,conversation_id) VALUES (gen_random_uuid(),a,cust,ua,'sale','invalid','system',NULL,cv);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_assignee_events (id,tenant_id,customer_id,user_id,kind,action,source,actor_user_id,conversation_id) VALUES (gen_random_uuid(),a,cust,ua,'sale','assigned','invalid',NULL,cv);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_assignee_events (id,tenant_id,customer_id,user_id,kind,action,source,actor_user_id,conversation_id) VALUES (gen_random_uuid(),a,custb,ua,'sale','assigned','system',NULL,cv);
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO customer_assignee_events (id,tenant_id,customer_id,user_id,kind,action,source,actor_user_id,conversation_id) VALUES (gen_random_uuid(),a,cust,ua,'sale','assigned','system',NULL,cvb);
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO conversation_response_events (id,tenant_id,conversation_id,branch_id,inbound_at,responded_at,responder_user_id,origin,response_seconds) VALUES (gen_random_uuid(),a,cv,ba,now() + interval '1 day',now(),ua,'staff',0);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO conversation_response_events (id,tenant_id,conversation_id,branch_id,inbound_at,responded_at,responder_user_id,origin,response_seconds) VALUES (gen_random_uuid(),a,cv,ba,now() + interval '-1 day',now(),ua,'other_device',0);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO conversation_response_events (id,tenant_id,conversation_id,branch_id,inbound_at,responded_at,responder_user_id,origin,response_seconds) VALUES (gen_random_uuid(),a,cv,ba,now() + interval '-1 day',now(),ua,'staff',-1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO conversation_response_events (id,tenant_id,conversation_id,branch_id,inbound_at,responded_at,responder_user_id,origin,response_seconds) VALUES (gen_random_uuid(),a,cv,ba,now() + interval '-1 day',now(),ua,'invalid',0);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO conversation_response_events (id,tenant_id,conversation_id,branch_id,inbound_at,responded_at,responder_user_id,origin,response_seconds) VALUES (gen_random_uuid(),a,cv,ba2,now() + interval '-1 day',now(),ua,'staff',0);
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO conversation_response_events (id,tenant_id,conversation_id,branch_id,inbound_at,responded_at,responder_user_id,origin,response_seconds) VALUES (gen_random_uuid(),a,cvb,ba,now() + interval '-1 day',now(),ua,'staff',0);
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO conversation_response_events (id,tenant_id,conversation_id,branch_id,inbound_at,responded_at,responder_user_id,origin,response_seconds) VALUES (gen_random_uuid(),a,cv,ba,now() + interval '0',now(),ua,'staff',0);
  RAISE EXCEPTION 'expected 23505';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 BEGIN
  UPDATE conversations SET awaiting_reply_since = now() WHERE id = grp;
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;

 PERFORM set_config('app.tenant_id', b::text, true);
 FOREACH tbl IN ARRAY tables LOOP
  EXECUTE format('SELECT count(*) FROM %s', tbl) INTO n;
  IF n <> 0 THEN RAISE EXCEPTION '%: FORCE RLS leaked tenant A to B', tbl; END IF;
 END LOOP;
END
$suite$;
ROLLBACK;
