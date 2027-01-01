-- S2-07a / 0037: owner catalog and behaviour; runtime denials use real logins in isolation/gateway-role.test.ts.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ar uuid := gen_random_uuid(); ast uuid := gen_random_uuid();
 removed uuid := gen_random_uuid(); oa uuid := gen_random_uuid(); br uuid := gen_random_uuid();
 fn regprocedure := 'public.gateway_list_channel_accounts()'::regprocedure;
 tbl record; col record; p text; who text; allowed boolean; got jsonb;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'gateway suite requires spa_migrator'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='spa_gateway' AND rolcanlogin
  AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)) THEN
  RAISE EXCEPTION 'unsafe gateway role';
 END IF;
 IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member='spa_gateway'::regrole OR roleid='spa_gateway'::regrole) OR
    EXISTS (SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass
      AND refobjid='spa_gateway'::regrole AND deptype='o') THEN
  RAISE EXCEPTION 'gateway membership or ownership';
 END IF;
 -- Deny by default, including table-wide grants on the two projected tables.
 FOR tbl IN SELECT c.oid, c.relname FROM pg_class c WHERE c.relnamespace='public'::regnamespace
  AND c.relkind IN ('r','p','v','m','f') LOOP
  FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   IF has_table_privilege('spa_gateway',tbl.oid,p) THEN RAISE EXCEPTION 'gateway table privilege %.%',tbl.relname,p; END IF;
  END LOOP;
  FOR col IN SELECT attname FROM pg_attribute WHERE attrelid=tbl.oid AND attnum>0 AND NOT attisdropped LOOP
   FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
    allowed := (tbl.relname='channel_accounts' AND (
      (p='SELECT' AND col.attname=ANY(ARRAY['desired_state','id','kind','lifecycle','self_uid','session_enc','session_key_version','tenant_id'])) OR
      (p='UPDATE' AND col.attname=ANY(ARRAY['display_name','self_uid','session_enc','session_key_version','updated_at'])))) OR
      (tbl.relname='tenant_encryption_keys' AND p='SELECT' AND col.attname=ANY(ARRAY[
       'created_at','dek_kcv','id','key_version','master_key_kcv','master_key_version','tenant_id','wrapped_dek_enc'])) OR
      (tbl.relname='tenant_index_keys' AND p='SELECT' AND col.attname='tenant_id') OR
      -- S15-15a, migration 0099: sync columns only; never customer_id or excluded_by_user_id.
      (tbl.relname='channel_contacts' AND (
      (p='SELECT' AND col.attname=ANY(ARRAY['tenant_id','id','channel_account_id','kind','external_id','alias_name','global_id','is_friend','last_synced_at','gone_at','history_pulled_at','excluded_at','alias_changed_at','phone','phone_changed_at','account_status'])) OR
      (p='INSERT' AND col.attname=ANY(ARRAY['tenant_id','id','channel_account_id','kind','external_id','display_name','alias_name','global_id','is_friend','member_count','last_synced_at','alias_changed_at','phone','phone_changed_at','account_status'])) OR
      (p='UPDATE' AND col.attname=ANY(ARRAY['display_name','alias_name','global_id','is_friend','member_count','last_synced_at','gone_at','history_pulled_at','updated_at','alias_changed_at','phone','phone_changed_at','account_status'])))) OR
      -- S26-01a, migration 0118: source URL only; never storage_key or fetch state.
      (tbl.relname='channel_avatars' AND (
      (p IN ('SELECT','INSERT') AND col.attname=ANY(ARRAY['tenant_id','id','channel_account_id','kind','external_id','source_url'])) OR
      (p='UPDATE' AND col.attname=ANY(ARRAY['source_url','updated_at']))));
    IF has_column_privilege('spa_gateway',tbl.oid,col.attname,p) IS DISTINCT FROM allowed THEN
     RAISE EXCEPTION 'gateway column privilege %.% %',tbl.relname,col.attname,p;
    END IF;
   END LOOP;
  END LOOP;
 END LOOP;
 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=fn AND prosecdef AND proowner='spa_migrator'::regrole
   AND proconfig=ARRAY['search_path=pg_catalog, pg_temp']) OR
   pg_get_function_result(fn) <> 'TABLE(tenant_id uuid, channel_account_id uuid, desired_state text)' THEN
  RAISE EXCEPTION 'gateway function signature or hardening differs';
 END IF;
 IF NOT has_function_privilege('spa_gateway',fn,'EXECUTE') THEN RAISE EXCEPTION 'gateway missing execute'; END IF;
 FOREACH who IN ARRAY ARRAY['spa_app','spa_platform','spa_relay'] LOOP
  IF has_function_privilege(who,fn,'EXECUTE') THEN RAISE EXCEPTION 'unexpected execute for %',who; END IF;
 END LOOP;
 IF EXISTS (SELECT 1 FROM pg_proc f, aclexplode(f.proacl) acl WHERE f.oid=fn
   AND (acl.grantee NOT IN (f.proowner,'spa_gateway'::regrole) OR acl.is_grantable)) THEN
  RAISE EXCEPTION 'unexpected function ACL (including PUBLIC)';
 END IF;
 IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
   WHERE n.nspname='public' AND f.prosecdef AND f.oid<>fn
    AND has_function_privilege('spa_gateway',f.oid,'EXECUTE')) THEN
  RAISE EXCEPTION 'gateway may execute another definer';
 END IF;
 -- Each fixture write has its own tenant context; no truncation, always rolled back.
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO public.tenants(id,tenant_id,name,slug) VALUES(a,a,'Gateway A','s-'||replace(a::text,'-',''));
 INSERT INTO public.branches(id,tenant_id,name) VALUES(ba,a,'Gateway A');
 INSERT INTO public.tenant_domains(id,tenant_id,hostname,is_default)
  VALUES(gen_random_uuid(),a,replace(a::text,'-','')||'.example.vn',true);
 -- Duplicate routing entries must not duplicate the directory rows.
 INSERT INTO public.tenant_domains(id,tenant_id,hostname)
  VALUES(gen_random_uuid(),a,'extra-'||replace(a::text,'-','')||'.example.vn');
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind,desired_state,self_uid,session_enc,session_key_version)
  VALUES(ar,a,ba,'zalo_personal','running','gateway-a',decode('01','hex'),1),
        (ast,a,ba,'zalo_personal','stopped',NULL,NULL,NULL);
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind,lifecycle,desired_state,removed_at)
  VALUES(removed,a,ba,'zalo_personal','removed','stopped',now());
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind) VALUES(oa,a,ba,'zalo_oa');
 PERFORM set_config('app.tenant_id',b::text,true);
 INSERT INTO public.tenants(id,tenant_id,name,slug,status)
  VALUES(b,b,'Gateway B','s-'||replace(b::text,'-',''),'suspended');
 INSERT INTO public.branches(id,tenant_id,name) VALUES(bb,b,'Gateway B');
 INSERT INTO public.tenant_domains(id,tenant_id,hostname,is_default)
  VALUES(gen_random_uuid(),b,replace(b::text,'-','')||'.example.vn',true);
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind) VALUES(br,b,bb,'zalo_personal');
 PERFORM set_config('app.tenant_id','',true);
 SELECT jsonb_agg(to_jsonb(r) ORDER BY r.channel_account_id) INTO got
  FROM public.gateway_list_channel_accounts() r WHERE r.tenant_id IN(a,b);
 IF got IS DISTINCT FROM (SELECT jsonb_agg(v.payload ORDER BY v.id) FROM (VALUES
   (ar,jsonb_build_object('tenant_id',a,'channel_account_id',ar,'desired_state','running')),
   (ast,jsonb_build_object('tenant_id',a,'channel_account_id',ast,'desired_state','stopped')),
   (br,jsonb_build_object('tenant_id',b,'channel_account_id',br,'desired_state','running'))) v(id,payload)) THEN
  RAISE EXCEPTION 'gateway directory rows differ';
 END IF;
 IF current_setting('app.tenant_id',true) IS DISTINCT FROM '' THEN RAISE EXCEPTION 'context leaked'; END IF;
 PERFORM set_config('app.tenant_id',a::text,true);
 BEGIN
  PERFORM public.gateway_list_channel_accounts();
  RAISE EXCEPTION 'existing context accepted';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> '42501' THEN RAISE; END IF;
 END;
 BEGIN
  UPDATE public.channel_accounts SET session_enc=decode('01','hex'),session_key_version=1 WHERE id=removed;
  RAISE EXCEPTION 'removed session accepted';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> '23514' THEN RAISE; END IF;
 END;
 -- The exact RLS WITH CHECK is tested without changing branch_id (which the guard forbids).
 BEGIN
  UPDATE public.channel_accounts SET tenant_id=b WHERE id=ast;
  RAISE EXCEPTION 'RLS WITH CHECK accepted another tenant';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> '42501' THEN RAISE; END IF;
 END;
 UPDATE public.channel_accounts SET lifecycle='removed',desired_state='stopped',removed_at=now() WHERE id=ar;
 IF NOT EXISTS (SELECT 1 FROM public.channel_accounts WHERE id=ar AND session_enc IS NULL
   AND session_key_version IS NULL AND self_uid='gateway-a') THEN RAISE EXCEPTION 'removal did not wipe session'; END IF;
END $suite$;
ROLLBACK;
