-- S6-04a: owner-side catalog, constraints, tenant isolation and TRUNCATE guard of
-- campaign_recipients (migration 0069). Runtime role probes (spa_app, spa_platform, spa_gateway,
-- spa_relay) live in migration.test.ts. Run as spa_migrator and always roll back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 tbl constant regclass := 'public.campaign_recipients'::regclass;
 tenant uuid := gen_random_uuid(); other uuid := gen_random_uuid();
 b1 uuid := gen_random_uuid(); b2 uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 marketer uuid := gen_random_uuid(); u_user uuid := gen_random_uuid();
 a1 uuid := gen_random_uuid(); a2 uuid := gen_random_uuid(); ua uuid := gen_random_uuid();
 segment uuid := gen_random_uuid(); u_segment uuid := gen_random_uuid();
 c1 uuid := gen_random_uuid(); uc uuid := gen_random_uuid();
 k1 uuid := gen_random_uuid(); k2 uuid := gen_random_uuid(); k3 uuid := gen_random_uuid();
 uk uuid := gen_random_uuid();
 v1 uuid := gen_random_uuid(); v2 uuid := gen_random_uuid(); v3 uuid := gen_random_uuid();
 uv uuid := gen_random_uuid();
 first_id uuid := gen_random_uuid();
 r record; got text; role_name text;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Catalog: owner, ENABLE + FORCE RLS, the one tenant policy, table and column ACL.
 IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
  RAISE EXCEPTION 'campaign_recipients: owner or ENABLE/FORCE RLS differs';
 END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
  polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
  INTO got FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
  RAISE EXCEPTION 'campaign_recipients: policies are %', got;
 END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) AS acl;
 IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN
  RAISE EXCEPTION 'campaign_recipients: table ACL is %', got;
 END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = tbl) AS acl;
 IF got IS DISTINCT FROM 'decided_at:spa_app:UPDATE,message_id:spa_app:UPDATE,message_sent_at:spa_app:UPDATE,queued_at:spa_app:UPDATE,reason_code:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE' THEN
  RAISE EXCEPTION 'campaign_recipients: column ACL is %', got;
 END IF;

 -- Other roles: no access at all.
 FOREACH role_name IN ARRAY ARRAY['spa_platform', 'spa_gateway', 'spa_relay'] LOOP
  IF has_table_privilege(role_name, tbl, 'SELECT') OR has_table_privilege(role_name, tbl, 'INSERT')
   OR has_table_privilege(role_name, tbl, 'UPDATE') OR has_table_privilege(role_name, tbl, 'DELETE') THEN
   RAISE EXCEPTION 'campaign_recipients: % has a table privilege', role_name;
  END IF;
 END LOOP;
 -- spa_app: no DELETE; identity columns fixed after INSERT; state columns updatable.
 IF has_table_privilege('spa_app', tbl, 'DELETE') THEN
  RAISE EXCEPTION 'campaign_recipients: spa_app has DELETE';
 END IF;
 FOREACH role_name IN ARRAY ARRAY['customer_id', 'conversation_id', 'campaign_id', 'channel_account_id', 'tenant_id', 'id'] LOOP
  IF has_column_privilege('spa_app', tbl, role_name, 'UPDATE') THEN
   RAISE EXCEPTION 'campaign_recipients: spa_app may UPDATE %', role_name;
  END IF;
 END LOOP;
 IF NOT has_column_privilege('spa_app', tbl, 'status', 'UPDATE') THEN
  RAISE EXCEPTION 'campaign_recipients: spa_app cannot UPDATE status';
 END IF;

 -- Columns: exactly the erd.md set.
 SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull::text, ',' ORDER BY attnum)
  INTO got FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'id:uuid:true,tenant_id:uuid:true,campaign_id:uuid:true,channel_account_id:uuid:true,customer_id:uuid:true,conversation_id:uuid:false,status:text:true,reason_code:text:false,message_id:uuid:false,message_sent_at:timestamp with time zone:false,queued_at:timestamp with time zone:false,decided_at:timestamp with time zone:false,created_at:timestamp with time zone:true,updated_at:timestamp with time zone:true' THEN
  RAISE EXCEPTION 'campaign_recipients: columns are %', got;
 END IF;

 FOR r IN SELECT * FROM (VALUES
  ('campaign_recipients_pkey', 'PRIMARY KEY (id)'),
  ('campaign_recipients_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('campaign_recipients_campaign_customer_key', 'UNIQUE (tenant_id, campaign_id, customer_id)'),
  ('campaign_recipients_campaign_fk', 'FOREIGN KEY (tenant_id, campaign_id, channel_account_id) REFERENCES campaigns(tenant_id, id, channel_account_id)'),
  ('campaign_recipients_customer_fk', 'FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id)'),
  ('campaign_recipients_conversation_fk', 'FOREIGN KEY (tenant_id, conversation_id, channel_account_id) REFERENCES conversations(tenant_id, id, channel_account_id)'),
  ('campaign_recipients_reason_code_format', 'CHECK ((reason_code ~ ''^[a-z][a-z0-9_]{0,39}$''::text))')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint WHERE conrelid = tbl AND conname = r.name;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got
  FROM pg_constraint WHERE conrelid = tbl AND contype = 'c';
 IF got IS DISTINCT FROM 'campaign_recipients_conversation_required,campaign_recipients_decided_at,campaign_recipients_message_pair,campaign_recipients_queued_at,campaign_recipients_reason_code_format,campaign_recipients_reason_required,campaign_recipients_status' THEN
  RAISE EXCEPTION 'campaign_recipients: checks are %', got;
 END IF;
 IF (SELECT count(*) FROM pg_constraint WHERE conrelid = tbl) <> 13 THEN
  RAISE EXCEPTION 'campaign_recipients: unexpected constraint count';
 END IF;

 IF (SELECT count(*) FROM pg_index WHERE indrelid = tbl) <> 7 THEN
  RAISE EXCEPTION 'campaign_recipients: expected three key indexes and four lookup indexes';
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('campaign_recipients_campaign_status_idx', 'CREATE INDEX campaign_recipients_campaign_status_idx ON public.campaign_recipients USING btree (tenant_id, campaign_id, status)'),
  ('campaign_recipients_customer_queued_idx', 'CREATE INDEX campaign_recipients_customer_queued_idx ON public.campaign_recipients USING btree (tenant_id, customer_id, queued_at) WHERE (status = ANY (ARRAY[''queued''::text, ''sent''::text]))'),
  ('campaign_recipients_conversation_idx', 'CREATE INDEX campaign_recipients_conversation_idx ON public.campaign_recipients USING btree (tenant_id, conversation_id, channel_account_id) WHERE (conversation_id IS NOT NULL)'),
  ('campaign_recipients_message_idx', 'CREATE INDEX campaign_recipients_message_idx ON public.campaign_recipients USING btree (tenant_id, message_id) WHERE (message_id IS NOT NULL)')
 ) AS v(name, def) LOOP
  SELECT pg_get_indexdef(c.oid) INTO got FROM pg_class c WHERE c.relname = r.name AND c.relnamespace = 'public'::regnamespace;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: index is %', r.name, got; END IF;
 END LOOP;

 -- Triggers: only no_truncate (statement).
 SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") INTO got
  FROM pg_trigger WHERE tgrelid = tbl AND NOT tgisinternal AND tgenabled = 'O';
 IF got IS DISTINCT FROM 'no_truncate' THEN
  RAISE EXCEPTION 'campaign_recipients: triggers are %', got;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = tbl AND t.tgname = 'no_truncate'
  AND pg_get_triggerdef(t.oid) LIKE 'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.campaign_recipients FOR EACH STATEMENT EXECUTE FUNCTION %refuse_truncate()') THEN
  RAISE EXCEPTION 'campaign_recipients: no_truncate definition differs';
 END IF;

 -- Fixture: two tenants (owner is still subject to FORCE RLS: set the tenant each time).
 PERFORM set_config('app.tenant_id', other::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (other,other,'Other','s-' || replace(other::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ub,other,'Other branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (u_user,other,'Other','other-marketer@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (ua,other,ub,'zalo_personal');
 INSERT INTO segments (id,tenant_id,branch_id,name,filter,filter_version,created_by)
  VALUES (u_segment,other,ub,'VIP','{}',1,u_user);
 INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,segment_id,template,created_by)
  VALUES (uc,other,ub,ua,'Other',u_segment,'Hi',u_user);
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (uk,other,ub,'zalo');
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
  VALUES (uv,other,ua,ub,'user','u-thread',uk,now(),now());
 INSERT INTO campaign_recipients (id,tenant_id,campaign_id,channel_account_id,customer_id,conversation_id)
  VALUES (gen_random_uuid(),other,uc,ua,uk,uv);

 PERFORM set_config('app.tenant_id', tenant::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (tenant,tenant,'Test','s-' || replace(tenant::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (b1,tenant,'Branch 1'),(b2,tenant,'Branch 2');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (marketer,tenant,'Marketer','marketer@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind)
  VALUES (a1,tenant,b1,'zalo_personal'),(a2,tenant,b2,'zalo_personal');
 INSERT INTO segments (id,tenant_id,branch_id,name,filter,filter_version,created_by)
  VALUES (segment,tenant,b1,'VIP','{}',1,marketer);
 INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,segment_id,template,created_by)
  VALUES (c1,tenant,b1,a1,'Campaign',segment,'Hello',marketer);
 INSERT INTO customers (id,tenant_id,primary_branch_id,source)
  VALUES (k1,tenant,b1,'zalo'),(k2,tenant,b1,'zalo'),(k3,tenant,b1,'zalo');
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
  VALUES (v1,tenant,a1,b1,'user','k1-a1',k1,now(),now()),
         (v2,tenant,a2,b2,'user','k1-a2',k1,now(),now()),
         (v3,tenant,a1,b1,'user','k3-a1',k3,now(),now());

 -- A pending recipient with its conversation on the campaign's account; defaults applied.
 INSERT INTO campaign_recipients (id,tenant_id,campaign_id,channel_account_id,customer_id,conversation_id)
  VALUES (first_id,tenant,c1,a1,k1,v1);
 IF NOT EXISTS (SELECT 1 FROM campaign_recipients WHERE id = first_id AND status = 'pending'
  AND reason_code IS NULL AND message_id IS NULL AND queued_at IS NULL AND decided_at IS NULL
  AND created_at IS NOT NULL AND updated_at IS NOT NULL) THEN
  RAISE EXCEPTION 'campaign_recipients: pending row differs';
 END IF;
 -- Unique (tenant_id, campaign_id, customer_id): a second row for the same customer is refused.
 BEGIN
  INSERT INTO campaign_recipients (id,tenant_id,campaign_id,channel_account_id,customer_id,conversation_id)
   VALUES (gen_random_uuid(),tenant,c1,a1,k1,v1);
  RAISE EXCEPTION 'expected unique_violation';
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
  IF got IS DISTINCT FROM 'campaign_recipients_campaign_customer_key' THEN
   RAISE EXCEPTION 'expected campaign_recipients_campaign_customer_key, got %', got;
  END IF;
 END;

 -- Foreign keys: conversation of another account, account not the campaign's, other tenant.
 FOR r IN SELECT * FROM (VALUES
  (a1, k2, v2, 'campaign_recipients_conversation_fk'),
  (a2, k2, v2, 'campaign_recipients_campaign_fk'),
  (a1, uk, v1, 'campaign_recipients_customer_fk'),
  (a1, k2, uv, 'campaign_recipients_conversation_fk')
 ) AS v(acc, cust, conv, name) LOOP
  BEGIN
   INSERT INTO campaign_recipients (id,tenant_id,campaign_id,channel_account_id,customer_id,conversation_id)
    VALUES (gen_random_uuid(),tenant,c1,r.acc,r.cust,r.conv);
   RAISE EXCEPTION 'expected foreign_key_violation %', r.name;
  EXCEPTION WHEN foreign_key_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got IS DISTINCT FROM r.name THEN RAISE EXCEPTION 'expected %, got %', r.name, got; END IF;
  END;
 END LOOP;

 -- A skipped recipient may have no conversation (no 1-1 thread on the account).
 INSERT INTO campaign_recipients (id,tenant_id,campaign_id,channel_account_id,customer_id,status,reason_code,decided_at)
  VALUES (gen_random_uuid(),tenant,c1,a1,k2,'skipped','no_thread',now());

 -- Checks (customer k3 never gets a row, so only the named check can fire).
 FOR r IN SELECT * FROM (VALUES
  (NULL::uuid, 'pending', NULL::text, NULL::timestamptz, NULL::timestamptz, NULL::uuid, 'campaign_recipients_conversation_required'),
  (NULL, 'skipped', NULL, NULL, now(), NULL, 'campaign_recipients_reason_required'),
  (v3, 'failed', NULL, now(), now(), NULL, 'campaign_recipients_reason_required'),
  (NULL, 'skipped', 'Bad Code', NULL, now(), NULL, 'campaign_recipients_reason_code_format'),
  (v3, 'bogus', NULL, NULL, NULL, NULL, 'campaign_recipients_status'),
  (v3, 'queued', NULL, NULL, NULL, NULL, 'campaign_recipients_queued_at'),
  (v3, 'sent', NULL, now(), NULL, NULL, 'campaign_recipients_decided_at'),
  (v3, 'pending', NULL, NULL, now(), NULL, 'campaign_recipients_decided_at'),
  (v3, 'pending', NULL, NULL, NULL, gen_random_uuid(), 'campaign_recipients_message_pair')
 ) AS v(conv, st, code, q, d, msg, name) LOOP
  BEGIN
   INSERT INTO campaign_recipients (id,tenant_id,campaign_id,channel_account_id,customer_id,conversation_id,status,reason_code,queued_at,decided_at,message_id)
    VALUES (gen_random_uuid(),tenant,c1,a1,k3,r.conv,r.st,r.code,r.q,r.d,r.msg);
   RAISE EXCEPTION 'expected check_violation %', r.name;
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got IS DISTINCT FROM r.name THEN RAISE EXCEPTION 'expected %, got %', r.name, got; END IF;
  END;
 END LOOP;

 -- State transitions on the state columns: pending -> queued -> sent with the message pair.
 UPDATE campaign_recipients SET status = 'queued', queued_at = now(), updated_at = now() WHERE id = first_id;
 UPDATE campaign_recipients SET status = 'sent', message_id = gen_random_uuid(), message_sent_at = now(),
  decided_at = now(), updated_at = now() WHERE id = first_id;

 -- RLS: tenant only sees its own rows; under the other tenant none of this tenant's rows show.
 IF (SELECT count(*) FROM campaign_recipients) <> 2
  OR EXISTS (SELECT 1 FROM campaign_recipients WHERE tenant_id = other) THEN
  RAISE EXCEPTION 'campaign_recipients: tenant isolation differs';
 END IF;
 PERFORM set_config('app.tenant_id', other::text, true);
 IF (SELECT count(*) FROM campaign_recipients WHERE tenant_id = tenant) <> 0
  OR (SELECT count(*) FROM campaign_recipients) <> 1 THEN
  RAISE EXCEPTION 'campaign_recipients: other tenant sees foreign rows';
 END IF;
 PERFORM set_config('app.tenant_id', tenant::text, true);

 -- TRUNCATE is refused for the owner too.
 BEGIN
  TRUNCATE campaign_recipients;
  RAISE EXCEPTION 'expected no_truncate rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 IF (SELECT count(*) FROM campaign_recipients) <> 2 THEN
  RAISE EXCEPTION 'campaign_recipients: rows changed after refused TRUNCATE';
 END IF;
END
$suite$;

-- Without a tenant context the policy errors instead of returning nothing.
DO $no_tenant$
BEGIN
 PERFORM set_config('app.tenant_id', '', true);
 BEGIN
  PERFORM count(*) FROM campaign_recipients;
  RAISE EXCEPTION 'expected an error without app.tenant_id';
 EXCEPTION WHEN invalid_text_representation THEN NULL;
 END;
END
$no_tenant$;
ROLLBACK;
