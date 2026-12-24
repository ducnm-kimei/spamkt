-- S12-03a: exact owner-side catalog, ACL, immutable bindings and TRUNCATE guard.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 got text; expected text; r record; n integer;
 a uuid:=gen_random_uuid(); cu uuid:=gen_random_uuid(); account uuid:=gen_random_uuid(); sess uuid:=gen_random_uuid();
 cols constant text:='id,tenant_id,customer_account_id,customer_session_id,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx,last_seen_at,created_at,updated_at';
 ins constant text:='id,tenant_id,customer_account_id,customer_session_id,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx,last_seen_at';
 upd constant text:='endpoint_enc,p256dh_enc,auth_enc,endpoint_bidx,key_version,last_seen_at,updated_at';
BEGIN
 IF current_user<>'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 IF NOT EXISTS (SELECT FROM pg_class WHERE oid='public.customer_push_subscriptions'::regclass
  AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner)='spa_migrator') THEN
  RAISE EXCEPTION 'customer_push_subscriptions owner/RLS differs'; END IF;
 SELECT string_agg(polname||':'||polcmd::text||':'||polpermissive::text||':'||polroles::regrole[]::text||':'||
  pg_get_expr(polqual,polrelid)||':'||pg_get_expr(polwithcheck,polrelid),';') INTO got
  FROM pg_policy WHERE polrelid='public.customer_push_subscriptions'::regclass;
 IF got IS DISTINCT FROM 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
  RAISE EXCEPTION 'policy: %',got; END IF;
 SELECT string_agg(attname,',' ORDER BY attnum) INTO got FROM pg_attribute
  WHERE attrelid='public.customer_push_subscriptions'::regclass AND attnum>0 AND NOT attisdropped;
 IF got IS DISTINCT FROM cols THEN RAISE EXCEPTION 'columns: %',got; END IF;
 FOR r IN SELECT attname,atttypid,attnotnull,pg_get_expr(adbin,adrelid) AS def FROM pg_attribute
  LEFT JOIN pg_attrdef ON adrelid=attrelid AND adnum=attnum
  WHERE attrelid='public.customer_push_subscriptions'::regclass AND attnum>0 AND NOT attisdropped LOOP
  IF r.atttypid<>(CASE WHEN r.attname IN ('id','tenant_id','customer_account_id','customer_session_id') THEN 'uuid'::regtype
   WHEN r.attname IN ('endpoint_enc','p256dh_enc','auth_enc','endpoint_bidx') THEN 'bytea'::regtype
   WHEN r.attname='key_version' THEN 'integer'::regtype
   ELSE 'timestamptz'::regtype END) OR NOT r.attnotnull OR
   r.def IS DISTINCT FROM (CASE WHEN r.attname IN ('last_seen_at','created_at','updated_at') THEN 'now()' END) THEN
   RAISE EXCEPTION 'column shape differs: %',r.attname; END IF;
 END LOOP;
 SELECT string_agg(pg_get_userbyid(x.grantee)||':'||x.privilege_type||CASE WHEN x.is_grantable THEN '+' ELSE '' END,',')
  INTO got FROM pg_class c,aclexplode(c.relacl) x WHERE c.oid='public.customer_push_subscriptions'::regclass AND x.grantee<>c.relowner;
 IF got IS DISTINCT FROM 'spa_app:DELETE' THEN RAISE EXCEPTION 'table ACL: %',got; END IF;
 SELECT string_agg(attname||':'||pg_get_userbyid(x.grantee)||':'||x.privilege_type||
  CASE WHEN x.is_grantable THEN '+' ELSE '' END,',' ORDER BY attname COLLATE "C",x.privilege_type COLLATE "C")
  INTO got FROM pg_attribute c,aclexplode(c.attacl) x WHERE c.attrelid='public.customer_push_subscriptions'::regclass;
 SELECT string_agg(c||':spa_app:'||p,',' ORDER BY c COLLATE "C",p COLLATE "C") INTO expected
  FROM unnest(string_to_array(cols,',')) c CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE']) p
  WHERE p='SELECT' OR (p='INSERT' AND c=ANY(string_to_array(ins,','))) OR (p='UPDATE' AND c=ANY(string_to_array(upd,',')));
 IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'column ACL: % expected %',got,expected; END IF;
 SELECT string_agg(conname,',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint
  WHERE conrelid='public.customer_push_subscriptions'::regclass;
 SELECT string_agg('customer_push_subscriptions_'||s,',' ORDER BY s COLLATE "C") INTO expected
  FROM unnest(ARRAY['account_fk','auth_envelope','endpoint_bidx_length','endpoint_envelope','endpoint_key','key_version_positive','p256dh_envelope','pkey','session_fk','tenant_id_id_key']) s;
 IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'constraints: %',got; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('pkey','PRIMARY KEY (id)'),
  ('tenant_id_id_key','UNIQUE (tenant_id, id)'),
  ('endpoint_key','UNIQUE (tenant_id, endpoint_bidx)'),
  ('session_fk','FOREIGN KEY (tenant_id, customer_session_id, customer_account_id) REFERENCES customer_sessions(tenant_id, id, customer_account_id) ON DELETE CASCADE'),
  ('account_fk','FOREIGN KEY (tenant_id, customer_account_id) REFERENCES customer_accounts(tenant_id, id) ON DELETE RESTRICT'),
  ('endpoint_envelope','CHECK (((octet_length(endpoint_enc) >= 33) AND (octet_length(endpoint_enc) <= 16416)))'),
  ('p256dh_envelope','CHECK (((octet_length(p256dh_enc) >= 33) AND (octet_length(p256dh_enc) <= 16416)))'),
  ('auth_envelope','CHECK (((octet_length(auth_enc) >= 33) AND (octet_length(auth_enc) <= 16416)))'),
  ('endpoint_bidx_length','CHECK ((octet_length(endpoint_bidx) = 32))'),
  ('key_version_positive','CHECK ((key_version >= 1))')
 ) AS v(suffix,def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conrelid='public.customer_push_subscriptions'::regclass AND conname='customer_push_subscriptions_'||r.suffix;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: %',r.suffix,got; END IF;
 END LOOP;
 IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.customer_push_subscriptions'::regclass AND NOT convalidated) THEN
  RAISE EXCEPTION 'unvalidated customer_push_subscriptions constraint'; END IF;
 SELECT count(*) INTO n FROM pg_index WHERE indrelid='public.customer_push_subscriptions'::regclass;
 IF n<>5 THEN RAISE EXCEPTION 'index count: %',n; END IF;
 SELECT string_agg(indexdef,';' ORDER BY indexname COLLATE "C") INTO got FROM pg_indexes
  WHERE schemaname='public' AND tablename='customer_push_subscriptions' AND indexname LIKE '%\_idx';
 IF got IS DISTINCT FROM 'CREATE INDEX customer_push_subscriptions_account_idx ON public.customer_push_subscriptions USING btree (tenant_id, customer_account_id);CREATE INDEX customer_push_subscriptions_session_idx ON public.customer_push_subscriptions USING btree (tenant_id, customer_session_id)' THEN
  RAISE EXCEPTION 'indexes: %',got; END IF;
 SELECT string_agg(tgname,',' ORDER BY tgname COLLATE "C") INTO got FROM pg_trigger
  WHERE tgrelid='public.customer_push_subscriptions'::regclass AND NOT tgisinternal;
 IF got IS DISTINCT FROM 'keys_final,no_truncate' OR EXISTS
  (SELECT FROM pg_trigger WHERE tgrelid='public.customer_push_subscriptions'::regclass AND NOT tgisinternal AND tgenabled<>'O') THEN
  RAISE EXCEPTION 'triggers: %',got; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('keys_final','CREATE TRIGGER keys_final BEFORE UPDATE ON public.customer_push_subscriptions FOR EACH ROW EXECUTE FUNCTION refuse_column_change(''id'', ''tenant_id'', ''customer_account_id'', ''customer_session_id'', ''created_at'')'),
  ('no_truncate','CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.customer_push_subscriptions FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate()')
 ) AS v(name,def) LOOP
  SELECT pg_get_triggerdef(oid) INTO got FROM pg_trigger WHERE tgrelid='public.customer_push_subscriptions'::regclass AND tgname=r.name;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '% trigger: %',r.name,got; END IF;
 END LOOP;
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'PushSubs','s-'||replace(a::text,'-',''));
 INSERT INTO customers (id,tenant_id,source) VALUES (cu,a,'customer_app');
 INSERT INTO customer_accounts (id,tenant_id,phone_enc,phone_bidx,key_version,phone_verified_at,customer_id,terms_accepted_at,terms_version)
  VALUES (account,a,decode(repeat('01',33),'hex'),decode(repeat('02',32),'hex'),1,now(),cu,now(),'v1');
 INSERT INTO customer_sessions (id,tenant_id,customer_account_id,token_digest,expires_at)
  VALUES (sess,a,account,decode(repeat('03',32),'hex'),now()+interval '90 days');
 INSERT INTO customer_push_subscriptions (id,tenant_id,customer_account_id,customer_session_id,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
  VALUES (gen_random_uuid(),a,account,sess,decode(repeat('04',33),'hex'),decode(repeat('05',33),'hex'),decode(repeat('06',33),'hex'),1,decode(repeat('07',32),'hex'));
 BEGIN TRUNCATE customer_push_subscriptions CASCADE; RAISE EXCEPTION 'expected truncate refusal';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END
$suite$;
ROLLBACK;
