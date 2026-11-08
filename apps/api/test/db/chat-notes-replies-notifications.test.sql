-- S3-02b, migration 0043: exact catalog and owner-side data contract; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid(); bb2 uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ua2 uuid := gen_random_uuid(); ub uuid := gen_random_uuid(); ub2 uuid := gen_random_uuid();
 note uuid := gen_random_uuid(); noteb uuid := gen_random_uuid(); reply uuid := gen_random_uuid(); first_deleted timestamptz;
 ca uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 cust uuid := gen_random_uuid(); custb uuid := gen_random_uuid();
 cv uuid := gen_random_uuid(); cvb uuid := gen_random_uuid(); grp uuid := gen_random_uuid();
 tbl regclass; got text; expected text; n int; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.internal_notes'::regclass, 'public.internal_note_mentions'::regclass, 'public.quick_replies'::regclass, 'public.notifications'::regclass];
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
  expected := CASE tbl WHEN 'public.internal_notes'::regclass THEN 'spa_app:SELECT' WHEN 'public.internal_note_mentions'::regclass THEN 'spa_app:INSERT,spa_app:SELECT' ELSE 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT' END;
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
  expected := CASE tbl WHEN 'public.internal_notes'::regclass THEN 'body_final:refuse_column_change(),deleted_at_final:keep_once_set(),no_truncate:refuse_truncate()' WHEN 'public.quick_replies'::regclass THEN 'branch_final:refuse_column_change(),no_truncate:refuse_truncate()' ELSE 'no_truncate:refuse_truncate()' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: triggers are %', tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
  expected := CASE tbl
   WHEN 'public.internal_notes'::regclass THEN 'id,tenant_id,conversation_id,branch_id,author_user_id,body,deleted_at,created_at,updated_at'
   WHEN 'public.internal_note_mentions'::regclass THEN 'tenant_id,note_id,user_id,created_at'
   WHEN 'public.quick_replies'::regclass THEN 'id,tenant_id,branch_id,title,body,created_by,version,created_at,updated_at'
   WHEN 'public.notifications'::regclass THEN 'id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key,read_at,created_at,updated_at' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: columns are %', tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
  expected := CASE tbl
   WHEN 'public.internal_notes'::regclass THEN 'internal_notes_author_fk,internal_notes_body_length,internal_notes_conversation_fk,internal_notes_pkey,internal_notes_tenant_id_id_key'
   WHEN 'public.internal_note_mentions'::regclass THEN 'internal_note_mentions_note_fk,internal_note_mentions_pkey,internal_note_mentions_user_fk'
   WHEN 'public.quick_replies'::regclass THEN 'quick_replies_body_length,quick_replies_branch_fk,quick_replies_created_by_fk,quick_replies_pkey,quick_replies_tenant_id_id_key,quick_replies_title_length,quick_replies_version_positive'
   WHEN 'public.notifications'::regclass THEN 'notifications_conversation_fk,notifications_dedupe_key,notifications_dedupe_key_length,notifications_kind,notifications_pkey,notifications_tenant_id_id_key,notifications_user_fk' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: constraints are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END
     || ':' || acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
     FROM pg_attribute col, aclexplode(col.attacl) acl WHERE col.attrelid = tbl) grants;
  expected := CASE tbl
   WHEN 'public.internal_notes'::regclass THEN 'author_user_id:spa_app:INSERT,body:spa_app:INSERT,branch_id:spa_app:INSERT,conversation_id:spa_app:INSERT,deleted_at:spa_app:UPDATE,id:spa_app:INSERT,tenant_id:spa_app:INSERT,updated_at:spa_app:UPDATE'
   WHEN 'public.internal_note_mentions'::regclass THEN NULL
   WHEN 'public.quick_replies'::regclass THEN 'body:spa_app:UPDATE,title:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE'
   WHEN 'public.notifications'::regclass THEN 'read_at:spa_app:UPDATE,updated_at:spa_app:UPDATE' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: column ACL is %', tbl, got; END IF;
 END LOOP;

 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.refuse_column_change()'::regprocedure
   AND NOT prosecdef AND proconfig = '{search_path=pg_catalog}'::text[]
   AND pg_get_userbyid(proowner) = 'spa_migrator'
   AND NOT EXISTS (SELECT 1 FROM aclexplode(COALESCE(proacl, acldefault('f', proowner))) acl
     WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'))
 THEN RAISE EXCEPTION 'refuse_column_change function contract differs'; END IF;
 got := pg_get_indexdef('public.quick_replies_title_key'::regclass);
 IF got NOT LIKE 'CREATE UNIQUE INDEX %' OR got NOT LIKE '%COALESCE(branch_id%' OR got NOT LIKE '%lower(title)%'
 THEN RAISE EXCEPTION 'quick reply title index differs: %', got; END IF;
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'SLA B','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'B'),(bb2,b,'B2');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'B','b@spa.vn'),(ub2,b,'B2','b2@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (cb,b,bb,'zalo_personal');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (custb,b,bb,'zalo');
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
 VALUES (cvb,b,cb,bb,'user','b',custb,now(),now());
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'SLA A','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'A'),(ba2,a,'A2');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'A','a@spa.vn'),(ua2,a,'A2','a2@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (ca,a,ba,'zalo_personal');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (cust,a,ba,'zalo');
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
 VALUES (cv,a,ca,ba,'user','a',cust,now(),now()),(grp,a,ca,ba,'group','g',NULL,now(),now());
 INSERT INTO internal_notes (id,tenant_id,conversation_id,branch_id,author_user_id,body) VALUES (note,a,cv,ba,ua,'Note');
 INSERT INTO internal_note_mentions (tenant_id,note_id,user_id) VALUES (a,note,ua2);
 INSERT INTO quick_replies (id,tenant_id,branch_id,title,body,created_by) VALUES (reply,a,NULL,'Hello','Body',ua);
 INSERT INTO quick_replies (id,tenant_id,branch_id,title,body,created_by) VALUES (gen_random_uuid(),a,ba,'HELLO','Body',ua);
 INSERT INTO notifications (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
 VALUES (gen_random_uuid(),a,ua,'mention',cv,note,'same'),(gen_random_uuid(),a,ua2,'mention',cv,note,'same');
 UPDATE internal_notes SET deleted_at = now() WHERE id = note RETURNING deleted_at INTO first_deleted;
 UPDATE internal_notes SET deleted_at = now() + interval '1 day' WHERE id = note;
 IF (SELECT deleted_at FROM internal_notes WHERE id = note) IS DISTINCT FROM first_deleted
 THEN RAISE EXCEPTION 'deleted_at did not keep first value'; END IF;
 BEGIN
  UPDATE internal_notes SET body = 'Changed' WHERE id = note;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  UPDATE quick_replies SET branch_id = ba WHERE id = reply;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  INSERT INTO internal_notes (id,tenant_id,conversation_id,branch_id,author_user_id,body) VALUES (gen_random_uuid(),a,cv,ba2,ua,'Wrong branch');
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO internal_notes (id,tenant_id,conversation_id,branch_id,author_user_id,body) VALUES (gen_random_uuid(),a,cv,ba,ua,'');
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO internal_notes (id,tenant_id,conversation_id,branch_id,author_user_id,body) VALUES (gen_random_uuid(),a,cv,ba,ua,repeat('x',4001));
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO quick_replies (id,tenant_id,title,body,created_by,version) VALUES (gen_random_uuid(),a,repeat('x',101),'Body',ua,1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO quick_replies (id,tenant_id,title,body,created_by,version) VALUES (gen_random_uuid(),a,'Invalid version','Body',ua,0);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO notifications (id,tenant_id,user_id,kind,dedupe_key) VALUES (gen_random_uuid(),a,ua,'message','bad-kind');
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO notifications (id,tenant_id,user_id,kind,dedupe_key) VALUES (gen_random_uuid(),a,ua,'mention','');
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO quick_replies (id,tenant_id,title,body,created_by) VALUES (gen_random_uuid(),a,'hELLo','Body',ua);
  RAISE EXCEPTION 'expected 23505';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 BEGIN
  INSERT INTO notifications (id,tenant_id,user_id,kind,dedupe_key) VALUES (gen_random_uuid(),a,ua,'mention','same');
  RAISE EXCEPTION 'expected 23505';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO internal_notes (id,tenant_id,conversation_id,branch_id,author_user_id,body) VALUES (noteb,b,cvb,bb,ub,'B note');
 PERFORM set_config('app.tenant_id', a::text, true);
 BEGIN
  INSERT INTO internal_note_mentions (tenant_id,note_id,user_id) VALUES (a,noteb,ua);
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 FOREACH tbl IN ARRAY tables LOOP
  BEGIN
   -- Include referencing tables so PostgreSQL reaches the no_truncate trigger.
   IF tbl = 'public.internal_notes'::regclass THEN
    TRUNCATE internal_notes, internal_note_mentions;
   ELSE
    EXECUTE format('TRUNCATE %s', tbl);
   END IF;
   RAISE EXCEPTION 'expected 42501 for TRUNCATE %', tbl;
  EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 END LOOP;
 PERFORM set_config('app.tenant_id', b::text, true);
 FOREACH tbl IN ARRAY tables LOOP
  EXECUTE format('SELECT count(*) FROM %s WHERE tenant_id = $1', tbl) INTO n USING a;
  IF n <> 0 THEN RAISE EXCEPTION '%: FORCE RLS leaked tenant A to B', tbl; END IF;
 END LOOP;
END
$suite$;
ROLLBACK;
