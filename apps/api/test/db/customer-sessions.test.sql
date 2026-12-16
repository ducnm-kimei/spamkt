-- S11-02c: exact owner-side catalog, ACL, immutable bindings and TRUNCATE guard.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 got text; expected text; r record; n integer;
 a uuid:=gen_random_uuid(); cu uuid:=gen_random_uuid(); account uuid:=gen_random_uuid();
 cols constant text:='id,tenant_id,customer_account_id,token_digest,expires_at,last_seen_at,revoked_at,revoke_reason,created_at,updated_at';
 ins constant text:='id,tenant_id,customer_account_id,token_digest,expires_at';
 upd constant text:='last_seen_at,revoked_at,revoke_reason,updated_at';
BEGIN
 IF current_user<>'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 IF NOT EXISTS (SELECT FROM pg_class WHERE oid='public.customer_sessions'::regclass
  AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner)='spa_migrator') THEN
  RAISE EXCEPTION 'customer_sessions owner/RLS differs'; END IF;
 SELECT string_agg(polname||':'||polcmd::text||':'||polpermissive::text||':'||polroles::regrole[]::text||':'||
  pg_get_expr(polqual,polrelid)||':'||pg_get_expr(polwithcheck,polrelid),';') INTO got
  FROM pg_policy WHERE polrelid='public.customer_sessions'::regclass;
 IF got IS DISTINCT FROM 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
  RAISE EXCEPTION 'policy: %',got; END IF;
 SELECT string_agg(attname,',' ORDER BY attnum) INTO got FROM pg_attribute
  WHERE attrelid='public.customer_sessions'::regclass AND attnum>0 AND NOT attisdropped;
 IF got IS DISTINCT FROM cols THEN RAISE EXCEPTION 'columns: %',got; END IF;
 FOR r IN SELECT attname,atttypid,attnotnull,pg_get_expr(adbin,adrelid) AS def FROM pg_attribute
  LEFT JOIN pg_attrdef ON adrelid=attrelid AND adnum=attnum
  WHERE attrelid='public.customer_sessions'::regclass AND attnum>0 AND NOT attisdropped LOOP
  IF r.atttypid<>(CASE WHEN r.attname IN ('id','tenant_id','customer_account_id') THEN 'uuid'::regtype
   WHEN r.attname='token_digest' THEN 'bytea'::regtype WHEN r.attname='revoke_reason' THEN 'text'::regtype
   ELSE 'timestamptz'::regtype END) OR
   r.attnotnull<>(r.attname<>ALL(ARRAY['last_seen_at','revoked_at','revoke_reason'])) OR
   r.def IS DISTINCT FROM (CASE WHEN r.attname IN ('created_at','updated_at') THEN 'now()' END) THEN
   RAISE EXCEPTION 'column shape differs: %',r.attname; END IF;
 END LOOP;
 SELECT string_agg(pg_get_userbyid(x.grantee)||':'||x.privilege_type||CASE WHEN x.is_grantable THEN '+' ELSE '' END,',')
  INTO got FROM pg_class c,aclexplode(c.relacl) x WHERE c.oid='public.customer_sessions'::regclass AND x.grantee<>c.relowner;
 IF got IS DISTINCT FROM 'spa_app:DELETE' THEN RAISE EXCEPTION 'table ACL: %',got; END IF;
 SELECT string_agg(attname||':'||pg_get_userbyid(x.grantee)||':'||x.privilege_type||
  CASE WHEN x.is_grantable THEN '+' ELSE '' END,',' ORDER BY attname COLLATE "C",x.privilege_type COLLATE "C")
  INTO got FROM pg_attribute c,aclexplode(c.attacl) x WHERE c.attrelid='public.customer_sessions'::regclass;
 SELECT string_agg(c||':spa_app:'||p,',' ORDER BY c COLLATE "C",p COLLATE "C") INTO expected
  FROM unnest(string_to_array(cols,',')) c CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE']) p
  WHERE p='SELECT' OR (p='INSERT' AND c=ANY(string_to_array(ins,','))) OR (p='UPDATE' AND c=ANY(string_to_array(upd,',')));
 IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'column ACL: % expected %',got,expected; END IF;
 SELECT string_agg(conname,',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint
  WHERE conrelid='public.customer_sessions'::regclass;
 SELECT string_agg('customer_sessions_'||s,',' ORDER BY s COLLATE "C") INTO expected
  FROM unnest(ARRAY['account_fk','account_key','lifetime','pkey','revocation_pair','revoke_reason','revoked_after_created','tenant_id_id_key','token_digest_length','token_key']) s;
 IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'constraints: %',got; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('pkey','PRIMARY KEY (id)'),
  ('tenant_id_id_key','UNIQUE (tenant_id, id)'),
  ('token_key','UNIQUE (tenant_id, token_digest)'),
  ('account_key','UNIQUE (tenant_id, id, customer_account_id)'),
  ('account_fk','FOREIGN KEY (tenant_id, customer_account_id) REFERENCES customer_accounts(tenant_id, id) ON DELETE RESTRICT'),
  ('token_digest_length','CHECK ((octet_length(token_digest) = 32))'),
  ('lifetime','CHECK ((expires_at = (created_at + ''90 days''::interval)))'),
  ('revocation_pair','CHECK (((revoked_at IS NULL) = (revoke_reason IS NULL)))'),
  ('revoked_after_created','CHECK (((revoked_at IS NULL) OR (revoked_at >= created_at)))'),
  ('revoke_reason','CHECK ((revoke_reason = ANY (ARRAY[''logout''::text, ''staff''::text, ''password_reset''::text, ''merged''::text, ''tenant_cutoff''::text])))')
 ) AS v(suffix,def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conrelid='public.customer_sessions'::regclass AND conname='customer_sessions_'||r.suffix;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: %',r.suffix,got; END IF;
 END LOOP;
 IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.customer_sessions'::regclass AND NOT convalidated) THEN
  RAISE EXCEPTION 'unvalidated customer_sessions constraint'; END IF;
 SELECT count(*) INTO n FROM pg_index WHERE indrelid='public.customer_sessions'::regclass;
 IF n<>5 THEN RAISE EXCEPTION 'index count: %',n; END IF;
 SELECT pg_get_indexdef('public.customer_sessions_live_idx'::regclass) INTO got;
 IF got NOT LIKE '%USING btree (tenant_id, customer_account_id) WHERE (revoked_at IS NULL)' THEN
  RAISE EXCEPTION 'live index: %',got; END IF;
 SELECT string_agg(tgname,',' ORDER BY tgname COLLATE "C") INTO got FROM pg_trigger
  WHERE tgrelid='public.customer_sessions'::regclass AND NOT tgisinternal;
 IF got IS DISTINCT FROM 'delete_guard,keys_final,no_truncate,revocation_final,revocation_stamp' OR EXISTS
  (SELECT FROM pg_trigger WHERE tgrelid='public.customer_sessions'::regclass AND NOT tgisinternal AND tgenabled<>'O') THEN
  RAISE EXCEPTION 'triggers: %',got; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('keys_final','CREATE TRIGGER keys_final BEFORE UPDATE ON public.customer_sessions FOR EACH ROW EXECUTE FUNCTION refuse_column_change(''id'', ''tenant_id'', ''customer_account_id'', ''token_digest'', ''expires_at'', ''created_at'')'),
  ('revocation_final','CREATE TRIGGER revocation_final BEFORE UPDATE OF revoked_at, revoke_reason ON public.customer_sessions FOR EACH ROW EXECUTE FUNCTION keep_once_set(''revoked_at'', ''revoke_reason'')'),
  ('revocation_stamp','CREATE TRIGGER revocation_stamp BEFORE UPDATE OF revoked_at, revoke_reason ON public.customer_sessions FOR EACH ROW EXECUTE FUNCTION customer_sessions_revoked_at()'),
  ('delete_guard','CREATE TRIGGER delete_guard BEFORE DELETE ON public.customer_sessions FOR EACH ROW EXECUTE FUNCTION refuse_recent_delete(''revoked_at'', ''expires_at'')'),
  ('no_truncate','CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.customer_sessions FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate()')
 ) AS v(name,def) LOOP
  SELECT pg_get_triggerdef(oid) INTO got FROM pg_trigger WHERE tgrelid='public.customer_sessions'::regclass AND tgname=r.name;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '% trigger: %',r.name,got; END IF;
 END LOOP;
 IF NOT EXISTS (SELECT FROM pg_proc WHERE oid='public.customer_sessions_revoked_at()'::regprocedure
  AND pg_get_userbyid(proowner)='spa_migrator' AND NOT prosecdef AND proconfig=ARRAY['search_path=pg_catalog']
  AND prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')) OR
  EXISTS (SELECT FROM pg_proc p,aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x
   WHERE p.oid='public.customer_sessions_revoked_at()'::regprocedure AND x.grantee<>p.proowner) THEN
  RAISE EXCEPTION 'customer_sessions_revoked_at function security differs'; END IF;
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Sessions','s-'||replace(a::text,'-',''));
 INSERT INTO customers (id,tenant_id,source) VALUES (cu,a,'customer_app');
 INSERT INTO customer_accounts (id,tenant_id,phone_enc,phone_bidx,key_version,phone_verified_at,customer_id,terms_accepted_at,terms_version)
  VALUES (account,a,decode(repeat('01',33),'hex'),decode(repeat('02',32),'hex'),1,now(),cu,now(),'v1');
 INSERT INTO customer_sessions (id,tenant_id,customer_account_id,token_digest,expires_at)
  VALUES (gen_random_uuid(),a,account,decode(repeat('03',32),'hex'),now()+interval '90 days');
 BEGIN TRUNCATE customer_sessions CASCADE; RAISE EXCEPTION 'expected truncate refusal';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END
$suite$;
ROLLBACK;
