-- S2-05b, migration 0035: owner-side contract, always rolled back.
-- 1. Catalog. 2. Partition maintenance. 3. CHECK boundaries and tenant FKs.
-- 4. UTC routing. 5. Dedupe and recall placeholders. 6. Set-once values.
-- 7. EXPLAIN pruning and index order. 8. TRUNCATE. 9. FORCE RLS.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); ca2 uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 cu uuid := gen_random_uuid(); cub uuid := gen_random_uuid();
 merge_target uuid := gen_random_uuid();
 cv3 uuid := gen_random_uuid(); account2_mid uuid := gen_random_uuid();
 cv uuid := gen_random_uuid(); cv2 uuid := gen_random_uuid(); cvb uuid := gen_random_uuid();
 mid uuid := gen_random_uuid(); other_id uuid := gen_random_uuid(); recall_id uuid := gen_random_uuid(); kid uuid; claimed uuid;
 anchor timestamptz := date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
 ts timestamptz := now(); first_at timestamptz := now() - interval '1 hour';
 tbl regclass; part regclass; got text; expected text; col text; role text; priv text;
 n integer; plan json; names text[]; wanted text[]; item jsonb;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- 1. Exact parent catalog (partition FK children live on message_keys too).
 IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid='messages'::regclass AND relkind='p') OR
    pg_get_partkeydef('messages'::regclass) <> 'RANGE (sent_at)' THEN
  RAISE EXCEPTION 'messages partition key differs';
 END IF;
 FOREACH tbl IN ARRAY ARRAY['messages'::regclass,'message_keys'::regclass] LOOP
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
  IF tbl='messages'::regclass THEN expected := 'cli_msg_id:spa_app:UPDATE,merged_into_id:spa_app:UPDATE,merged_into_sent_at:spa_app:UPDATE,provider_ts:spa_app:UPDATE,recalled_at:spa_app:UPDATE,send_attempts:spa_app:UPDATE,send_error:spa_app:UPDATE,send_sdk_code:spa_app:UPDATE,send_status:spa_app:UPDATE,updated_at:spa_app:UPDATE,zalo_msg_id:spa_app:UPDATE';
  ELSIF tbl='message_keys'::regclass THEN expected := 'message_id:spa_app:UPDATE,message_sent_at:spa_app:UPDATE,pending_recall_at:spa_app:UPDATE,updated_at:spa_app:UPDATE';
  END IF;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% column ACL: %',tbl,got; END IF;
  FOREACH role IN ARRAY ARRAY['spa_platform','spa_relay'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege(role,tbl,priv) OR (priv IN ('SELECT','INSERT','UPDATE','REFERENCES') AND
      has_any_column_privilege(role,tbl,priv)) THEN RAISE EXCEPTION '% % has %',tbl,role,priv; END IF;
   END LOOP;
  END LOOP;
  SELECT string_agg(attname,',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid=tbl AND attnum>0 AND NOT attisdropped;
  IF tbl='messages'::regclass THEN expected := 'id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,text,quote_msg_id,sender_uid,sender_name,zalo_msg_id,cli_msg_id,external_message_id,send_status,send_error,send_attempts,sent_by_user_id,provider_ts,received_at,recalled_at,merged_into_id,merged_into_sent_at,created_at,updated_at,link_url,send_sdk_code';
  ELSIF tbl='message_keys'::regclass THEN expected := 'id,tenant_id,channel_account_id,kind,conversation_id,key,message_id,message_sent_at,pending_recall_at,created_at,updated_at';
  END IF;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% columns: %',tbl,got; END IF;
  SELECT string_agg(conname,',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid=tbl AND conparentid=0;
  IF tbl='messages'::regclass THEN expected := 'messages_account_target_key,messages_channel_account_fk,messages_cli_msg_id_length,messages_content_kind,messages_conversation_fk,messages_conversation_target_key,messages_direction,messages_direction_matches_origin,messages_external_id_matches_origin,messages_link_url,messages_merge_other_device,messages_merge_target_pair,messages_merged_into_fk,messages_msg_type_length,messages_origin,messages_pkey,messages_provider_has_zalo_id,messages_quote_msg_id_length,messages_send_attempts,messages_send_error,messages_send_error_outbound,messages_send_status,messages_send_status_matches_external,messages_send_text_length,messages_sender_name_length,messages_sender_uid_length,messages_sent_by_user_fk,messages_staff_has_user,messages_text_length,messages_zalo_msg_id_length';
  ELSIF tbl='message_keys'::regclass THEN expected := 'message_keys_channel_account_fk,message_keys_conversation_fk,message_keys_conversation_for_cli,message_keys_external_id_uuid,message_keys_key,message_keys_key_length,message_keys_kind,message_keys_message_conversation_fk,message_keys_message_fk,message_keys_pkey,message_keys_target_or_recall,message_keys_target_pair';
  END IF;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% constraints: %',tbl,got; END IF;
  SELECT string_agg(tgname || ':' || tgfoid::regprocedure::text,',' ORDER BY tgname COLLATE "C") INTO got
   FROM pg_trigger WHERE tgrelid=tbl AND tgconstraint=0;
  expected := CASE WHEN tbl='messages'::regclass
   THEN 'merged_final:keep_once_set(),no_truncate:refuse_truncate(),provider_ids_final:messages_provider_ids_final(),recalled_final:keep_once_set()'
   ELSE 'no_truncate:refuse_truncate(),pending_recall_final:keep_once_set()' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% triggers: %',tbl,got; END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=tbl AND tgconstraint=0 AND
   (tgenabled<>'O' OR (tgname='no_truncate' AND tgtype<>34) OR (tgname<>'no_truncate' AND
    (tgtype<>19 OR encode(tgargs,'escape') <> CASE tgname WHEN 'merged_final' THEN 'merged_into_id\000merged_into_sent_at\000'
     WHEN 'provider_ids_final' THEN ''
     WHEN 'recalled_final' THEN 'recalled_at\000' ELSE 'pending_recall_at\000' END)))) THEN
   RAISE EXCEPTION '% trigger arguments/type differ',tbl;
  END IF;
 END LOOP;
 IF position('NULLS NOT DISTINCT' IN pg_get_indexdef('message_keys_key'::regclass))=0 THEN
  RAISE EXCEPTION 'dedupe must equate NULL conversations';
 END IF;
 IF (SELECT indoption::text FROM pg_index WHERE indexrelid='messages_conversation_recent_idx'::regclass) <> '0 0 3 3' THEN
  RAISE EXCEPTION 'recent index must use plain DESC';
 END IF;
 IF position('(tenant_id, conversation_id, sent_at DESC, id DESC)' IN pg_get_indexdef('messages_conversation_recent_idx'::regclass))=0 THEN RAISE EXCEPTION 'messages_conversation_recent_idx columns differ'; END IF;
 IF pg_get_expr((SELECT indpred FROM pg_index WHERE indexrelid='messages_conversation_recent_idx'::regclass),'messages'::regclass) IS DISTINCT FROM '(merged_into_id IS NULL)' THEN RAISE EXCEPTION 'messages_conversation_recent_idx predicate differs'; END IF;
 IF position('(tenant_id, conversation_id, sent_at)' IN pg_get_indexdef('messages_queued_idx'::regclass))=0 THEN RAISE EXCEPTION 'messages_queued_idx columns differ'; END IF;
 IF pg_get_expr((SELECT indpred FROM pg_index WHERE indexrelid='messages_queued_idx'::regclass),'messages'::regclass) IS DISTINCT FROM '(send_status = ''queued''::text)' THEN RAISE EXCEPTION 'messages_queued_idx predicate differs'; END IF;
 IF position('(tenant_id, message_id)' IN pg_get_indexdef('message_keys_message_idx'::regclass))=0 THEN RAISE EXCEPTION 'message_keys_message_idx columns differ'; END IF;
 SELECT pg_get_expr(conbin,conrelid) INTO got FROM pg_constraint WHERE conrelid='messages'::regclass AND conname='messages_msg_type_length';
 IF got IS NULL OR btrim(regexp_replace(got,'[^0-9]+',' ','g')) IS DISTINCT FROM btrim(regexp_replace('char_length(msg_type) BETWEEN 1 AND 2000','[^0-9]+',' ','g')) THEN RAISE EXCEPTION 'messages_msg_type_length bound differs: %',got; END IF;
 SELECT pg_get_expr(conbin,conrelid) INTO got FROM pg_constraint WHERE conrelid='messages'::regclass AND conname='messages_text_length';
 IF got IS NULL OR btrim(regexp_replace(got,'[^0-9]+',' ','g')) IS DISTINCT FROM btrim(regexp_replace('char_length(text) <= 20000','[^0-9]+',' ','g')) THEN RAISE EXCEPTION 'messages_text_length bound differs: %',got; END IF;
 SELECT pg_get_expr(conbin,conrelid) INTO got FROM pg_constraint WHERE conrelid='messages'::regclass AND conname='messages_send_text_length';
 IF got IS NULL OR btrim(regexp_replace(got,'[^0-9]+',' ','g')) IS DISTINCT FROM btrim(regexp_replace('origin NOT IN (''staff'', ''campaign'') OR char_length(text) <= 4000','[^0-9]+',' ','g')) THEN RAISE EXCEPTION 'messages_send_text_length bound differs: %',got; END IF;
 SELECT pg_get_expr(conbin,conrelid) INTO got FROM pg_constraint WHERE conrelid='messages'::regclass AND conname='messages_quote_msg_id_length';
 IF got IS NULL OR btrim(regexp_replace(got,'[^0-9]+',' ','g')) IS DISTINCT FROM btrim(regexp_replace('char_length(quote_msg_id) BETWEEN 1 AND 128','[^0-9]+',' ','g')) THEN RAISE EXCEPTION 'messages_quote_msg_id_length bound differs: %',got; END IF;
 SELECT pg_get_expr(conbin,conrelid) INTO got FROM pg_constraint WHERE conrelid='messages'::regclass AND conname='messages_sender_uid_length';
 IF got IS NULL OR btrim(regexp_replace(got,'[^0-9]+',' ','g')) IS DISTINCT FROM btrim(regexp_replace('char_length(sender_uid) BETWEEN 1 AND 128','[^0-9]+',' ','g')) THEN RAISE EXCEPTION 'messages_sender_uid_length bound differs: %',got; END IF;
 SELECT pg_get_expr(conbin,conrelid) INTO got FROM pg_constraint WHERE conrelid='messages'::regclass AND conname='messages_zalo_msg_id_length';
 IF got IS NULL OR btrim(regexp_replace(got,'[^0-9]+',' ','g')) IS DISTINCT FROM btrim(regexp_replace('char_length(zalo_msg_id) BETWEEN 1 AND 128','[^0-9]+',' ','g')) THEN RAISE EXCEPTION 'messages_zalo_msg_id_length bound differs: %',got; END IF;
 SELECT pg_get_expr(conbin,conrelid) INTO got FROM pg_constraint WHERE conrelid='messages'::regclass AND conname='messages_cli_msg_id_length';
 IF got IS NULL OR btrim(regexp_replace(got,'[^0-9]+',' ','g')) IS DISTINCT FROM btrim(regexp_replace('char_length(cli_msg_id) BETWEEN 1 AND 128','[^0-9]+',' ','g')) THEN RAISE EXCEPTION 'messages_cli_msg_id_length bound differs: %',got; END IF;
 SELECT pg_get_expr(conbin,conrelid) INTO got FROM pg_constraint WHERE conrelid='messages'::regclass AND conname='messages_sender_name_length';
 IF got IS NULL OR btrim(regexp_replace(got,'[^0-9]+',' ','g')) IS DISTINCT FROM btrim(regexp_replace('char_length(sender_name) BETWEEN 1 AND 2000','[^0-9]+',' ','g')) THEN RAISE EXCEPTION 'messages_sender_name_length bound differs: %',got; END IF;
 SELECT pg_get_expr(conbin,conrelid) INTO got FROM pg_constraint WHERE conrelid='message_keys'::regclass AND conname='message_keys_key_length';
 IF got IS NULL OR btrim(regexp_replace(got,'[^0-9]+',' ','g')) IS DISTINCT FROM btrim(regexp_replace('char_length(key) BETWEEN 1 AND 128','[^0-9]+',' ','g')) THEN RAISE EXCEPTION 'message_keys_key_length bound differs: %',got; END IF;
 IF (SELECT count(*) FROM pg_constraint WHERE conparentid=0 AND condeferrable AND condeferred AND
   ((conrelid='message_keys'::regclass AND conname IN ('message_keys_message_fk','message_keys_message_conversation_fk')) OR
    (conrelid='messages'::regclass AND conname='messages_merged_into_fk'))) <> 3 THEN
  RAISE EXCEPTION 'message target FKs must be initially deferred';
 END IF;
 IF (SELECT conkey::text FROM pg_constraint WHERE conrelid='messages'::regclass AND conname='messages_conversation_fk' AND conparentid=0) <> '{2,4,5}' OR
    (SELECT conkey::text FROM pg_constraint WHERE conrelid='message_keys'::regclass AND conname='message_keys_message_fk' AND conparentid=0) <> '{2,7,8,3}' OR
    (SELECT conkey::text FROM pg_constraint WHERE conrelid='message_keys'::regclass AND conname='message_keys_message_conversation_fk' AND conparentid=0) <> '{2,7,8,3,5}' THEN
  RAISE EXCEPTION 'composite FK columns differ';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='message_keys'::regclass AND attname='channel_account_id' AND attnotnull) THEN
  RAISE EXCEPTION 'message_keys channel account must remain NOT NULL';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='message_keys'::regclass AND conparentid=0
   AND conname='message_keys_conversation_fk' AND conkey::text='{2,5,3}' AND confkey::text='{2,1,3}'
   AND confrelid='conversations'::regclass AND conindid='conversations_message_account_key'::regclass) THEN
  RAISE EXCEPTION 'recall placeholder conversation/account FK differs';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='messages'::regclass AND conparentid=0
   AND conname='messages_merged_into_fk' AND conkey::text='{2,24,25,5,4}' AND confkey::text='{2,1,3,5,4}'
   AND confrelid='messages'::regclass AND conindid='messages_conversation_target_key'::regclass
   AND condeferrable AND condeferred) THEN
  RAISE EXCEPTION 'merge target must share conversation and channel account';
 END IF;
 IF position('(tenant_id, id, channel_account_id)' IN pg_get_indexdef('conversations_message_account_key'::regclass))=0 THEN
  RAISE EXCEPTION 'conversation account unique index differs';
 END IF;
 -- 2. Closed list and protected partitions; ensure verifies cloned row triggers.
 IF NOT ('messages'::regclass=ANY(tenant_partitioned_tables())) THEN RAISE EXCEPTION 'messages missing'; END IF;
 SELECT count(*) INTO n FROM pg_inherits WHERE inhparent='messages'::regclass;
 IF n<5 THEN RAISE EXCEPTION 'need previous month through current + 3'; END IF;
 FOR part IN SELECT inhrelid FROM pg_inherits WHERE inhparent='messages'::regclass LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=part AND relrowsecurity AND relforcerowsecurity
   AND relname ~ '^messages_y[0-9]{4}m[0-9]{2}$') OR
   (SELECT count(*) FROM pg_policy WHERE polrelid=part)<>1 OR
   EXISTS (SELECT 1 FROM pg_class cl,aclexplode(cl.relacl) ac WHERE cl.oid=part AND ac.grantee<>cl.relowner) OR
   EXISTS (SELECT 1 FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) ac
    WHERE att.attrelid=part AND ac.grantee<>'spa_migrator'::regrole) OR
   (SELECT count(*) FROM pg_trigger WHERE tgrelid=part AND tgconstraint=0 AND
    ((tgname IN ('recalled_final','merged_final','provider_ids_final') AND tgparentid<>0) OR (tgname='no_truncate' AND tgtype=34)))<>4 THEN
   RAISE EXCEPTION 'partition % is unprotected',part;
  END IF;
 END LOOP;
 got := tenant_partitions_maintenance(2,false);
 got := tenant_partitions_maintenance(2,false);
 IF got LIKE '%created%' OR got NOT LIKE '%messages runway 3%' THEN RAISE EXCEPTION 'maintenance: %',got; END IF;
 IF tenant_partitions_runway('messages'::regclass)<>3 THEN RAISE EXCEPTION 'forward runway changed'; END IF;
 IF tenant_partitions_runway('messages'::regclass,anchor-interval '1 month')<>4 THEN RAISE EXCEPTION 'previous month runway absent'; END IF;
 -- Fixtures: unique names/emails per tenant, all writes scoped.
 PERFORM set_config('app.tenant_id',b::text,true);
 INSERT INTO tenants(id,tenant_id,name,slug) VALUES(b,b,'Messages B','s-'||replace(b::text,'-',''));
 INSERT INTO branches(id,tenant_id,name) VALUES(bb,b,'B');
 INSERT INTO users(id,tenant_id,full_name,email) VALUES(ub,b,'B','b@spa.vn');
 INSERT INTO channel_accounts(id,tenant_id,branch_id,kind) VALUES(cb,b,bb,'zalo_personal');
 INSERT INTO customers(id,tenant_id,source) VALUES(cub,b,'zalo');
 INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
 VALUES(cvb,b,cb,bb,'user','b',cub,ts,ts);
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants(id,tenant_id,name,slug) VALUES(a,a,'Messages A','s-'||replace(a::text,'-',''));
 INSERT INTO branches(id,tenant_id,name) VALUES(ba,a,'A');
 INSERT INTO users(id,tenant_id,full_name,email) VALUES(ua,a,'A','a@spa.vn');
 INSERT INTO channel_accounts(id,tenant_id,branch_id,kind) VALUES(ca,a,ba,'zalo_personal'),(ca2,a,ba,'zalo_personal');
 INSERT INTO customers(id,tenant_id,source) VALUES(cu,a,'zalo');
 INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
 VALUES(cv,a,ca,ba,'user','a',cu,ts,ts),(cv2,a,ca,ba,'user','a2',cu,ts,ts),(cv3,a,ca2,ba,'user','account2',cu,ts,ts);
 -- S4-10a: system sends have correlation, no user, and the send text bound.
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,text,external_message_id,send_status,received_at)
 VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','system','webchat','text',repeat('x',4000),gen_random_uuid(),'queued',ts);
 FOR n IN 1..4 LOOP
  BEGIN
   INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,text,external_message_id,sent_by_user_id,send_status,received_at)
   VALUES(gen_random_uuid(),a,ts,cv,ca,CASE WHEN n=4 THEN 'inbound' ELSE 'outbound' END,'system','webchat','text',
    repeat('x',CASE WHEN n=2 THEN 4001 ELSE 4000 END),CASE WHEN n=1 THEN NULL ELSE gen_random_uuid() END,
    CASE WHEN n=3 THEN ua ELSE NULL END,CASE WHEN n=1 THEN NULL ELSE 'queued' END,ts);
   RAISE EXCEPTION 'system invalid case % accepted',n;
  EXCEPTION WHEN check_violation THEN NULL; END;
 END LOOP;
 -- Maintenance above creates future partitions too; every child must match the new parent CHECKs.
 FOR part IN SELECT inhrelid FROM pg_inherits WHERE inhparent='messages'::regclass LOOP
  FOREACH col IN ARRAY ARRAY['messages_origin','messages_external_id_matches_origin','messages_send_text_length'] LOOP
   SELECT pg_get_expr(conbin,conrelid) INTO got FROM pg_constraint
    WHERE conrelid=part AND conname=col AND contype='c' AND convalidated;
   SELECT pg_get_expr(conbin,conrelid) INTO expected FROM pg_constraint
    WHERE conrelid='messages'::regclass AND conname=col;
   IF got IS NULL OR position('''system''' IN got)=0 OR got IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'partition % CHECK % differs: %',part,col,got;
   END IF;
  END LOOP;
 END LOOP;
 -- 3. Each N is a real INSERT; each invalid case has its own exception block.
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,text) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,repeat('x',20000));
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,text) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,repeat('x',20001));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer',repeat('x',2000),'text','provider',ts);
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer',repeat('x',2001),'text','provider',ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,sender_name) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,repeat('x',2000));
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,sender_name) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,repeat('x',2001));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text',repeat('x',128),ts);
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text',repeat('x',129),ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
-- Migration 0149: an own message may have the client id alone; a customer message may not.
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,received_at,cli_msg_id) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','other_device','webchat','text',ts,'client-only');
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,received_at) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','other_device','webchat','text',ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,received_at,cli_msg_id) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text',ts,'client-only');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,cli_msg_id) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,repeat('x',128));
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,cli_msg_id) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,repeat('x',129));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,quote_msg_id) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,repeat('x',128));
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,quote_msg_id) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,repeat('x',129));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,sender_uid) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,repeat('x',128));
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,sender_uid) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,repeat('x',129));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,external_message_id,sent_by_user_id,send_status,text) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','staff','webchat','text','provider',ts,gen_random_uuid(),ua,'queued',repeat('x',4000));
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,external_message_id,sent_by_user_id,send_status,text) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','staff','webchat','text','provider',ts,gen_random_uuid(),ua,'queued',repeat('x',4001));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','','text','provider',ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','customer','webchat','text','provider',ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text',NULL,ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,external_message_id,sent_by_user_id,send_status) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','staff','webchat','text','provider',ts,NULL,ua,'queued');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,external_message_id,sent_by_user_id,send_status) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','staff','webchat','text','provider',ts,gen_random_uuid(),NULL,'queued');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,external_message_id,sent_by_user_id,send_status) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','campaign','webchat','text','provider',ts,gen_random_uuid(),ua,'queued');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,send_status) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,'queued');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,external_message_id,sent_by_user_id,send_status,send_error) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','staff','webchat','text','provider',ts,gen_random_uuid(),ua,'queued','bogus');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,send_error) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,'temporary');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,send_attempts) VALUES(gen_random_uuid(),a,ts,cv,ca,'inbound','customer','webchat','text','provider',ts,-1);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,external_message_id,sent_by_user_id,send_status,merged_into_id) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','staff','webchat','text','provider',ts,gen_random_uuid(),ua,'queued',gen_random_uuid());
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,merged_into_id) VALUES(mid,a,ts,cv,ca,'outbound','other_device','webchat','text','provider',ts,mid);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,ts,cvb,ca,'inbound','customer','webchat','text','provider',ts);
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,external_message_id,sent_by_user_id,send_status) VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','staff','webchat','text','provider',ts,gen_random_uuid(),ub,'queued');
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 -- 4. UTC routing even when session TimeZone is local.
 PERFORM set_config('TimeZone','Asia/Ho_Chi_Minh',true);
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
 VALUES(gen_random_uuid(),a,anchor-interval '1 millisecond',cv,ca,'inbound','customer','webchat','text','catch-up',ts) RETURNING tableoid::regclass INTO part;
 IF part::text <> 'messages_'||to_char((anchor AT TIME ZONE 'UTC')-interval '1 month','"y"YYYY"m"MM') THEN RAISE EXCEPTION 'catch-up routing differs'; END IF;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,anchor + interval '1 month' - interval '1 millisecond',cv,ca,'inbound','customer','webchat','text','provider',ts) RETURNING tableoid::regclass INTO part;
 IF part::text <> 'messages_'||to_char((anchor AT TIME ZONE 'UTC')+interval '0 months','"y"YYYY"m"MM') THEN RAISE EXCEPTION 'UTC routing: %',part; END IF;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,anchor + interval '1 month',cv,ca,'inbound','customer','webchat','text','provider',ts) RETURNING tableoid::regclass INTO part;
 IF part::text <> 'messages_'||to_char((anchor AT TIME ZONE 'UTC')+interval '1 months','"y"YYYY"m"MM') THEN RAISE EXCEPTION 'UTC routing: %',part; END IF;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,anchor + interval '100 years',cv,ca,'inbound','customer','webchat','text','provider',ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 PERFORM set_config('TimeZone','UTC',true);
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(other_id,a,ts,cv,ca,'outbound','other_device','webchat','text','provider',ts);
 -- 5. Decision 8: reserve a complete target before the message; FK checks at commit.
 INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,message_id,message_sent_at)
 VALUES(gen_random_uuid(),a,ca,'zalo_msg_id','dedupe',mid,ts)
 ON CONFLICT DO NOTHING RETURNING id INTO kid;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n<>1 THEN RAISE EXCEPTION 'first claim failed'; END IF;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
 VALUES(mid,a,ts,cv2,ca,'inbound','customer','webchat','text','dedupe',ts);
 SET CONSTRAINTS ALL IMMEDIATE;
 SET CONSTRAINTS ALL DEFERRED;
 INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,message_id,message_sent_at)
 VALUES(gen_random_uuid(),a,ca,'zalo_msg_id','dedupe',gen_random_uuid(),ts)
 ON CONFLICT DO NOTHING RETURNING id INTO claimed;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n<>0 THEN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
  VALUES(gen_random_uuid(),a,ts,cv2,ca,'inbound','customer','webchat','text','duplicate',ts);
  RAISE EXCEPTION 'duplicate claim returned a row';
 END IF;
 SELECT count(*) INTO n FROM messages WHERE conversation_id=cv2;
 IF n<>1 THEN RAISE EXCEPTION 'duplicate stored'; END IF;
 IF (SELECT pending_recall_at FROM message_keys WHERE id=kid) IS NOT NULL THEN RAISE EXCEPTION 'normal reservation fakes a recall'; END IF;
 INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,message_id,message_sent_at)
 VALUES(gen_random_uuid(),a,ca2,'zalo_msg_id','dedupe',account2_mid,ts);
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
 VALUES(account2_mid,a,ts,cv3,ca2,'inbound','customer','webchat','text','dedupe',ts);
 INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,message_id,message_sent_at,conversation_id)
 VALUES(gen_random_uuid(),a,ca,'cli_msg_id','same-cli',other_id,ts,cv),
       (gen_random_uuid(),a,ca,'cli_msg_id','same-cli',mid,ts,cv2);
 SELECT count(*) INTO n FROM message_keys WHERE kind='cli_msg_id' AND key='same-cli';
 IF n<>2 THEN RAISE EXCEPTION 'cli scope differs'; END IF;
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,pending_recall_at) VALUES(gen_random_uuid(),a,ca,'cli_msg_id','dedupe',first_at);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,pending_recall_at,conversation_id) VALUES(gen_random_uuid(),a,ca,'zalo_msg_id','dedupe',first_at,cv);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,pending_recall_at) VALUES(gen_random_uuid(),a,ca,'external_message_id','not-a-uuid',first_at);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,pending_recall_at) VALUES(gen_random_uuid(),a,ca,'zalo_msg_id',repeat('x',129),first_at);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,pending_recall_at) VALUES(gen_random_uuid(),a,ca,'zalo_msg_id','dedupe',NULL);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,pending_recall_at,message_id) VALUES(gen_random_uuid(),a,ca,'zalo_msg_id','dedupe',first_at,mid);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,pending_recall_at) VALUES(gen_random_uuid(),a,ca,'zalo_msg_id',repeat('x',128),first_at);
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,pending_recall_at,message_id,message_sent_at) VALUES(gen_random_uuid(),a,ca,'zalo_msg_id','wrong-target',first_at,mid,ts + interval '1 second');
  SET CONSTRAINTS ALL IMMEDIATE;
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,pending_recall_at) VALUES(gen_random_uuid(),a,ca,'zalo_msg_id','recall-before-message',first_at) RETURNING id INTO kid;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,recalled_at)
 VALUES(recall_id,a,ts,cv,ca,'inbound','customer','webchat','text','recall-before-message',ts,first_at);
 UPDATE message_keys SET message_id=recall_id,message_sent_at=ts WHERE id=kid AND message_id IS NULL RETURNING id INTO claimed;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n<>1 OR claimed<>kid THEN RAISE EXCEPTION 'placeholder not claimed'; END IF;
 -- 6. First non-null value survives subsequent writes.
 UPDATE messages SET recalled_at=first_at WHERE id=mid;
 UPDATE messages SET recalled_at=ts WHERE id=mid;
 IF (SELECT recalled_at FROM messages WHERE id=mid)<>first_at THEN RAISE EXCEPTION 'recall changed'; END IF;
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,received_at,external_message_id,sent_by_user_id,send_status)
 VALUES(merge_target,a,ts,cv,ca,'outbound','staff','webchat','text',ts,gen_random_uuid(),ua,'queued');
 UPDATE messages SET merged_into_id=merge_target,merged_into_sent_at=ts WHERE id=other_id;
 UPDATE messages SET merged_into_id=gen_random_uuid(),merged_into_sent_at=ts+interval '1 second' WHERE id=other_id;
 IF (SELECT merged_into_id FROM messages WHERE id=other_id)<>merge_target OR (SELECT merged_into_sent_at FROM messages WHERE id=other_id)<>ts THEN RAISE EXCEPTION 'merge changed'; END IF;
 UPDATE message_keys SET pending_recall_at=ts WHERE id=kid;
 IF (SELECT pending_recall_at FROM message_keys WHERE id=kid)<>first_at THEN RAISE EXCEPTION 'pending recall changed'; END IF;
 -- 7. Previous, current and next month survive pruning; every leaf uses the inherited ordered index.
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,anchor + interval '0 months 14 days',cv,ca,'inbound','customer','webchat','text','provider',ts);
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,anchor + interval '1 months 14 days',cv,ca,'inbound','customer','webchat','text','provider',ts);
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,anchor + interval '2 months 14 days',cv,ca,'inbound','customer','webchat','text','provider',ts);
 INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at) VALUES(gen_random_uuid(),a,anchor + interval '14 days',cv2,ca,'inbound','customer','webchat','text','provider',ts);
 PERFORM set_config('enable_seqscan','off',true);
 PERFORM set_config('enable_bitmapscan','off',true);
 -- Sorting off: the plan must come from the ordered index, whatever the table statistics say (a populated table made the planner pick the primary key plus a sort).
 PERFORM set_config('enable_sort','off',true);
 EXECUTE format('EXPLAIN (FORMAT JSON) SELECT id, sent_at FROM messages WHERE tenant_id = %L AND conversation_id = %L AND merged_into_id IS NULL AND sent_at < %L ORDER BY sent_at DESC, id DESC LIMIT 50',a,cv,anchor+interval '1 month 19 days') INTO plan;
 SELECT array_agg(DISTINCT value #>> '{}' ORDER BY value #>> '{}') INTO names
  FROM jsonb_path_query(plan::jsonb,'strict $.** ? (exists (@."Relation Name"))."Relation Name"') AS paths(value);
 wanted := ARRAY['messages_'||to_char((anchor AT TIME ZONE 'UTC')-interval '1 month','"y"YYYY"m"MM'),
  'messages_'||to_char(anchor AT TIME ZONE 'UTC','"y"YYYY"m"MM'),
  'messages_'||to_char((anchor AT TIME ZONE 'UTC')+interval '1 month','"y"YYYY"m"MM')];
 IF names IS DISTINCT FROM wanted THEN RAISE EXCEPTION 'pruned relations: %, expected %',names,wanted; END IF;
 n := 0;
 FOR item IN SELECT value FROM jsonb_path_query(plan::jsonb,'strict $.** ? (exists (@."Index Name"))."Index Name"') AS paths(value) LOOP
  n := n+1;
  IF NOT EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid=to_regclass(item #>> '{}') AND
   inhparent='messages_conversation_recent_idx'::regclass) THEN RAISE EXCEPTION 'wrong index: %',item; END IF;
 END LOOP;
 IF n=0 OR EXISTS (SELECT 1 FROM jsonb_path_query(plan::jsonb,'strict $.** ? (exists (@."Node Type"))."Node Type"') AS paths(value)
  WHERE value #>> '{}' IN ('Sort','Seq Scan')) THEN RAISE EXCEPTION 'unordered plan: %',plan; END IF;
 SET CONSTRAINTS ALL IMMEDIATE;
 SET CONSTRAINTS ALL DEFERRED;
 -- 8. FK preflight precedes the owner TRUNCATE trigger.
 BEGIN
  TRUNCATE messages;
  RAISE EXCEPTION 'expected feature_not_supported';
 EXCEPTION WHEN feature_not_supported THEN NULL; END;
 BEGIN
  TRUNCATE messages, message_keys, attachments;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  TRUNCATE message_keys;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 part := to_regclass('messages_'||to_char(anchor AT TIME ZONE 'UTC','"y"YYYY"m"MM'));
 BEGIN
  EXECUTE format('TRUNCATE %s, message_keys',part);
  RAISE EXCEPTION 'expected feature_not_supported';
 EXCEPTION WHEN feature_not_supported THEN NULL; END; -- merged_into self-FK references the partition: the FK preflight comes first
 -- Regression checks: account/conversation consistency, missing targets and final provider IDs.
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,conversation_id,pending_recall_at)
  VALUES(gen_random_uuid(),a,ca,'cli_msg_id','wrong-placeholder-account',cv3,first_at);
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 -- Each provisional row has a valid own conversation/account; only its merge target differs.
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,merged_into_id,merged_into_sent_at)
  VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','other_device','webchat','text','wrong-merge-conversation',ts,mid,ts);
  SET CONSTRAINTS ALL IMMEDIATE;
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,merged_into_id,merged_into_sent_at)
  VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','other_device','webchat','text','wrong-merge-account',ts,account2_mid,ts);
  SET CONSTRAINTS ALL IMMEDIATE;
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;

 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at)
  VALUES(gen_random_uuid(),a,ts,cv,ca2,'inbound','customer','webchat','text','wrong-account',ts);
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,message_id,message_sent_at)
  VALUES(gen_random_uuid(),a,ca2,'zalo_msg_id','wrong-account',mid,ts);
  SET CONSTRAINTS ALL IMMEDIATE;
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,conversation_id,message_id,message_sent_at)
  VALUES(gen_random_uuid(),a,ca,'cli_msg_id','wrong-conversation',cv,mid,ts);
  SET CONSTRAINTS ALL IMMEDIATE;
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO message_keys(id,tenant_id,channel_account_id,kind,key,message_id,message_sent_at)
  VALUES(gen_random_uuid(),a,ca,'zalo_msg_id','dangling',gen_random_uuid(),ts);
  SET CONSTRAINTS ALL IMMEDIATE;
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,merged_into_id,merged_into_sent_at)
  VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','other_device','webchat','text','dangling-merge',ts,gen_random_uuid(),ts);
  SET CONSTRAINTS ALL IMMEDIATE;
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO messages(id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,content_kind,zalo_msg_id,received_at,merged_into_sent_at)
  VALUES(gen_random_uuid(),a,ts,cv,ca,'outbound','other_device','webchat','text','missing-merge-id',ts,ts);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE messages SET cli_msg_id='first-cli' WHERE id=mid;
 UPDATE messages SET cli_msg_id='first-cli',zalo_msg_id='dedupe' WHERE id=mid;
 BEGIN
  UPDATE messages SET cli_msg_id='second-cli' WHERE id=mid;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE messages SET cli_msg_id=NULL WHERE id=mid;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE messages SET zalo_msg_id='second-zalo' WHERE id=mid;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE messages SET zalo_msg_id=NULL WHERE id=mid;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 SET CONSTRAINTS ALL IMMEDIATE;
 SET CONSTRAINTS ALL DEFERRED;
 -- 9. FORCE RLS applies to the owner through parent and direct partition reads.
 PERFORM set_config('app.tenant_id',b::text,true);
 IF EXISTS (SELECT 1 FROM messages WHERE tenant_id=a) OR EXISTS (SELECT 1 FROM message_keys WHERE tenant_id=a) THEN
  RAISE EXCEPTION 'owner sees another tenant';
 END IF;
 EXECUTE format('SELECT count(*) FROM %s WHERE tenant_id=%L',part,a) INTO n;
 IF n<>0 THEN RAISE EXCEPTION 'partition leaks'; END IF;
END $suite$;
ROLLBACK;
