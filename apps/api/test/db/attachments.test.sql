-- S2-05c, migration 0036: 1. Catalog. 2. Fixtures. 3. CHECK boundaries and FKs.
-- 4. TRUNCATE preflight and guards. 5. FORCE RLS.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 cu uuid := gen_random_uuid(); cub uuid := gen_random_uuid();
 cv uuid := gen_random_uuid(); cvb uuid := gen_random_uuid();
 mid uuid := gen_random_uuid(); midb uuid := gen_random_uuid();
 ts timestamptz := now();
 tbl regclass; got text; expected text; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- 1. Catalog; partition-referencing FK child constraints are excluded.
 FOREACH tbl IN ARRAY ARRAY['attachments'::regclass] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=tbl AND relrowsecurity AND relforcerowsecurity
    AND relowner='spa_migrator'::regrole) THEN RAISE EXCEPTION '% owner/RLS differs',tbl; END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual,polrelid) || ':' || pg_get_expr(polwithcheck,polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid=tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '% policy: %',tbl,got; END IF;
  SELECT string_agg(e,',' ORDER BY e COLLATE "C") INTO got FROM (
   SELECT CASE WHEN ac.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(ac.grantee) END || ':' || ac.privilege_type ||
    CASE WHEN ac.is_grantable THEN '+' ELSE '' END e
   FROM pg_class cl,aclexplode(cl.relacl) ac WHERE cl.oid=tbl AND ac.grantee<>cl.relowner) acl;
  IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN RAISE EXCEPTION '% ACL: %',tbl,got; END IF;
  SELECT string_agg(att.attname || ':' || pg_get_userbyid(ac.grantee) || ':' || ac.privilege_type ||
   CASE WHEN ac.is_grantable THEN '+' ELSE '' END,',' ORDER BY att.attname COLLATE "C") INTO got
   FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) ac
   WHERE att.attrelid=tbl AND ac.grantee <> 'spa_migrator'::regrole;
  expected := 'attempts:spa_app:UPDATE,duration_ms:spa_app:UPDATE,error_code:spa_app:UPDATE,height:spa_app:UPDATE,mime_type:spa_app:UPDATE,size_bytes:spa_app:UPDATE,source_url:spa_app:UPDATE,status:spa_app:UPDATE,storage_key:spa_app:UPDATE,stored_at:spa_app:UPDATE,thumbnail_key:spa_app:UPDATE,updated_at:spa_app:UPDATE,width:spa_app:UPDATE';
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% column ACL: %',tbl,got; END IF;
  FOREACH role IN ARRAY ARRAY['spa_platform','spa_relay'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege(role,tbl,priv) OR (priv IN ('SELECT','INSERT','UPDATE','REFERENCES') AND
      has_any_column_privilege(role,tbl,priv)) THEN RAISE EXCEPTION '% % has %',tbl,role,priv; END IF;
   END LOOP;
  END LOOP;
  SELECT string_agg(attname,',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid=tbl AND attnum>0 AND NOT attisdropped;
  expected := 'id,tenant_id,message_id,message_sent_at,position,kind,status,error_code,attempts,source_url,storage_key,thumbnail_key,mime_type,size_bytes,file_name,width,height,duration_ms,stored_at,created_at,updated_at';
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% columns: %',tbl,got; END IF;
  SELECT string_agg(conname,',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid=tbl AND conparentid=0;
  expected := 'attachments_attempts,attachments_dimensions,attachments_duration,attachments_error_code,attachments_failed_has_error,attachments_file_name_length,attachments_kind,attachments_message_fk,attachments_message_position_key,attachments_mime_type,attachments_pkey,attachments_position,attachments_size,attachments_source_cleared,attachments_source_url,attachments_status,attachments_storage_key_prefix,attachments_stored_at,attachments_stored_has_key,attachments_thumbnail_key_prefix,attachments_thumbnail_needs_storage';
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% constraints: %',tbl,got; END IF;
  SELECT string_agg(tgname || ':' || tgfoid::regprocedure::text,',' ORDER BY tgname COLLATE "C") INTO got
   FROM pg_trigger WHERE tgrelid=tbl AND tgconstraint=0;
  expected := 'media_final:attachments_final(),no_truncate:refuse_truncate()';
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% triggers: %',tbl,got; END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=tbl AND tgconstraint=0 AND (tgenabled<>'O' OR tgtype<>CASE tgname WHEN 'media_final' THEN 19 ELSE 34 END)) THEN RAISE EXCEPTION 'trigger shape differs'; END IF;
 END LOOP;
 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid='public.attachments_final()'::regprocedure
   AND NOT prosecdef AND proowner='spa_migrator'::regrole
   AND proconfig=ARRAY['search_path=pg_catalog']) THEN RAISE EXCEPTION 'media_final function security differs'; END IF;
 IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) ac
   WHERE p.oid='public.attachments_final()'::regprocedure AND ac.grantee<>p.proowner) THEN
  RAISE EXCEPTION 'media_final function ACL differs';
 END IF;
 SELECT pg_get_indexdef('attachments_pending_idx'::regclass) INTO got;
 IF got IS DISTINCT FROM 'CREATE INDEX attachments_pending_idx ON public.attachments USING btree (tenant_id, status, created_at) WHERE (status = ''pending''::text)' THEN RAISE EXCEPTION 'pending index: %',got; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='attachments'::regclass AND conparentid=0
  AND conname='attachments_message_fk' AND conkey::text='{2,3,4}' AND confkey::text='{2,1,3}'
  AND confrelid='messages'::regclass) THEN RAISE EXCEPTION 'message FK differs'; END IF;
 -- 2. All fixture writes scoped; names/emails unique within each tenant.
 PERFORM set_config('app.tenant_id',b::text,true);
 INSERT INTO tenants(id,tenant_id,name,slug) VALUES(b,b,'Attachments b','s-'||replace(b::text,'-',''));
 INSERT INTO branches(id,tenant_id,name) VALUES(bb,b,'Attachments b');
 INSERT INTO users(id,tenant_id,full_name,email) VALUES(ub,b,'Staff b','attachments-b@spa.vn');
 INSERT INTO channel_accounts(id,tenant_id,branch_id,kind) VALUES(cb,b,bb,'zalo_personal');
 INSERT INTO customers(id,tenant_id,source) VALUES(cub,b,'zalo');
 INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
 VALUES(cvb,b,cb,bb,'user','b',cub,ts,ts);
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
 VALUES(midb,b,ts,cvb,cb,'inbound','customer','chat.photo','photo','attachment',ts);
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants(id,tenant_id,name,slug) VALUES(a,a,'Attachments a','s-'||replace(a::text,'-',''));
 INSERT INTO branches(id,tenant_id,name) VALUES(ba,a,'Attachments a');
 INSERT INTO users(id,tenant_id,full_name,email) VALUES(ua,a,'Staff a','attachments-a@spa.vn');
 INSERT INTO channel_accounts(id,tenant_id,branch_id,kind) VALUES(ca,a,ba,'zalo_personal');
 INSERT INTO customers(id,tenant_id,source) VALUES(cu,a,'zalo');
 INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
 VALUES(cv,a,ca,ba,'user','a',cu,ts,ts);
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
 VALUES(mid,a,ts,cv,ca,'inbound','customer','chat.photo','photo','attachment',ts);
 -- 3. Every accepted boundary is a real insert.
 INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,size_bytes) VALUES(gen_random_uuid(),a,mid,ts,0,'photo',52428800);
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,size_bytes) VALUES(gen_random_uuid(),a,mid,ts,1,'photo',52428801);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,file_name) VALUES(gen_random_uuid(),a,mid,ts,2,'photo',repeat('x',2000));
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,file_name) VALUES(gen_random_uuid(),a,mid,ts,3,'photo',repeat('x',2001));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,source_url) VALUES(gen_random_uuid(),a,mid,ts,4,'photo','https://'||repeat('x',1992));
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,source_url) VALUES(gen_random_uuid(),a,mid,ts,5,'photo','https://'||repeat('x',1993));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,source_url) VALUES(gen_random_uuid(),a,mid,ts,6,'photo','http://cdn.example/x');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at) VALUES(gen_random_uuid(),a,mid,ts,7,'photo','stored','tenants/'||b::text||'/media/x',ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at) VALUES(gen_random_uuid(),a,mid,ts,8,'photo','stored','tenants/'||a::text||'/media/'||'../x',ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at) VALUES(gen_random_uuid(),a,mid,ts,9,'photo','stored','tenants/'||a::text||'/media/'||repeat('x',1025-char_length('tenants/'||a::text||'/media/')),ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at) VALUES(gen_random_uuid(),a,mid,ts,10,'photo','stored','tenants/'||a::text||'/media/'||repeat('x',1024-char_length('tenants/'||a::text||'/media/')),ts);
 -- 0146 (US-CMP-26): a campaign image is admitted too, only under the row's own tenant.
 INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at) VALUES(gen_random_uuid(),a,mid,ts,90,'photo','stored','tenants/'||a::text||'/campaign/x',ts);
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at) VALUES(gen_random_uuid(),a,mid,ts,91,'photo','stored','tenants/'||b::text||'/campaign/x',ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,thumbnail_key) VALUES(gen_random_uuid(),a,mid,ts,11,'photo','tenants/'||a::text||'/media/'||'thumb');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key) VALUES(gen_random_uuid(),a,mid,ts,12,'photo','stored','tenants/'||a::text||'/media/'||'x');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at,source_url) VALUES(gen_random_uuid(),a,mid,ts,13,'photo','stored','tenants/'||a::text||'/media/'||'x',ts,'https://cdn.example/x');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status) VALUES(gen_random_uuid(),a,mid,ts,14,'photo','failed');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,error_code) VALUES(gen_random_uuid(),a,mid,ts,15,'photo','Too Large');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,attempts) VALUES(gen_random_uuid(),a,mid,ts,16,'photo',101);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,width) VALUES(gen_random_uuid(),a,mid,ts,17,'photo',-1);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,mime_type) VALUES(gen_random_uuid(),a,mid,ts,18,'photo','IMAGE/PNG');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,mime_type) VALUES(gen_random_uuid(),a,mid,ts,19,'photo','png');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind) VALUES(gen_random_uuid(),a,mid,ts,100,'photo');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,mime_type) VALUES(gen_random_uuid(),a,mid,ts,99,'photo','image/png');
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind) VALUES(gen_random_uuid(),a,mid,ts,99,'photo');
  RAISE EXCEPTION 'expected unique_violation';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind) VALUES(gen_random_uuid(),a,mid,ts+interval '1 second',20,'photo');
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at,thumbnail_key) VALUES(gen_random_uuid(),a,mid,ts,30,'photo','stored','tenants/'||a::text||'/media/'||'x',ts,'tenants/'||b::text||'/media/thumb');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at,thumbnail_key) VALUES(gen_random_uuid(),a,mid,ts,31,'photo','stored','tenants/'||a::text||'/media/'||'x',ts,'tenants/'||a::text||'/media/'||'../thumb');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at,thumbnail_key) VALUES(gen_random_uuid(),a,mid,ts,32,'photo','stored','tenants/'||a::text||'/media/'||'x',ts,'tenants/'||a::text||'/media/'||repeat('x',1025-char_length('tenants/'||a::text||'/media/')));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at,thumbnail_key) VALUES(gen_random_uuid(),a,mid,ts,33,'photo','stored','tenants/'||a::text||'/media/'||'x',ts,'tenants/'||a::text||'/media/'||repeat('x',1024-char_length('tenants/'||a::text||'/media/')));
 -- Review regressions: case-insensitive scheme, WITH CHECK and tenant-leading FK.
 INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,source_url)
 VALUES(gen_random_uuid(),a,mid,ts,40,'photo','HTTPS://cdn.example/media');
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind) VALUES(gen_random_uuid(),b,midb,ts,40,'photo');
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind) VALUES(gen_random_uuid(),a,midb,ts,41,'photo');
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 -- Stored media: each attempted mutation keeps every other CHECK valid.
 UPDATE attachments SET storage_key=storage_key,stored_at=stored_at,status=status WHERE message_id=mid AND position=10;
 UPDATE attachments SET thumbnail_key='tenants/'||a::text||'/media/thumb' WHERE message_id=mid AND position=10;
 UPDATE attachments SET thumbnail_key=thumbnail_key WHERE message_id=mid AND position=10;
 BEGIN
  UPDATE attachments SET storage_key='tenants/'||a::text||'/media/replaced' WHERE message_id=mid AND position=10;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE attachments SET stored_at=ts+interval '1 second' WHERE message_id=mid AND position=10;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE attachments SET status='pending',storage_key=NULL,stored_at=NULL,thumbnail_key=NULL WHERE message_id=mid AND position=10;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE attachments SET status='failed',error_code='expired',storage_key=NULL,stored_at=NULL,thumbnail_key=NULL WHERE message_id=mid AND position=10;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE attachments SET thumbnail_key='tenants/'||a::text||'/media/replaced-thumb' WHERE message_id=mid AND position=10;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE attachments SET thumbnail_key=NULL WHERE message_id=mid AND position=10;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,storage_key,stored_at) VALUES(gen_random_uuid(),a,mid,ts,42,'photo','stored','tenants/'||a::text||'/media/final',ts);
 BEGIN
  UPDATE attachments SET status='pending',storage_key=NULL,stored_at=NULL,error_code='expired' WHERE message_id=mid AND position=42;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE attachments SET status='failed',storage_key=NULL,stored_at=NULL,error_code='expired' WHERE message_id=mid AND position=42;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO attachments(id,tenant_id,message_id,message_sent_at,position,kind,status,error_code,attempts) VALUES(gen_random_uuid(),a,mid,ts,43,'photo','failed','expired',1);
 BEGIN
  UPDATE attachments SET status='pending',attempts=0 WHERE message_id=mid AND position=43;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE attachments SET status='pending',attempts=1 WHERE message_id=mid AND position=43;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE attachments SET status='pending',attempts=2 WHERE message_id=mid AND position=43;
 -- 4. FK preflight comes before the owner trigger.
 SET CONSTRAINTS ALL IMMEDIATE; -- pending deferred FK events would block TRUNCATE (55006)
 BEGIN
  TRUNCATE attachments;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  TRUNCATE messages, message_keys;
  RAISE EXCEPTION 'expected feature_not_supported';
 EXCEPTION WHEN feature_not_supported THEN NULL; END;
 BEGIN
  TRUNCATE messages, message_keys, attachments;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 SET CONSTRAINTS ALL DEFERRED;
 -- 5. FORCE RLS applies to the owner.
 PERFORM set_config('app.tenant_id',b::text,true);
 IF EXISTS (SELECT 1 FROM attachments WHERE tenant_id=a) THEN RAISE EXCEPTION 'owner sees another tenant'; END IF;
END $suite$;
ROLLBACK;
