-- S2-18a / 0039 (Q-25 (b), erd.md §2.1, §8, decision 15): owner catalog of platform_channel_health,
-- channel_health_sync(uuid) and channel_health_reconcile() behaviour. Runtime denials use real
-- logins in isolation/platform-channel-health.test.ts. Runs as spa_migrator in a fresh session.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 a1 uuid := gen_random_uuid(); a2 uuid := gen_random_uuid(); a3 uuid := gen_random_uuid();
 a4 uuid := gen_random_uuid(); b1 uuid := gen_random_uuid(); orphan uuid := gen_random_uuid();
 tbl regclass := 'public.platform_channel_health'::regclass;
 sync_fn regprocedure := 'public.channel_health_sync(uuid)'::regprocedure;
 rec_fn regprocedure := 'public.channel_health_reconcile()'::regprocedure;
 drop1 timestamptz := now() - interval '1 hour';
 drop2 timestamptz := now() - interval '2 hours';
 stored timestamptz;
 past constant timestamptz := '2020-01-01 00:00:00+00';
 who text; p text; got text; n int; m int; h record;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'platform health suite requires spa_migrator'; END IF;

 -- 1. Catalog of the table: global (no tenant_id, no RLS), exact columns, CHECKs, index, trigger.
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=tbl AND attname='tenant_id' AND NOT attisdropped) THEN
  RAISE EXCEPTION 'platform_channel_health must not have tenant_id';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=tbl AND relkind='r' AND NOT relrowsecurity
   AND NOT relforcerowsecurity AND relowner='spa_migrator'::regrole) THEN
  RAISE EXCEPTION 'platform_channel_health: expected a plain table owned by spa_migrator, no RLS';
 END IF;
 SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull::text, ',' ORDER BY attnum)
  INTO got FROM pg_attribute WHERE attrelid=tbl AND attnum>0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'channel_account_id:uuid:true,account_tenant_id:uuid:true,kind:text:true,'
   'session_state:text:true,status_reason:text:false,close_code:integer:false,'
   'status_changed_at:timestamp with time zone:true,last_event_at:timestamp with time zone:false,'
   'last_probe_at:timestamp with time zone:false,recent_drops:timestamp with time zone[]:true,'
   'synced_at:timestamp with time zone:true' THEN
  RAISE EXCEPTION 'platform_channel_health columns are %', got;
 END IF;
 SELECT string_agg(conname || ':' || contype::text, ',' ORDER BY conname COLLATE "C") INTO got
  FROM pg_constraint WHERE conrelid=tbl;
 IF got IS DISTINCT FROM 'platform_channel_health_close_code_range:c,platform_channel_health_kind:c,'
   'platform_channel_health_pkey:p,platform_channel_health_recent_drops_cardinality:c,'
   'platform_channel_health_session_state:c,platform_channel_health_status_reason_format:c' THEN
  RAISE EXCEPTION 'platform_channel_health constraints are % (no foreign key expected)', got;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND tablename='platform_channel_health'
   AND indexname='platform_channel_health_tenant_idx'
   AND indexdef LIKE '%USING btree (account_tenant_id)') THEN
  RAISE EXCEPTION 'platform_channel_health_tenant_idx missing';
 END IF;
 SELECT string_agg(t.tgname || ':' || t.tgfoid::regprocedure::text || ':' || t.tgtype::text, ',') INTO got
  FROM pg_trigger t WHERE t.tgrelid=tbl AND NOT t.tgisinternal AND t.tgenabled='O';
 IF got IS DISTINCT FROM 'platform_channel_health_no_truncate:refuse_truncate():34' THEN
  RAISE EXCEPTION 'platform_channel_health triggers are %', got;
 END IF;

 -- 2. Privileges: spa_platform SELECT only; spa_app, spa_relay, spa_gateway and PUBLIC nothing.
 SELECT string_agg(CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END || ':' ||
   x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',') INTO got
  FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid=tbl AND x.grantee<>c.relowner;
 IF got IS DISTINCT FROM 'spa_platform:SELECT' THEN RAISE EXCEPTION 'table ACL is %', got; END IF;
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=tbl AND attacl IS NOT NULL) THEN
  RAISE EXCEPTION 'platform_channel_health has a column grant';
 END IF;
 FOREACH who IN ARRAY ARRAY['spa_app','spa_relay','spa_gateway','spa_platform'] LOOP
  FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   IF has_table_privilege(who,tbl,p) IS DISTINCT FROM (who='spa_platform' AND p='SELECT') THEN
    RAISE EXCEPTION 'table privilege % % differs', who, p;
   END IF;
  END LOOP;
  FOREACH p IN ARRAY ARRAY['INSERT','UPDATE','REFERENCES'] LOOP
   IF has_any_column_privilege(who,tbl,p) THEN RAISE EXCEPTION 'column privilege % %', who, p; END IF;
  END LOOP;
  IF who<>'spa_platform' AND has_any_column_privilege(who,tbl,'SELECT') THEN
   RAISE EXCEPTION 'column SELECT for %', who;
  END IF;
 END LOOP;

 -- 3. Functions: sync is a hardened definer for spa_app only; reconcile is owner-only invoker code.
 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=sync_fn AND prosecdef AND NOT proisstrict
   AND proowner='spa_migrator'::regrole AND prorettype='void'::regtype
   AND proconfig=ARRAY['search_path=pg_catalog, pg_temp']) THEN
  RAISE EXCEPTION 'channel_health_sync hardening differs';
 END IF;
 IF NOT has_function_privilege('spa_app',sync_fn,'EXECUTE') THEN RAISE EXCEPTION 'spa_app cannot sync'; END IF;
 FOREACH who IN ARRAY ARRAY['spa_platform','spa_relay','spa_gateway'] LOOP
  IF has_function_privilege(who,sync_fn,'EXECUTE') THEN RAISE EXCEPTION 'unexpected sync EXECUTE for %', who; END IF;
  IF has_function_privilege(who,rec_fn,'EXECUTE') THEN RAISE EXCEPTION 'unexpected reconcile EXECUTE for %', who; END IF;
 END LOOP;
 IF has_function_privilege('spa_app',rec_fn,'EXECUTE') THEN RAISE EXCEPTION 'spa_app can reconcile'; END IF;
 SELECT string_agg(CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',') INTO got
  FROM pg_proc f, aclexplode(f.proacl) x WHERE f.oid=sync_fn AND x.grantee<>f.proowner;
 IF got IS DISTINCT FROM 'spa_app' THEN RAISE EXCEPTION 'sync ACL is % (PUBLIC included)', got; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=rec_fn AND NOT prosecdef AND proacl IS NOT NULL
   AND proowner='spa_migrator'::regrole AND prorettype='integer'::regtype
   AND proconfig=ARRAY['search_path=pg_catalog, pg_temp']) OR
   EXISTS (SELECT 1 FROM pg_proc f, aclexplode(f.proacl) x WHERE f.oid=rec_fn AND x.grantee<>f.proowner) THEN
  RAISE EXCEPTION 'channel_health_reconcile hardening or ACL differs';
 END IF;
 -- Q-25 (b): no cross-tenant policy on channel_accounts, and spa_platform holds nothing on it.
 SELECT string_agg(policyname || ':' || array_to_string(roles, ','), ';') INTO got
  FROM pg_policies WHERE schemaname='public' AND tablename='channel_accounts';
 IF got IS DISTINCT FROM 'tenant_isolation:public' THEN RAISE EXCEPTION 'channel_accounts policies are %', got; END IF;
 FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
  IF has_any_column_privilege('spa_platform','public.channel_accounts',p) THEN
   RAISE EXCEPTION 'spa_platform holds % on channel_accounts', p;
  END IF;
 END LOOP;

 -- 4. Context and argument checks (before any set_config: a fresh session has no app.tenant_id).
 IF current_setting('app.tenant_id', true) IS NOT NULL THEN RAISE EXCEPTION 'suite needs a fresh session'; END IF;
 BEGIN
  PERFORM public.channel_health_sync(a1);
  RAISE EXCEPTION 'sync without a tenant context accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 PERFORM set_config('app.tenant_id','',true);
 BEGIN
  PERFORM public.channel_health_sync(a1);
  RAISE EXCEPTION 'sync with an empty tenant context accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;

 -- Fixtures: two tenants with routing rows, each write in its own tenant context.
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO public.tenants(id,tenant_id,name,slug) VALUES(a,a,'Health A','s-'||replace(a::text,'-',''));
 INSERT INTO public.branches(id,tenant_id,name) VALUES(ba,a,'Health A');
 INSERT INTO public.tenant_domains(id,tenant_id,hostname,is_default)
  VALUES(gen_random_uuid(),a,'h-'||replace(a::text,'-','')||'.example.vn',true);
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind,session_state,status_reason,close_code,
   status_changed_at,last_event_at,last_probe_at)
  VALUES(a1,a,ba,'zalo_personal','disconnected','listener_closed',1006,
   now()-interval '5 minutes',now()-interval '10 minutes',now()-interval '1 minute');
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind) VALUES(a2,a,ba,'zalo_personal'),(a3,a,ba,'zalo_oa');
 INSERT INTO public.channel_account_status_events(id,tenant_id,channel_account_id,from_state,to_state,at)
  VALUES(gen_random_uuid(),a,a1,'connected','disconnected',drop1),
        (gen_random_uuid(),a,a1,'connected','disconnected',drop2),
        (gen_random_uuid(),a,a1,'connected','disconnected',now()-interval '25 hours'),
        (gen_random_uuid(),a,a1,'connecting','connected',now()-interval '3 hours');
 PERFORM set_config('app.tenant_id',b::text,true);
 INSERT INTO public.tenants(id,tenant_id,name,slug) VALUES(b,b,'Health B','s-'||replace(b::text,'-',''));
 INSERT INTO public.branches(id,tenant_id,name) VALUES(bb,b,'Health B');
 INSERT INTO public.tenant_domains(id,tenant_id,hostname,is_default)
  VALUES(gen_random_uuid(),b,'h-'||replace(b::text,'-','')||'.example.vn',true);
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind,session_state) VALUES(b1,b,bb,'zalo_personal','connected');

 PERFORM set_config('app.tenant_id',a::text,true);
 BEGIN
  PERFORM public.channel_health_sync(NULL);
  RAISE EXCEPTION 'NULL id accepted';
 EXCEPTION WHEN null_value_not_allowed THEN NULL;
 END;
 -- Another tenant's account is invisible under tenant_isolation.
 BEGIN
  PERFORM public.channel_health_sync(b1);
  RAISE EXCEPTION 'another tenant account synced';
 EXCEPTION WHEN no_data_found THEN NULL;
 END;
 IF EXISTS (SELECT 1 FROM public.platform_channel_health WHERE channel_account_id=b1) THEN
  RAISE EXCEPTION 'row written for another tenant';
 END IF;

 -- 5. Copy of the account, drops of the last 24 hours (newest first).
 PERFORM public.channel_health_sync(a1);
 IF current_setting('app.tenant_id', true) IS DISTINCT FROM a::text THEN RAISE EXCEPTION 'sync changed the context'; END IF;
 SELECT count(*) INTO n FROM public.platform_channel_health phh JOIN public.channel_accounts c ON c.id=phh.channel_account_id
  WHERE phh.channel_account_id=a1 AND phh.account_tenant_id=a AND phh.kind=c.kind AND phh.session_state=c.session_state
   AND phh.status_reason IS NOT DISTINCT FROM c.status_reason AND phh.close_code IS NOT DISTINCT FROM c.close_code
   AND phh.status_changed_at=c.status_changed_at AND phh.last_event_at IS NOT DISTINCT FROM c.last_event_at
   AND phh.last_probe_at IS NOT DISTINCT FROM c.last_probe_at AND phh.synced_at=now();
 IF n <> 1 THEN RAISE EXCEPTION 'synced row differs from the account'; END IF;
 SELECT * INTO h FROM public.platform_channel_health WHERE channel_account_id=a1;
 IF cardinality(h.recent_drops) <> 2 OR h.recent_drops IS DISTINCT FROM ARRAY[drop1,drop2] THEN
  RAISE EXCEPTION 'recent_drops is %', h.recent_drops;
 END IF;
 stored := h.last_event_at;

 -- 6. last_event_at is copied only when it advances by at least 60 seconds.
 UPDATE public.channel_accounts SET last_event_at=stored+interval '30 seconds' WHERE id=a1;
 PERFORM public.channel_health_sync(a1);
 IF (SELECT last_event_at FROM public.platform_channel_health WHERE channel_account_id=a1) IS DISTINCT FROM stored THEN
  RAISE EXCEPTION 'last_event_at copied after 30 seconds';
 END IF;
 UPDATE public.channel_accounts SET last_event_at=stored+interval '60 seconds' WHERE id=a1;
 PERFORM public.channel_health_sync(a1);
 IF (SELECT last_event_at FROM public.platform_channel_health WHERE channel_account_id=a1)
   IS DISTINCT FROM stored+interval '60 seconds' THEN
  RAISE EXCEPTION 'last_event_at not copied after 60 seconds';
 END IF;

 -- 7. Nothing changed: no write (synced_at stays); a change rewrites it.
 UPDATE public.platform_channel_health SET synced_at=past WHERE channel_account_id=a1;
 PERFORM public.channel_health_sync(a1);
 IF (SELECT synced_at FROM public.platform_channel_health WHERE channel_account_id=a1) IS DISTINCT FROM past THEN
  RAISE EXCEPTION 'unchanged sync wrote the row';
 END IF;
 UPDATE public.channel_accounts SET status_reason='probe_timeout' WHERE id=a1;
 PERFORM public.channel_health_sync(a1);
 IF NOT EXISTS (SELECT 1 FROM public.platform_channel_health WHERE channel_account_id=a1
   AND status_reason='probe_timeout' AND synced_at=now()) THEN
  RAISE EXCEPTION 'changed sync did not write the row';
 END IF;

 -- 8. 513 drops within 24 hours: the 512 newest, no CHECK error.
 INSERT INTO public.channel_account_status_events(id,tenant_id,channel_account_id,from_state,to_state,at)
  SELECT gen_random_uuid(),a,a2,'connected','disconnected',now()-make_interval(mins => i) FROM generate_series(1,513) i;
 PERFORM public.channel_health_sync(a2);
 IF (SELECT recent_drops FROM public.platform_channel_health WHERE channel_account_id=a2) IS DISTINCT FROM
   ARRAY(SELECT now()-make_interval(mins => i) FROM generate_series(1,512) i ORDER BY i) THEN
  RAISE EXCEPTION 'recent_drops not capped at the 512 newest';
 END IF;

 -- 9. A removed account loses its row.
 UPDATE public.channel_accounts SET lifecycle='removed',desired_state='stopped',removed_at=now() WHERE id=a2;
 PERFORM public.channel_health_sync(a2);
 IF EXISTS (SELECT 1 FROM public.platform_channel_health WHERE channel_account_id=a2) THEN
  RAISE EXCEPTION 'removed account row kept';
 END IF;

 -- 10. A row held by another tenant is never overwritten (23505), and stays as it was.
 INSERT INTO public.platform_channel_health(channel_account_id,account_tenant_id,kind,session_state,status_changed_at,synced_at)
  VALUES(a3,b,'zalo_personal','blocked',past,past);
 BEGIN
  PERFORM public.channel_health_sync(a3);
  RAISE EXCEPTION 'row of another tenant overwritten';
 EXCEPTION WHEN unique_violation THEN NULL;
 END;
 IF NOT EXISTS (SELECT 1 FROM public.platform_channel_health WHERE channel_account_id=a3 AND account_tenant_id=b
   AND kind='zalo_personal' AND session_state='blocked' AND status_changed_at=past AND synced_at=past) THEN
  RAISE EXCEPTION 'row of another tenant changed';
 END IF;
 DELETE FROM public.platform_channel_health WHERE channel_account_id=a3;

 -- 11. TRUNCATE is refused by the guard trigger (42501 for the owner too, not a privilege error).
 BEGIN
  TRUNCATE public.platform_channel_health;
  RAISE EXCEPTION 'TRUNCATE accepted';
 EXCEPTION WHEN insufficient_privilege THEN
  IF SQLERRM <> 'platform_channel_health cannot be truncated' THEN RAISE; END IF;
 END;

 -- 12. Reconcile: refuses a context; fixes drift, removes orphans, counts active accounts.
 BEGIN
  PERFORM public.channel_health_reconcile();
  RAISE EXCEPTION 'reconcile with a tenant context accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 UPDATE public.platform_channel_health SET session_state='blocked' WHERE channel_account_id=a1;
 INSERT INTO public.platform_channel_health(channel_account_id,account_tenant_id,kind,session_state,status_changed_at)
  VALUES(orphan,a,'zalo_personal','connected',now());
 PERFORM set_config('app.tenant_id','',true);
 n := public.channel_health_reconcile();
 IF current_setting('app.tenant_id', true) IS DISTINCT FROM '' THEN RAISE EXCEPTION 'reconcile leaked a context'; END IF;
 IF n < 3 THEN RAISE EXCEPTION 'reconcile synced % accounts, expected at least a1, a3 and b1', n; END IF;
 IF EXISTS (SELECT 1 FROM public.platform_channel_health WHERE channel_account_id IN (orphan,a2)) THEN
  RAISE EXCEPTION 'orphan or removed row kept by reconcile';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM public.platform_channel_health WHERE channel_account_id=b1 AND account_tenant_id=b
   AND session_state='connected') OR
   NOT EXISTS (SELECT 1 FROM public.platform_channel_health WHERE channel_account_id=a3 AND account_tenant_id=a
   AND kind='zalo_oa' AND session_state='qr_required') THEN
  RAISE EXCEPTION 'reconcile did not sync b1 and a3';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM public.platform_channel_health WHERE channel_account_id=a1 AND account_tenant_id=a
   AND session_state='disconnected' AND status_reason='probe_timeout' AND cardinality(recent_drops)=2) THEN
  RAISE EXCEPTION 'reconcile did not fix the drifted row';
 END IF;
 -- One more active account: exactly one more synced.
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind) VALUES(a4,a,ba,'zalo_personal');
 PERFORM set_config('app.tenant_id','',true);
 m := public.channel_health_reconcile();
 IF m <> n + 1 THEN RAISE EXCEPTION 'reconcile count % after %, expected one more', m, n; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.platform_channel_health WHERE channel_account_id=a4 AND account_tenant_id=a) THEN
  RAISE EXCEPTION 'reconcile did not sync a4';
 END IF;
END $suite$;
ROLLBACK;
