-- S2-04, migration 0033: owner-side schema contract, always rolled back.
-- 1. Catalog: exact owner, RLS, policies, table/column grants, triggers, columns and constraints.
-- 2. CHECKs, tenant-leading FKs, Q-07 identity uniqueness, group threads and read keys.
-- 3. TRUNCATE guards, including every referencing table where required.
-- 4. FORCE RLS hides tenant A from owner context B.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ca1 uuid := gen_random_uuid(); ca2 uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 c1 uuid := gen_random_uuid(); c2 uuid := gen_random_uuid(); c3 uuid := gen_random_uuid();
 cv uuid := gen_random_uuid(); grp uuid := gen_random_uuid();
 tbl regclass; got text; expected text; n int; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.customers'::regclass, 'public.customer_identities'::regclass,
  'public.customer_assignees'::regclass, 'public.conversations'::regclass, 'public.conversation_reads'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- 1. Catalog.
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
  expected := CASE WHEN tbl IN ('public.customer_assignees'::regclass, 'public.customer_identities'::regclass) THEN 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT'
   ELSE 'spa_app:INSERT,spa_app:SELECT' END;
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
  expected := CASE tbl
   WHEN 'public.customers'::regclass THEN 'merge_guard:customers_merge_guard(),no_truncate:refuse_truncate(),source_guard:customers_source_guard()'
   WHEN 'public.customer_identities'::regclass THEN 'customer_follows_merge:customer_follows_merge(),delete_guard:customer_identities_delete_guard(),no_truncate:refuse_truncate()'
   WHEN 'public.conversations'::regclass THEN 'customer_follows_merge:customer_follows_merge(),no_truncate:refuse_truncate()'
   ELSE 'no_truncate:refuse_truncate()' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: triggers are %', tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
  expected := CASE tbl
   WHEN 'public.customers'::regclass THEN 'id,tenant_id,display_name,source,created_at,updated_at,full_name,birth_date,gender,address,tier,stage,custom_fields,merged_into_id,merged_at,version,name_fold,provisional,nickname,customer_code,nickname_fold'
   WHEN 'public.customer_identities'::regclass THEN 'id,tenant_id,customer_id,kind,channel_account_id,value,value_bidx,display_name,created_at,updated_at,phone_tail'
   WHEN 'public.customer_assignees'::regclass THEN 'tenant_id,customer_id,user_id,kind,assigned_by,created_at,updated_at'
   WHEN 'public.conversations'::regclass THEN 'id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status,status_at,last_message_at,last_message_id,last_message_preview,last_message_direction,last_inbound_at,created_at,updated_at,awaiting_reply_since,sla_notified_since'
   WHEN 'public.conversation_reads'::regclass THEN 'tenant_id,conversation_id,user_id,last_read_at,created_at,updated_at'
  END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: columns are %', tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
  expected := CASE tbl
   WHEN 'public.customers'::regclass THEN 'customers_address_length,customers_custom_fields_object,customers_custom_fields_size,customers_customer_code_length,customers_display_name_length,customers_full_name_length,customers_gender,customers_merged_into_fk,customers_merged_pair,customers_nickname_length,customers_not_merged_into_self,customers_pkey,customers_source,customers_stage,customers_tenant_id_id_key,customers_tier,customers_version_positive'
   WHEN 'public.customer_identities'::regclass THEN 'customer_identities_bidx_length,customer_identities_channel_account_fk,customer_identities_customer_fk,customer_identities_display_name_length,customer_identities_kind,customer_identities_phone_has_bidx,customer_identities_phone_value,customer_identities_pkey,customer_identities_tenant_id_id_key,customer_identities_zalo_uid_has_account,customer_identities_zalo_uid_value'
   WHEN 'public.customer_assignees'::regclass THEN 'customer_assignees_assigned_by_fk,customer_assignees_customer_fk,customer_assignees_kind,customer_assignees_pkey,customer_assignees_user_fk'
   WHEN 'public.conversations'::regclass THEN 'conversations_awaiting_user_only,conversations_channel_account_fk,conversations_customer_fk,conversations_customer_matches_thread,conversations_last_direction,conversations_pkey,conversations_preview_length,conversations_status,conversations_tenant_id_id_key,conversations_thread_id_length,conversations_thread_key,conversations_thread_type,conversations_title_group_only,conversations_title_length'
   WHEN 'public.conversation_reads'::regclass THEN 'conversation_reads_conversation_fk,conversation_reads_pkey,conversation_reads_user_fk'
  END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: constraints are %', tbl, got; END IF;
 END LOOP;
 -- Provider names/titles use messaging.ts optionalTextSchema's 2000-code-point limit.
 SELECT count(*) INTO n FROM pg_constraint
  WHERE conrelid = ANY(tables)
   AND conname IN ('customers_display_name_length', 'customer_identities_display_name_length', 'conversations_title_length')
   AND position('2000' IN pg_get_expr(conbin, conrelid)) > 0;
 IF n <> 3 THEN RAISE EXCEPTION 'provider text CHECK limits must all be 2000'; END IF;
 -- DESC without a NULLS override means NULLS FIRST (indoption DESC | NULLS_FIRST = 3).
 SELECT count(*) INTO n FROM pg_index
  WHERE indexrelid IN ('public.conversations_branch_recent_idx'::regclass,
   'public.conversations_recent_idx'::regclass, 'public.conversations_account_recent_idx'::regclass)
   AND indoption::text = CASE WHEN indexrelid = 'public.conversations_recent_idx'::regclass
    THEN '0 3 3' ELSE '0 0 3 3' END;
 IF n <> 3 THEN RAISE EXCEPTION 'conversation cursor indexes must match default DESC null ordering'; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT c.relname || '.' || col.attname || ':' || pg_get_userbyid(a.grantee) || ':' ||
   a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c JOIN pg_attribute col ON col.attrelid = c.oid, aclexplode(col.attacl) a
   WHERE c.oid = ANY (tables) AND NOT col.attisdropped) AS acl;
 IF got IS DISTINCT FROM
  'conversation_reads.last_read_at:spa_app:UPDATE,'
  'conversation_reads.updated_at:spa_app:UPDATE,'
  'conversations.awaiting_reply_since:spa_app:UPDATE,'
  'conversations.customer_id:spa_app:UPDATE,'
  'conversations.last_inbound_at:spa_app:UPDATE,'
  'conversations.last_message_at:spa_app:UPDATE,'
  'conversations.last_message_direction:spa_app:UPDATE,'
  'conversations.last_message_id:spa_app:UPDATE,'
  'conversations.last_message_preview:spa_app:UPDATE,'
  'conversations.sla_notified_since:spa_app:UPDATE,'
  'conversations.status:spa_app:UPDATE,'
  'conversations.status_at:spa_app:UPDATE,'
  'conversations.title:spa_app:UPDATE,'
  'conversations.updated_at:spa_app:UPDATE,'
  'customer_identities.customer_id:spa_app:UPDATE,'
  'customer_identities.display_name:spa_app:UPDATE,'
  'customer_identities.updated_at:spa_app:UPDATE,'
  'customers.address:spa_app:UPDATE,'
  'customers.birth_date:spa_app:UPDATE,'
  'customers.custom_fields:spa_app:UPDATE,'
  'customers.customer_code:spa_app:UPDATE,'
  'customers.display_name:spa_app:UPDATE,'
  'customers.full_name:spa_app:UPDATE,'
  'customers.gender:spa_app:UPDATE,'
  'customers.merged_at:spa_app:UPDATE,'
  'customers.merged_into_id:spa_app:UPDATE,'
  'customers.nickname:spa_app:UPDATE,'
  'customers.provisional:spa_app:UPDATE,'
  'customers.source:spa_app:UPDATE,'
  'customers.stage:spa_app:UPDATE,'
  'customers.tier:spa_app:UPDATE,'
  'customers.updated_at:spa_app:UPDATE,'
  'customers.version:spa_app:UPDATE'
 THEN RAISE EXCEPTION 'customer/conversation column ACL is %', got; END IF;

 -- 2. Fixtures are written under each tenant's own context, including the owner.
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Conversation B','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'B');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'B','b@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (cb,b,bb,'zalo_personal');
 INSERT INTO customers (id,tenant_id,source) VALUES (c3,b,'zalo');
 INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value)
  VALUES (gen_random_uuid(),b,c3,'zalo_uid',cb,'same');
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Conversation A','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'A'),(ba2,a,'A2');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'A','a@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind)
  VALUES (ca1,a,ba,'zalo_personal'),(ca2,a,ba,'zalo_personal');
 INSERT INTO customers (id,tenant_id,source) VALUES (c1,a,'zalo'),(c2,a,'zalo');
 -- Boundaries: names and group titles accepted at 2000, rejected at 2001.
 UPDATE customers SET display_name = repeat('x',2000) WHERE id = c1;
 INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value,display_name)
  VALUES (gen_random_uuid(),a,c1,'zalo_uid',ca1,'long-name',repeat('x',2000));
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,title,status_at,last_message_at)
  VALUES (gen_random_uuid(),a,ca1,ba,'group','long-title',repeat('x',2000),now(),now());
 BEGIN
  UPDATE customers SET display_name = repeat('x',2001) WHERE id = c1;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 -- S29-01, migration 0123: nickname (Zalo alias) and nullable customer_code bounds.
 UPDATE customers SET nickname = repeat('x',200), customer_code = repeat('y',50) WHERE id = c1;
 SELECT count(*) INTO n FROM customers WHERE id = c1 AND nickname = repeat('x',200) AND customer_code = repeat('y',50);
 IF n <> 1 THEN RAISE EXCEPTION 'nickname/customer_code bounds refused'; END IF;
 UPDATE customers SET nickname = NULL, customer_code = NULL WHERE id = c1;
 FOR got IN SELECT * FROM unnest(ARRAY[
  'nickname', 'customer_code'
 ]) LOOP
  BEGIN
   EXECUTE format('UPDATE customers SET %I = repeat(''x'', %s) WHERE id = %L', got,
     CASE got WHEN 'nickname' THEN 201 ELSE 51 END, c1);
   RAISE EXCEPTION 'expected check_violation for %', got;
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
   EXECUTE format('UPDATE customers SET %I = ''   '' WHERE id = %L', got, c1);
   RAISE EXCEPTION 'expected check_violation for blank %', got;
  EXCEPTION WHEN check_violation THEN NULL; END;
 END LOOP;
 BEGIN
  UPDATE customer_identities SET display_name = repeat('x',2001) WHERE tenant_id = a AND value = 'long-name';
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE conversations SET title = repeat('x',2001) WHERE tenant_id = a AND thread_id = 'long-title';
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO customers (id,tenant_id,source) VALUES (gen_random_uuid(),a,'x');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO customers (id,tenant_id,source,display_name) VALUES (gen_random_uuid(),a,'zalo','');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value,value_bidx) VALUES (gen_random_uuid(),a,c1,'zalo_uid',NULL,'same',NULL);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value,value_bidx) VALUES (gen_random_uuid(),a,c1,'phone',NULL,'+84901234567',NULL);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value,value_bidx) VALUES (gen_random_uuid(),a,c1,'phone',NULL,'+84901234567',decode(repeat('aa',31),'hex'));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value,value_bidx) VALUES (gen_random_uuid(),a,c1,'phone',NULL,'0901234567',decode(repeat('aa',32),'hex'));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value,value_bidx) VALUES (gen_random_uuid(),a,c1,'zalo_uid',ca1,repeat('x',129),NULL);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 -- Q-07: two accounts of A and B's account accept the same uid independently.
 INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value,value_bidx) VALUES (gen_random_uuid(),a,c1,'zalo_uid',ca1,'same',NULL);
 INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value,value_bidx) VALUES (gen_random_uuid(),a,c2,'zalo_uid',ca2,'same',NULL);
 BEGIN
  INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value,value_bidx) VALUES (gen_random_uuid(),a,c2,'zalo_uid',ca1,'same',NULL);
  RAISE EXCEPTION 'expected unique_violation';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  INSERT INTO customer_identities (id,tenant_id,customer_id,kind,channel_account_id,value,value_bidx) VALUES (gen_random_uuid(),a,c1,'zalo_uid',cb,'same',NULL);
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO customer_assignees (tenant_id,customer_id,user_id,kind) VALUES (a,c1,ua,'x');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO customer_assignees (tenant_id,customer_id,user_id,kind) VALUES (a,c1,ub,'sale');
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 INSERT INTO customer_assignees (tenant_id,customer_id,user_id,kind,assigned_by) VALUES (a,c1,ua,'sale',ua);
 BEGIN
  INSERT INTO customer_assignees (tenant_id,customer_id,user_id,kind) VALUES (a,c1,ua,'doctor');
  RAISE EXCEPTION 'expected unique_violation';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status_at,last_message_at) VALUES (gen_random_uuid(),a,ca1,ba,'user','thread',NULL,NULL,now(),now());
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status_at,last_message_at) VALUES (gen_random_uuid(),a,ca1,ba,'group','thread',c1,NULL,now(),now());
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status_at,last_message_at) VALUES (gen_random_uuid(),a,ca1,ba,'user','thread',c1,'title',now(),now());
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status_at,last_message_at) VALUES (cv,a,ca1,ba,'user','thread',c1,NULL,now(),now());
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status_at,last_message_at) VALUES (grp,a,ca1,ba,'group','thread',NULL,'Group',now(),now());
 IF NOT EXISTS (SELECT 1 FROM conversations WHERE id=grp AND status='new' AND customer_id IS NULL AND title='Group') THEN RAISE EXCEPTION 'group/default status differs'; END IF;
 BEGIN
  INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status_at,last_message_at) VALUES (gen_random_uuid(),a,ca1,ba2,'user','other',c1,NULL,now(),now());
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status_at,last_message_at) VALUES (gen_random_uuid(),a,ca1,ba,'user','thread',c1,NULL,now(),now());
  RAISE EXCEPTION 'expected unique_violation';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status_at,last_message_at,last_message_preview) VALUES (gen_random_uuid(),a,ca1,ba,'user','preview',c1,NULL,now(),now(),repeat('x',101));
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status_at,last_message_at,last_message_direction) VALUES (gen_random_uuid(),a,ca1,ba,'user','direction',c1,NULL,now(),now(),'x');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,title,status_at,last_message_at,status) VALUES (gen_random_uuid(),a,ca1,ba,'user','status',c1,NULL,now(),now(),'closed');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO conversation_reads (tenant_id,conversation_id,user_id,last_read_at) VALUES (a,cv,ub,now());
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 INSERT INTO conversation_reads (tenant_id,conversation_id,user_id,last_read_at) VALUES (a,cv,ua,now());
 BEGIN
  INSERT INTO conversation_reads (tenant_id,conversation_id,user_id,last_read_at) VALUES (a,cv,ua,now());
  RAISE EXCEPTION 'expected unique_violation';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 -- 3. Include referencing tables so PostgreSQL reaches the guard before FK refusal.
 BEGIN
    TRUNCATE customers, customer_orders, customer_order_items, customer_payments, customer_order_returns, customer_accounts, customer_credentials, customer_verification_codes, customer_verification_tickets, customer_sessions, customer_push_subscriptions, opt_outs, opt_out_events, consents, customer_clinical_notes, customer_clinical_profiles, customer_clinical_photos, customer_tags, customer_notes, customer_merges, customer_phone_claims, customer_global_ids, channel_contacts, customer_identity_conflicts, customer_identities, customer_assignees, conversations, conversation_reads, messages, message_keys, attachments, customer_assignee_events, conversation_response_events, internal_notes, internal_note_mentions, notifications, appointments, appointment_reminders, appointment_status_history, booking_links, appointment_holds, campaign_recipients, campaign_enrollments, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_packages, customer_package_items, customer_package_usages, customer_clinical_session_metrics, customer_clinical_visibility, customer_import_rows, calls;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
    TRUNCATE conversations, conversation_reads, messages, message_keys, attachments, customer_assignee_events, conversation_response_events, internal_notes, internal_note_mentions, notifications, booking_links, appointment_holds, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes, campaign_recipients, campaign_enrollments, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_package_usages, customer_clinical_photos, customer_clinical_session_metrics;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  TRUNCATE customer_identities;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  TRUNCATE customer_assignees;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  TRUNCATE conversation_reads;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 -- 4. All five tables contain A rows; FORCE RLS hides them from B even as owner.
 PERFORM set_config('app.tenant_id', b::text, true);
 FOREACH tbl IN ARRAY tables LOOP
  EXECUTE format('SELECT count(*) FROM %s WHERE tenant_id = $1', tbl) INTO n USING a;
  IF n <> 0 THEN RAISE EXCEPTION '%: tenant A leaked to B', tbl; END IF;
 END LOOP;
END $suite$;
ROLLBACK;
