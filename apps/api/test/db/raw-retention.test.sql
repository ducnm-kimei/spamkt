-- S2-10a: owner-side raw retention contract; all changes rolled back.
-- A. Catalog/roles. B. Real-time maintenance/settings. C. Invalid parameters.
-- D setup. E. Malformed partitions. D1-2. F. Ensure/runway. D3-5. A final ACL.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 parent regclass := 'public.channel_events_raw'::regclass;
 fn regprocedure; role text; got text; names text[]; expected text[];
 anchor date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
 before_tenant text := current_setting('app.tenant_id', true);
 before_timeout text := current_setting('lock_timeout');
 message_oids oid[]; after_oids oid[];
 n integer; before_n integer; days integer; other regclass; month_start date; part text;
 a uuid := gen_random_uuid(); ba uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ca uuid := gen_random_uuid();
 old_id uuid := gen_random_uuid(); kept_id uuid := gen_random_uuid();
 stream_at timestamptz; at_time timestamptz;
 real_month date; real_part text;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- A. No old overload; fixed invoker configuration and no runtime execution/membership.
 IF to_regprocedure('public.tenant_partitions_maintenance(integer,boolean)') IS NOT NULL THEN
  RAISE EXCEPTION 'old maintenance overload remains';
 END IF;
 FOREACH fn IN ARRAY ARRAY['public.tenant_partitions_maintenance(integer,boolean,integer)'::regprocedure,
  'public.tenant_partitions_drop_expired(regclass,integer,timestamptz)'::regprocedure] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid=fn AND NOT p.prosecdef
   AND pg_get_userbyid(p.proowner)='spa_migrator'
   AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
   AND NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) s WHERE s LIKE 'app.tenant_id=%')
   AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x
    WHERE x.grantee=0 AND x.privilege_type='EXECUTE')) THEN
   RAISE EXCEPTION 'function protection differs: %',fn;
  END IF;
  FOREACH role IN ARRAY ARRAY['spa_app','spa_platform','spa_relay','spa_gateway'] LOOP
   IF to_regrole(role) IS NOT NULL THEN
    IF has_function_privilege(role,fn,'EXECUTE') OR pg_has_role(role,'spa_migrator','USAGE') THEN
     RAISE EXCEPTION 'runtime role % can execute % or use migrator',role,fn;
    END IF;
   END IF;
  END LOOP;
 END LOOP;
 SELECT string_agg(pg_get_userbyid(x.grantee)||':'||x.privilege_type||CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY x.privilege_type)
 INTO got FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x WHERE c.oid=parent AND x.grantee<>c.relowner;
 IF got IS DISTINCT FROM 'spa_app:SELECT' THEN RAISE EXCEPTION 'parent ACL differs: %',got; END IF;
 SELECT string_agg(att.attname||':'||pg_get_userbyid(x.grantee)||':'||x.privilege_type||CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY att.attname COLLATE "C")
 INTO got FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) x WHERE att.attrelid=parent;
 IF got IS DISTINCT FROM 'channel_account_id:spa_app:INSERT,event_type:spa_app:INSERT,external_event_id:spa_app:INSERT,id:spa_app:INSERT,payload:spa_app:INSERT,stream_at:spa_app:INSERT,stream_id:spa_app:INSERT,tenant_id:spa_app:INSERT' THEN
  RAISE EXCEPTION 'column ACL differs: %',got;
 END IF;
 -- Alarm fixtures use the wall clock, independently of synthetic rollover anchors.
 real_month := (date_trunc('month',now() AT TIME ZONE 'UTC')-interval '6 months')::date;
 real_part := 'channel_events_raw_'||to_char(real_month,'"y"YYYY"m"MM');
 EXECUTE format('CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.channel_events_raw %s',
  real_part,public.audit_logs_month_bound(real_month));
 IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_inherits i ON i.inhrelid=c.oid
  WHERE c.oid=to_regclass('public.'||real_part) AND i.inhparent=parent
   AND pg_get_expr(c.relpartbound,c.oid)=public.audit_logs_month_bound(real_month)) THEN
  RAISE EXCEPTION 'overdue fixture is not a canonical raw partition';
 END IF;
 -- Old expired months fail diagnostics without dropping anything.
 BEGIN
  PERFORM tenant_partitions_maintenance(2,true,30);
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN
  IF SQLERRM NOT LIKE '%raw retention overdue%' THEN RAISE; END IF;
 END;
 -- A skipped drop with months already beyond the grace cutoff must fail the unit path too.
 BEGIN
  -- Simulate the drop helper's 55P03 without a second database connection.
  EXECUTE $stub$CREATE OR REPLACE FUNCTION public.tenant_partitions_drop_expired(
   "parent" regclass, "retention_days" integer, "at" timestamptz DEFAULT now())
   RETURNS SETOF text LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $body$
   BEGIN RAISE EXCEPTION 'simulated raw drop lock timeout' USING ERRCODE = '55P03'; END $body$ $stub$;
  PERFORM tenant_partitions_maintenance(2,false,30);
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN
  IF SQLERRM NOT LIKE '%raw retention overdue%' THEN RAISE; END IF;
 END;
 IF to_regclass('public.'||real_part) IS NULL THEN
  RAISE EXCEPTION 'alarm checks removed overdue fixture';
 END IF;
 EXECUTE format('DROP TABLE public.%I',real_part);
 -- B. Five old raw months are dropped; every messages partition keeps its OID.
 PERFORM tenant_partitions_ensure(parent,(anchor-interval '6 months')::date);
 PERFORM tenant_partitions_ensure('public.messages',(anchor-interval '6 months')::date);
 SELECT array_agg(inhrelid ORDER BY inhrelid) INTO message_oids FROM pg_inherits WHERE inhparent='public.messages'::regclass;
 SELECT array_agg('channel_events_raw_'||to_char(anchor+make_interval(months=>i),'"y"YYYY"m"MM') ORDER BY i)
 INTO expected FROM generate_series(-7,-3) i;
 FOREACH part IN ARRAY expected LOOP
  IF to_regclass('public.'||part) IS NULL THEN RAISE EXCEPTION 'check-only removed %',part; END IF;
 END LOOP;
 got := tenant_partitions_maintenance(2,false,30);
 IF got NOT LIKE 'partitions: ok%' OR got NOT LIKE '%raw retention 30 day(s)%' THEN
  RAISE EXCEPTION 'maintenance result: %',got;
 END IF;
 -- Compare the dropped list exactly, even if other real months already existed.
 SELECT array_agg(p ORDER BY p) INTO names FROM unnest(string_to_array(split_part(got,'; dropped ',2),', ')) p
 WHERE p=ANY(expected);
 IF names IS DISTINCT FROM expected THEN RAISE EXCEPTION 'real dropped names: %',names; END IF;
 FOREACH part IN ARRAY expected LOOP
  IF to_regclass('public.'||part) IS NOT NULL THEN RAISE EXCEPTION 'expired month remains: %',part; END IF;
 END LOOP;
 FOR i IN -1..3 LOOP
  part := 'channel_events_raw_'||to_char(anchor+make_interval(months=>i),'"y"YYYY"m"MM');
  IF to_regclass('public.'||part) IS NULL THEN RAISE EXCEPTION 'live month missing: %',part; END IF;
 END LOOP;
 SELECT array_agg(inhrelid ORDER BY inhrelid) INTO after_oids FROM pg_inherits WHERE inhparent='public.messages'::regclass;
 IF after_oids IS DISTINCT FROM message_oids THEN RAISE EXCEPTION 'messages partitions changed'; END IF;
 got := tenant_partitions_maintenance(2,false,30);
 IF got LIKE '%dropped%' OR got LIKE '%created%' THEN RAISE EXCEPTION 'maintenance not idempotent: %',got; END IF;
 IF current_setting('app.tenant_id',true) IS DISTINCT FROM before_tenant OR
    current_setting('lock_timeout') IS DISTINCT FROM before_timeout THEN
  RAISE EXCEPTION 'maintenance changed session settings';
 END IF;
 -- A recent month is still within the alarm grace period (never signal every skipped drop).
 real_month := (date_trunc('month',now() AT TIME ZONE 'UTC')-interval '2 months')::date;
 real_part := 'channel_events_raw_'||to_char(real_month,'"y"YYYY"m"MM');
 EXECUTE format('CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.channel_events_raw %s',
  real_part,public.audit_logs_month_bound(real_month));
 got := tenant_partitions_maintenance(2,true,30);
 IF to_regclass('public.'||real_part) IS NULL OR got LIKE '%dropped%' THEN
  RAISE EXCEPTION 'grace-period check dropped a partition';
 END IF;
 BEGIN
  -- Simulate the drop helper's 55P03 without a second database connection.
  EXECUTE $stub$CREATE OR REPLACE FUNCTION public.tenant_partitions_drop_expired(
   "parent" regclass, "retention_days" integer, "at" timestamptz DEFAULT now())
   RETURNS SETOF text LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $body$
   BEGIN RAISE EXCEPTION 'simulated raw drop lock timeout' USING ERRCODE = '55P03'; END $body$ $stub$;
  got := tenant_partitions_maintenance(2,false,30);
  IF got NOT LIKE '%raw retention skipped (lock timeout)%' THEN
   RAISE EXCEPTION 'fresh skipped drop did not stay a warning';
  END IF;
  RAISE EXCEPTION 'rollback simulated drop';
 EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'rollback simulated drop' THEN RAISE; END IF;
 END;
 -- Remove the wall-clock fixture before ensure/runway and synthetic 2100 cases.
 EXECUTE format('DROP TABLE public.%I',real_part);
 PERFORM tenant_partitions_maintenance(2,false,30);
 -- A bad retention setting must never mask an exhausted runway in check-only mode.
 FOREACH days IN ARRAY ARRAY[29,91,NULL]::integer[] LOOP
  BEGIN
   part := 'channel_events_raw_'||to_char(anchor,'"y"YYYY"m"MM');
   EXECUTE format('DROP TABLE public.%I',part);
   PERFORM tenant_partitions_maintenance(2,true,days);
   RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
  EXCEPTION WHEN object_not_in_prerequisite_state THEN
   IF SQLERRM NOT LIKE '% runway %' THEN RAISE; END IF;
  END;
  got := tenant_partitions_maintenance(2,true,days);
  IF got NOT LIKE 'partitions: ok%' THEN RAISE EXCEPTION 'invalid retention blocked check-only'; END IF;
 END LOOP;
 -- C. Every rejected call leaves messages partitions alone.
 SELECT count(*) INTO before_n FROM pg_inherits WHERE inhparent='public.messages'::regclass;
 FOREACH days IN ARRAY ARRAY[29,91,NULL]::integer[] LOOP
  BEGIN
   PERFORM tenant_partitions_maintenance(2,false,days);
   RAISE EXCEPTION 'expected invalid_parameter_value';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  IF (SELECT count(*) FROM pg_inherits WHERE inhparent='public.messages'::regclass)<>before_n THEN
   RAISE EXCEPTION 'invalid maintenance changed messages';
  END IF;
  BEGIN
   PERFORM tenant_partitions_drop_expired(parent,days);
   RAISE EXCEPTION 'expected invalid_parameter_value';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  IF (SELECT count(*) FROM pg_inherits WHERE inhparent='public.messages'::regclass)<>before_n THEN
   RAISE EXCEPTION 'invalid retention changed messages';
  END IF;
 END LOOP;
 BEGIN
  PERFORM tenant_partitions_drop_expired(parent,30,NULL);
  RAISE EXCEPTION 'expected invalid_parameter_value';
 EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
 IF (SELECT count(*) FROM pg_inherits WHERE inhparent='public.messages'::regclass)<>before_n THEN
  RAISE EXCEPTION 'null at changed messages';
 END IF;
 FOREACH other IN ARRAY ARRAY['public.messages'::regclass,'public.audit_logs'::regclass,
  'public.channel_accounts'::regclass,NULL] LOOP
  BEGIN
   PERFORM tenant_partitions_drop_expired(other,30);
   RAISE EXCEPTION 'expected invalid_parameter_value';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  IF (SELECT count(*) FROM pg_inherits WHERE inhparent='public.messages'::regclass)<>before_n THEN
   RAISE EXCEPTION 'invalid parent changed messages';
  END IF;
 END LOOP;
 BEGIN
  PERFORM tenant_partitions_drop_expired('pg_catalog.pg_class',30);
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN
  IF SQLERRM NOT LIKE '%caller must own parent%' THEN RAISE; END IF;
 END;
 IF (SELECT count(*) FROM pg_inherits WHERE inhparent='public.messages'::regclass)<>before_n THEN
  RAISE EXCEPTION 'non-owner call changed messages';
 END IF;
 -- D setup. Tenant-scoped fixture; future raw rows exercise real partition deletion.
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants(id,tenant_id,name,slug) VALUES(a,a,'Retention A','s-'||replace(a::text,'-',''));
 INSERT INTO branches(id,tenant_id,name) VALUES(ba,a,'Retention A');
 INSERT INTO users(id,tenant_id,full_name,email) VALUES(ua,a,'A','a@spa.vn');
 INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by) VALUES(ca,a,ba,'zalo_personal',ua);
 PERFORM tenant_partitions_ensure(parent,'2099-12-01');
 PERFORM tenant_partitions_ensure(parent,'2100-03-01');
 FOREACH stream_at IN ARRAY ARRAY['2099-11-15T00:00Z'::timestamptz,'2100-02-15T00:00Z'::timestamptz] LOOP
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,payload)
  VALUES(CASE WHEN stream_at<'2100-01-01'::timestamptz THEN old_id ELSE kept_id END,a,ca,
   (extract(epoch FROM stream_at)*1000)::bigint::text||'-0',stream_at,'message','{}');
 END LOOP;
 -- E. Both errors roll back the rename; no earlier eligible partition can be dropped.
 BEGIN
  ALTER TABLE public.channel_events_raw_y2099m11 RENAME TO channel_events_raw_old;
  PERFORM tenant_partitions_drop_expired(parent,30,'2100-03-15T00:00Z');
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
 IF to_regclass('public.channel_events_raw_y2099m11') IS NULL OR to_regclass('public.channel_events_raw_y2099m12') IS NULL THEN
  RAISE EXCEPTION 'malformed name caused partial drop';
 END IF;
 BEGIN
  ALTER TABLE public.channel_events_raw_y2099m11 RENAME TO channel_events_raw_y2098m01;
  PERFORM tenant_partitions_drop_expired(parent,30,'2100-03-15T00:00Z');
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
 IF to_regclass('public.channel_events_raw_y2099m11') IS NULL OR to_regclass('public.channel_events_raw_y2099m12') IS NULL THEN
  RAISE EXCEPTION 'wrong bound caused partial drop';
 END IF;
 -- D1-2. 90-day cutoff then 30-day cutoff; compare only the synthetic month group.
 FOR i IN 1..2 LOOP
  days := CASE i WHEN 1 THEN 90 ELSE 30 END;
  expected := CASE i WHEN 1 THEN ARRAY['channel_events_raw_y2099m11']
   ELSE ARRAY['channel_events_raw_y2099m12','channel_events_raw_y2100m01'] END;
  SELECT coalesce(array_agg(p ORDER BY p),ARRAY[]::text[]) INTO names FROM tenant_partitions_drop_expired(parent,days,'2100-03-15T00:00Z') p
   WHERE p>='channel_events_raw_y2099m11';
  IF names IS DISTINCT FROM expected THEN RAISE EXCEPTION 'D% dropped: %',i,names; END IF;
  SELECT count(*) INTO n FROM tenant_partitions_drop_expired(parent,days,'2100-03-15T00:00Z');
  IF n<>0 THEN RAISE EXCEPTION 'D% not idempotent',i; END IF;
  FOR j IN (CASE WHEN i=1 THEN -1 ELSE 1 END)..5 LOOP
   part := 'channel_events_raw_'||to_char('2100-01-01'::date+make_interval(months=>j),'"y"YYYY"m"MM');
   IF to_regclass('public.'||part) IS NULL THEN RAISE EXCEPTION 'D% lost live partition %',i,part; END IF;
  END LOOP;
 END LOOP;
 IF NOT EXISTS (SELECT 1 FROM channel_events_raw WHERE id=kept_id AND tenant_id=a) OR
    EXISTS (SELECT 1 FROM channel_events_raw WHERE id=old_id AND tenant_id=a) THEN
  RAISE EXCEPTION 'retained/deleted fixture rows differ';
 END IF;
 SELECT array_agg(inhrelid ORDER BY inhrelid) INTO after_oids FROM pg_inherits WHERE inhparent='public.messages'::regclass;
 IF after_oids IS DISTINCT FROM message_oids THEN RAISE EXCEPTION 'synthetic retention changed messages'; END IF;
 -- F. Previous month was never dropped/recreated; future runway is still three.
 SELECT count(*) INTO n FROM tenant_partitions_ensure(parent,'2100-03-01');
 IF n<>0 OR tenant_partitions_runway(parent,'2100-03-15T00:00Z')<>3 THEN
  RAISE EXCEPTION 'ensure/runway changed after retention';
 END IF;
 -- D3-5. Previous month protection, just before cutoff, inclusive equality.
 FOR i IN 3..5 LOOP
  at_time := CASE i WHEN 3 THEN '2100-03-31T12:00Z'::timestamptz
   WHEN 4 THEN '2100-04-14T23:59:59.999Z'::timestamptz ELSE '2100-04-15T00:00Z'::timestamptz END;
  days := CASE i WHEN 3 THEN 30 ELSE 45 END;
  expected := CASE i WHEN 5 THEN ARRAY['channel_events_raw_y2100m02'] ELSE ARRAY[]::text[] END;
  SELECT coalesce(array_agg(p ORDER BY p),ARRAY[]::text[]) INTO names FROM tenant_partitions_drop_expired(parent,days,at_time) p
   WHERE p>='channel_events_raw_y2099m11';
  IF names IS DISTINCT FROM expected THEN RAISE EXCEPTION 'D% dropped: %',i,names; END IF;
  SELECT count(*) INTO n FROM tenant_partitions_drop_expired(parent,days,at_time);
  IF n<>0 THEN RAISE EXCEPTION 'D% not idempotent',i; END IF;
  FOR j IN (CASE WHEN i=5 THEN 3 ELSE 2 END)..6 LOOP
   part := 'channel_events_raw_'||to_char('2100-01-01'::date+make_interval(months=>j-1),'"y"YYYY"m"MM');
   IF to_regclass('public.'||part) IS NULL THEN RAISE EXCEPTION 'D% lost live partition %',i,part; END IF;
  END LOOP;
 END LOOP;
 -- A final. Parent ACL and column INSERT privileges remain exactly unchanged.
 SELECT string_agg(pg_get_userbyid(x.grantee)||':'||x.privilege_type||CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY x.privilege_type)
 INTO got FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x WHERE c.oid=parent AND x.grantee<>c.relowner;
 IF got IS DISTINCT FROM 'spa_app:SELECT' THEN RAISE EXCEPTION 'parent ACL differs: %',got; END IF;
 SELECT string_agg(att.attname||':'||pg_get_userbyid(x.grantee)||':'||x.privilege_type||CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY att.attname COLLATE "C")
 INTO got FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) x WHERE att.attrelid=parent;
 IF got IS DISTINCT FROM 'channel_account_id:spa_app:INSERT,event_type:spa_app:INSERT,external_event_id:spa_app:INSERT,id:spa_app:INSERT,payload:spa_app:INSERT,stream_at:spa_app:INSERT,stream_id:spa_app:INSERT,tenant_id:spa_app:INSERT' THEN
  RAISE EXCEPTION 'column ACL differs: %',got;
 END IF;
END $suite$;
ROLLBACK;
