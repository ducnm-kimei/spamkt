-- S15-15a, migration 0099: channel contact storage, split column rights and zalo_sync source.
-- Owner-side contract, as s15_customer_global_ids.test.sql: spa_migrator cannot SET ROLE.
-- has_*_privilege checks the runtime-role denials (42501); writes exercise constraints under FORCE RLS.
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
 friend_id uuid := gen_random_uuid(); group_id uuid := gen_random_uuid(); link_id uuid := gen_random_uuid();
 r record; tbl regclass := 'public.channel_contacts'::regclass; got text; state text; cname text;
 actor text; priv text; col text; allowed boolean; n int;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'channel contacts suite must run as spa_migrator'; END IF;
 SELECT count(*) INTO n FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator';
 IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', tbl; END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' || polroles::regrole[]::text
  || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';') INTO got
  FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
 SELECT string_agg(attname, ',' ORDER BY attnum) INTO got
  FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'id,tenant_id,channel_account_id,kind,external_id,display_name,global_id,is_friend,member_count,last_synced_at,gone_at,history_pulled_at,excluded_at,excluded_by_user_id,customer_id,created_at,updated_at,alias_name,alias_synced_at,alias_changed_at,phone,phone_changed_at,phone_synced_at,account_status' THEN
  RAISE EXCEPTION '%: columns are %', tbl, got;
 END IF;
 IF EXISTS (SELECT 1 FROM pg_attribute c JOIN pg_attrdef d ON d.adrelid = c.attrelid AND d.adnum = c.attnum
  WHERE c.attrelid = tbl AND c.attname = 'id') THEN RAISE EXCEPTION 'id must come from the writer'; END IF;

 -- Exact effective rights, including allowed sync INSERT/UPDATE and forbidden customer/exclusion access.
 FOREACH actor IN ARRAY ARRAY['spa_app','spa_gateway','spa_platform','spa_relay'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   allowed := actor = 'spa_app' AND priv = 'SELECT';
   IF has_table_privilege(actor, tbl, priv) IS DISTINCT FROM allowed THEN
    RAISE EXCEPTION '%: unexpected table privilege % on %', actor, priv, tbl;
   END IF;
  END LOOP;
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
   FOR col IN SELECT attname::text FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped LOOP
    allowed := CASE WHEN actor = 'spa_app' THEN priv = 'SELECT' OR
      (priv = 'UPDATE' AND col = ANY (ARRAY['alias_synced_at','customer_id','excluded_at','excluded_by_user_id','updated_at','phone_synced_at']))
     WHEN actor = 'spa_gateway' THEN CASE priv
      WHEN 'SELECT' THEN col = ANY (ARRAY['tenant_id','id','channel_account_id','kind','external_id','alias_name','global_id','is_friend','last_synced_at','gone_at','history_pulled_at','excluded_at','alias_changed_at','phone','phone_changed_at','account_status'])
      WHEN 'INSERT' THEN col = ANY (ARRAY['tenant_id','id','channel_account_id','kind','external_id','display_name','alias_name','global_id','is_friend','member_count','last_synced_at','alias_changed_at','phone','phone_changed_at','account_status'])
      WHEN 'UPDATE' THEN col = ANY (ARRAY['display_name','alias_name','global_id','is_friend','member_count','last_synced_at','gone_at','history_pulled_at','updated_at','alias_changed_at','phone','phone_changed_at','account_status'])
      ELSE false END
     ELSE false END;
    IF has_column_privilege(actor, tbl, col, priv) IS DISTINCT FROM allowed THEN
     RAISE EXCEPTION '%: unexpected column privilege % on %.%', actor, priv, tbl, col;
    END IF;
   END LOOP;
  END LOOP;
 END LOOP;
 IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee = 0)
  OR EXISTS (SELECT 1 FROM pg_attribute c, aclexplode(c.attacl) x WHERE c.attrelid = tbl AND x.grantee = 0) THEN
  RAISE EXCEPTION 'PUBLIC must have no channel_contacts grants';
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('channel_contacts_pkey', true, '%USING btree (id)', NULL),
  ('channel_contacts_tenant_id_id_key', true, '%USING btree (tenant_id, id)', NULL),
  ('channel_contacts_account_key', true, '%USING btree (tenant_id, channel_account_id, kind, external_id)', NULL),
  ('channel_contacts_customer_idx', false, '%USING btree (tenant_id, customer_id)%', '(customer_id IS NOT NULL)'),
  ('channel_contacts_pending_idx', false, '%USING btree (tenant_id, channel_account_id, kind)%', '((customer_id IS NULL) AND (excluded_at IS NULL) AND (gone_at IS NULL))'),
  ('channel_contacts_alias_pending_idx', false, '%USING btree (tenant_id, channel_account_id, id)%', '(customer_id IS NOT NULL)')
 ) AS cases(name, is_unique, pattern, predicate) LOOP
  SELECT pg_get_indexdef(indexrelid) INTO got FROM pg_index
   WHERE indexrelid = format('public.%I', r.name)::regclass AND indisunique = r.is_unique
    AND pg_get_expr(indpred, indrelid) IS NOT DISTINCT FROM r.predicate;
  IF got IS NULL OR got NOT LIKE r.pattern THEN RAISE EXCEPTION '%: index is %', r.name, got; END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('channel_contacts_customer_link', 'public.channel_contacts_customer_link()'), ('no_truncate', 'public.refuse_truncate()')
 ) AS cases(name, function_name) LOOP
  SELECT count(*) INTO n FROM pg_trigger WHERE tgrelid = tbl AND tgname = r.name AND NOT tgisinternal
   AND tgfoid = r.function_name::regprocedure;
  IF n <> 1 THEN RAISE EXCEPTION '%: trigger % missing', tbl, r.name; END IF;
 END LOOP;
 SELECT count(*) INTO n FROM pg_proc WHERE oid = 'public.channel_contacts_customer_link()'::regprocedure
  AND NOT prosecdef AND proowner = 'spa_migrator'::regrole AND proconfig = ARRAY['search_path=pg_catalog'];
 IF n <> 1 THEN RAISE EXCEPTION 'channel_contacts_customer_link hardening differs'; END IF;
 FOREACH actor IN ARRAY ARRAY['spa_app','spa_gateway','spa_platform','spa_relay'] LOOP
  IF has_function_privilege(actor, 'public.channel_contacts_customer_link()'::regprocedure, 'EXECUTE') THEN
   RAISE EXCEPTION '%: may execute channel_contacts_customer_link', actor;
  END IF;
 END LOOP;

 -- Same fixture shape as S15-14a, including a customer created from the friend list.
 FOR r IN SELECT * FROM (VALUES (a, ba, aa, ca, oa, xa, ua), (b, bb, ab, cb, ob, xb, ub))
  AS fixtures(tenant, branch, account, customer, other_customer, third_customer, actor) LOOP
  PERFORM set_config('app.tenant_id', r.tenant::text, true);
  INSERT INTO tenants (id, tenant_id, name, slug) VALUES (r.tenant, r.tenant, 'Contacts', 'c-' || replace(r.tenant::text, '-', ''));
  INSERT INTO branches (id, tenant_id, name) VALUES (r.branch, r.tenant, 'Branch');
  INSERT INTO users (id, tenant_id, full_name, email) VALUES (r.actor, r.tenant, 'Actor', 'contacts@example.test');
  INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES (r.account, r.tenant, r.branch, 'zalo_personal');
  INSERT INTO customers (id, tenant_id, source)
   VALUES (r.customer, r.tenant, 'zalo_sync'), (r.other_customer, r.tenant, 'manual'),
    (r.third_customer, r.tenant, 'manual');
 END LOOP;
 PERFORM set_config('app.tenant_id', a::text, true);
 -- These columns are exactly the gateway's allowed sync INSERT projection.
 INSERT INTO channel_contacts (tenant_id, id, channel_account_id, kind, external_id, display_name, global_id, is_friend, member_count, last_synced_at)
  VALUES (a, friend_id, aa, 'user', 'friend_1', 'Friend', 'global_1', true, NULL, now()),
   (a, group_id, aa, 'group', 'group_1', 'Group', NULL, NULL, 3, now());
 UPDATE channel_contacts SET gone_at = now(), history_pulled_at = now() WHERE id = group_id;
 SELECT count(*) INTO n FROM channel_contacts WHERE id = group_id AND gone_at IS NOT NULL AND history_pulled_at IS NOT NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'group sync timestamps did not update'; END IF;
 -- A gateway-inserted friend (customer_id NULL) is linked once by the API, only to a live customer.
 INSERT INTO channel_contacts (tenant_id, id, channel_account_id, kind, external_id, display_name, global_id, is_friend, member_count, last_synced_at)
  VALUES (a, link_id, aa, 'user', 'linked_friend', '', 'global_2', true, NULL, now());
 UPDATE customers SET merged_into_id = oa, merged_at = now() WHERE id = xa;
 BEGIN
  UPDATE channel_contacts SET customer_id = xa, updated_at = now() WHERE id = link_id;
  RAISE EXCEPTION 'expected check_violation linking a merged customer';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  UPDATE channel_contacts SET customer_id = cb, updated_at = now() WHERE id = link_id;
  RAISE EXCEPTION 'expected check_violation linking another tenant customer';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 UPDATE channel_contacts SET customer_id = ca, updated_at = now() WHERE id = link_id;
 SELECT count(*) INTO n FROM channel_contacts WHERE id = link_id AND customer_id = ca;
 IF n <> 1 THEN RAISE EXCEPTION 'unlinked contact did not link to a live customer'; END IF;
 UPDATE channel_contacts SET customer_id = ca, updated_at = now() WHERE id = link_id;
 FOR r IN SELECT * FROM (VALUES
  (format('INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id, is_friend, last_synced_at) VALUES (gen_random_uuid(), %L, %L, ''user'', ''friend_1'', true, now())', a, aa), '23505', 'channel_contacts_account_key'),
  (format('INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id, is_friend, last_synced_at) VALUES (gen_random_uuid(), %L, %L, ''user'', ''foreign_account'', true, now())', a, ab), '23503', 'channel_contacts_account_fk'),
  (format('INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id, is_friend, customer_id, last_synced_at) VALUES (gen_random_uuid(), %L, %L, ''user'', ''foreign_customer'', true, %L, now())', a, aa, cb), '23503', 'channel_contacts_customer_fk'),
  (format('UPDATE channel_contacts SET excluded_at = now(), excluded_by_user_id = %L WHERE id = %L', ub, friend_id), '23503', 'channel_contacts_excluded_by_fk'),
  (format('UPDATE channel_contacts SET excluded_at = now() WHERE id = %L', friend_id), '23514', 'channel_contacts_exclusion_pair'),
  (format('UPDATE channel_contacts SET global_id = ''global_group'' WHERE id = %L', group_id), '23514', 'channel_contacts_kind_shape'),
  (format('UPDATE channel_contacts SET is_friend = true WHERE id = %L', group_id), '23514', 'channel_contacts_kind_shape'),
  (format('UPDATE channel_contacts SET member_count = 1 WHERE id = %L', friend_id), '23514', 'channel_contacts_kind_shape'),
  (format('UPDATE channel_contacts SET history_pulled_at = now() WHERE id = %L', friend_id), '23514', 'channel_contacts_kind_shape'),
  (format('UPDATE channel_contacts SET is_friend = NULL WHERE id = %L', friend_id), '23514', 'channel_contacts_kind_shape'),
  (format('UPDATE channel_contacts SET kind = ''other'' WHERE id = %L', friend_id), '23514', 'channel_contacts_kind'),
  (format('UPDATE channel_contacts SET external_id = ''has space'' WHERE id = %L', friend_id), '23514', 'channel_contacts_external_id'),
  (format('UPDATE channel_contacts SET external_id = repeat(''x'', 65) WHERE id = %L', friend_id), '23514', 'channel_contacts_external_id'),
  (format('UPDATE channel_contacts SET display_name = repeat(''x'', 2001) WHERE id = %L', friend_id), '23514', 'channel_contacts_display_name'),
  (format('UPDATE channel_contacts SET alias_name = repeat(''x'', 201) WHERE id = %L', friend_id), '23514', 'channel_contacts_alias_name_length'),
  (format('UPDATE channel_contacts SET alias_name = ''   '' WHERE id = %L', friend_id), '23514', 'channel_contacts_alias_name_length'),
  (format('UPDATE channel_contacts SET phone = ''0912345678'' WHERE id = %L', friend_id), '23514', 'channel_contacts_phone'),
  (format('UPDATE channel_contacts SET phone = ''+84912345678'' WHERE id = %L', group_id), '23514', 'channel_contacts_phone'),
  (format('UPDATE channel_contacts SET global_id = ''has space'' WHERE id = %L', friend_id), '23514', 'channel_contacts_global_id'),
  (format('UPDATE channel_contacts SET member_count = -1 WHERE id = %L', group_id), '23514', 'channel_contacts_member_count'),
  (format('UPDATE channel_contacts SET customer_id = %L WHERE id = %L', oa, link_id), '23514', ''),
  (format('UPDATE channel_contacts SET customer_id = NULL WHERE id = %L', link_id), '23514', ''),
  (format('INSERT INTO customers (id, tenant_id, source) VALUES (gen_random_uuid(), %L, ''x'')', a), '23514', 'customers_source'),
  ('TRUNCATE channel_contacts', '42501', '')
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
 UPDATE channel_contacts SET display_name = repeat('x', 200) WHERE id = friend_id;
 UPDATE channel_contacts SET display_name = repeat('x', 2000) WHERE id = friend_id;
 SELECT count(*) INTO n FROM channel_contacts WHERE id = friend_id AND char_length(display_name) = 2000;
 IF n <> 1 THEN RAISE EXCEPTION 'long Zalo display name was not accepted'; END IF;
 UPDATE channel_contacts SET alias_name = repeat('x', 200) WHERE id = friend_id;
 SELECT count(*) INTO n FROM channel_contacts WHERE id = friend_id AND char_length(alias_name) = 200;
 IF n <> 1 THEN RAISE EXCEPTION 'long Zalo alias was not accepted'; END IF;
 UPDATE channel_contacts SET alias_name = NULL WHERE id = friend_id;
 UPDATE channel_contacts SET excluded_at = now(), excluded_by_user_id = ua, updated_at = now() WHERE id = friend_id;
 SELECT count(*) INTO n FROM channel_contacts WHERE id = friend_id AND excluded_at IS NOT NULL AND excluded_by_user_id = ua;
 IF n <> 1 THEN RAISE EXCEPTION 'paired exclusion did not update'; END IF;
 UPDATE customers SET merged_into_id = oa, merged_at = now() WHERE id = ca;
 BEGIN
  UPDATE channel_contacts SET customer_id = xa WHERE id = link_id;
  RAISE EXCEPTION 'expected check_violation moving away from the merge target';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  UPDATE channel_contacts SET customer_id = NULL WHERE id = link_id;
  RAISE EXCEPTION 'expected check_violation clearing a merged link';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 UPDATE channel_contacts SET customer_id = oa, updated_at = now() WHERE id = link_id;
 SELECT count(*) INTO n FROM channel_contacts WHERE id = link_id AND customer_id = oa;
 IF n <> 1 THEN RAISE EXCEPTION 'contact did not follow the merge target'; END IF;

 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO n FROM channel_contacts;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B reads tenant A contacts'; END IF;
 BEGIN
  INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id, is_friend, last_synced_at)
   VALUES (gen_random_uuid(), a, aa, 'user', 'cross_tenant', true, now());
  RAISE EXCEPTION 'expected tenant WITH CHECK denial';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 PERFORM set_config('app.tenant_id', '', true);
 BEGIN
  PERFORM count(*) FROM channel_contacts;
  RAISE EXCEPTION 'expected missing tenant id';
 EXCEPTION WHEN invalid_text_representation OR undefined_object THEN NULL;
 END;
END $suite$;
ROLLBACK;
