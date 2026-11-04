-- S2-05a, migration 0034: owner-side contract, always rolled back.
-- 0. No tenant context or lock_timeout leakage. 1. Parent/functions/partition catalog.
-- 2. Rollover/idempotent ensure. 3. UTC routing. 4. Idempotent raw writes.
-- 5. CHECKs and tenant FK. 6. Append-only/TRUNCATE. 7. Shape verification.
-- 8. Runway/maintenance. 9. FORCE RLS through parent and partition.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 before_tenant text := current_setting('app.tenant_id', true);
 before_timeout text := current_setting('lock_timeout');
 names text[];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 SELECT array_agg(p) INTO names FROM tenant_partitions_ensure('public.channel_events_raw', '2099-11-01') p;
 IF names IS DISTINCT FROM ARRAY['channel_events_raw_y2099m10','channel_events_raw_y2099m11','channel_events_raw_y2099m12','channel_events_raw_y2100m01','channel_events_raw_y2100m02'] THEN
  RAISE EXCEPTION 'rollover names differ: %', names;
 END IF;
 IF current_setting('app.tenant_id', true) IS DISTINCT FROM before_tenant OR
    current_setting('lock_timeout') IS DISTINCT FROM before_timeout THEN
  RAISE EXCEPTION 'ensure changed session settings';
 END IF;
END $suite$;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); ca2 uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 raw_id uuid := gen_random_uuid();
 parent regclass := 'public.channel_events_raw'::regclass;
 rel regclass; fn regprocedure; role text; priv text; got text; n integer; names text[];
 at_time timestamptz := '2099-12-31T23:59:59.999Z';
 sid text; month_start date; part text;
 tenant_expr constant text := '(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- 1. Parent catalog.
 IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_partitioned_table p ON p.partrelid=c.oid
   WHERE c.oid=parent AND c.relkind='p' AND c.relrowsecurity AND c.relforcerowsecurity
   AND pg_get_userbyid(c.relowner)='spa_migrator' AND p.partstrat='r' AND p.partdefid=0
   AND p.partnatts=1 AND p.partattrs::text=(SELECT attnum::text FROM pg_attribute WHERE attrelid=parent AND attname='stream_at')) THEN
  RAISE EXCEPTION 'parent partition catalog differs';
 END IF;
 SELECT array_agg(attname::text ORDER BY attnum) INTO names FROM pg_attribute WHERE attrelid=parent AND attnum>0 AND NOT attisdropped;
 IF names IS DISTINCT FROM ARRAY['id','tenant_id','channel_account_id','stream_id','stream_at','event_type','external_event_id','payload','created_at'] THEN
  RAISE EXCEPTION 'columns differ: %', names;
 END IF;
 SELECT array_agg(conname::text ORDER BY conname COLLATE "C") INTO names FROM pg_constraint WHERE conrelid=parent;
 IF names IS DISTINCT FROM ARRAY['channel_events_raw_channel_account_fk','channel_events_raw_event_type_format','channel_events_raw_external_event_id_length','channel_events_raw_payload_object','channel_events_raw_pkey','channel_events_raw_stream_at_matches_id','channel_events_raw_stream_id_format','channel_events_raw_stream_key'] THEN
  RAISE EXCEPTION 'constraints differ: %', names;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indrelid=parent AND indexrelid='public.channel_events_raw_external_event_idx'::regclass
  AND indkey::text='2 3 7' AND NOT indisunique) THEN RAISE EXCEPTION 'external index differs'; END IF;
 SELECT string_agg(pg_get_userbyid(x.grantee)||':'||x.privilege_type||CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY x.privilege_type)
 INTO got FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x WHERE c.oid=parent AND x.grantee<>c.relowner;
 IF got IS DISTINCT FROM 'spa_app:SELECT' THEN RAISE EXCEPTION 'parent ACL differs: %', got; END IF;
 SELECT string_agg(att.attname||':'||pg_get_userbyid(x.grantee)||':'||x.privilege_type||CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY att.attname COLLATE "C")
 INTO got FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) x WHERE att.attrelid=parent;
 IF got IS DISTINCT FROM 'channel_account_id:spa_app:INSERT,event_type:spa_app:INSERT,external_event_id:spa_app:INSERT,id:spa_app:INSERT,payload:spa_app:INSERT,stream_at:spa_app:INSERT,stream_id:spa_app:INSERT,tenant_id:spa_app:INSERT' THEN RAISE EXCEPTION 'column ACL differs: %', got; END IF;
 FOREACH role IN ARRAY ARRAY['spa_platform','spa_relay'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   IF has_table_privilege(role,parent,priv) OR (priv IN ('SELECT','INSERT','UPDATE','REFERENCES') AND has_any_column_privilege(role,parent,priv)) THEN
    RAISE EXCEPTION '% has %', role, priv;
   END IF;
  END LOOP;
 END LOOP;
 SELECT string_agg(t.tgname||':'||t.tgfoid::regprocedure::text, ',' ORDER BY t.tgname COLLATE "C") INTO got
 FROM pg_trigger t WHERE t.tgrelid=parent AND t.tgconstraint=0;
 IF got IS DISTINCT FROM 'append_only:channel_events_raw_append_only(),no_truncate:refuse_truncate()' THEN
  RAISE EXCEPTION 'parent triggers differ: %', got;
 END IF;
 IF tenant_partitioned_tables() IS DISTINCT FROM ARRAY[parent, 'public.messages'::regclass] THEN RAISE EXCEPTION 'closed list differs'; END IF;
 FOREACH fn IN ARRAY ARRAY['public.tenant_partitioned_tables()'::regprocedure,
  'public.tenant_partitions_ensure(regclass,date)'::regprocedure,
  'public.tenant_partitions_runway(regclass,timestamptz)'::regprocedure,
  'public.tenant_partitions_maintenance(integer,boolean,integer)'::regprocedure,
  'public.tenant_partitions_drop_expired(regclass,integer,timestamptz)'::regprocedure] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid=fn AND NOT p.prosecdef AND pg_get_userbyid(p.proowner)='spa_migrator'
   AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'] AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee=0 AND x.privilege_type='EXECUTE')) THEN
   RAISE EXCEPTION 'function protection differs: %', fn;
  END IF;
  FOREACH role IN ARRAY ARRAY['spa_app','spa_platform','spa_relay'] LOOP
   IF has_function_privilege(role,fn,'EXECUTE') THEN RAISE EXCEPTION '% can execute %', role, fn; END IF;
  END LOOP;
 END LOOP;
 -- 1b. Parent and every existing partition policy; partitions have no runtime ACL.
 FOR rel IN SELECT parent UNION ALL SELECT inhrelid FROM pg_inherits WHERE inhparent=parent LOOP
  IF (SELECT count(*) FROM pg_policy WHERE polrelid=rel)<>1 OR NOT EXISTS (
   SELECT 1 FROM pg_policy WHERE polrelid=rel AND polname='tenant_isolation' AND polpermissive
    AND polcmd='*' AND polroles='{0}' AND pg_get_expr(polqual,polrelid)=tenant_expr AND pg_get_expr(polwithcheck,polrelid)=tenant_expr) THEN
   RAISE EXCEPTION 'policy differs: %', rel;
  END IF;
  IF rel<>parent THEN
   IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid=rel AND c.relrowsecurity AND c.relforcerowsecurity
    AND c.relowner=(SELECT relowner FROM pg_class WHERE oid=parent)
    AND NOT EXISTS (SELECT 1 FROM aclexplode(c.relacl) x WHERE x.grantee<>c.relowner)
    AND NOT EXISTS (SELECT 1 FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) x WHERE att.attrelid=c.oid AND x.grantee<>c.relowner)) THEN
    RAISE EXCEPTION 'partition protection differs: %', rel;
   END IF;
   IF (SELECT count(*) FROM pg_trigger WHERE tgrelid=rel AND tgconstraint=0)<>2 OR NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid=rel AND tgname='append_only' AND tgparentid<>0 AND tgenabled='O' AND tgfoid='channel_events_raw_append_only()'::regprocedure)
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=rel AND tgname='no_truncate' AND tgparentid=0 AND tgtype=34 AND tgenabled='O' AND tgfoid='refuse_truncate()'::regprocedure)
    OR EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=rel AND conislocal) THEN
    RAISE EXCEPTION 'partition triggers/constraints differ: %', rel;
   END IF;
  END IF;
 END LOOP;
 -- 2. Idempotency and canonical rollover bounds.
 SELECT count(*) INTO n FROM tenant_partitions_ensure(parent,'2099-11-01');
 IF n<>0 THEN RAISE EXCEPTION 'second ensure created partitions'; END IF;
 FOR i IN -1..3 LOOP
  month_start := ('2099-11-01'::date+make_interval(months=>i))::date;
  part := 'channel_events_raw_'||to_char(month_start,'"y"YYYY"m"MM');
  IF (SELECT pg_get_expr(relpartbound,oid) FROM pg_class WHERE oid=to_regclass('public.'||part)) IS DISTINCT FROM audit_logs_month_bound(month_start) THEN
   RAISE EXCEPTION 'bound differs: %', part;
  END IF;
 END LOOP;
 -- Tenant fixtures follow channel-accounts.test.sql; no global data survives rollback.
 PERFORM set_config('app.tenant_id',b::text,true);
 INSERT INTO tenants(id,tenant_id,name,slug) VALUES(b,b,'Raw B','s-'||replace(b::text,'-',''));
 INSERT INTO branches(id,tenant_id,name) VALUES(bb,b,'Raw B');
 INSERT INTO users(id,tenant_id,full_name,email) VALUES(ub,b,'B','b@spa.vn');
 INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by) VALUES(cb,b,bb,'zalo_personal',ub);
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants(id,tenant_id,name,slug) VALUES(a,a,'Raw A','s-'||replace(a::text,'-',''));
 INSERT INTO branches(id,tenant_id,name) VALUES(ba,a,'Raw A');
 INSERT INTO users(id,tenant_id,full_name,email) VALUES(ua,a,'A','a@spa.vn');
 INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by) VALUES(ca,a,ba,'zalo_personal',ua),(ca2,a,ba,'zalo_personal',ua);
 -- 3. Backlogged raw from the previous month routes before checking December/January.
 INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,payload)
 VALUES(gen_random_uuid(),a,ca,(extract(epoch FROM '2099-10-31T23:59:59.999Z'::timestamptz)*1000)::bigint::text||'-0',
   '2099-10-31T23:59:59.999Z','message','{}') RETURNING tableoid::regclass::text INTO got;
 IF got<>'channel_events_raw_y2099m10' THEN RAISE EXCEPTION 'backlog route: %', got; END IF;
 -- UTC routing under a non-UTC session.
 PERFORM set_config('TimeZone','Asia/Ho_Chi_Minh',true);
 sid := (extract(epoch FROM at_time)*1000)::bigint::text||'-0';
 INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload)
 VALUES(raw_id,a,ca,sid,at_time,'message',NULL,'{}');
 SELECT tableoid::regclass::text INTO got FROM channel_events_raw WHERE id=raw_id;
 IF got<>'channel_events_raw_y2099m12' THEN RAISE EXCEPTION 'December route: %', got; END IF;
 INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,payload)
 VALUES(gen_random_uuid(),a,ca,(extract(epoch FROM '2100-01-01T00:00:00Z'::timestamptz)*1000)::bigint::text||'-0','2100-01-01T00:00:00Z','message','{}') RETURNING tableoid::regclass::text INTO got;
 IF got<>'channel_events_raw_y2100m01' THEN RAISE EXCEPTION 'January route: %', got; END IF;
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,(extract(epoch FROM '2100-03-01T00:00:00Z'::timestamptz)*1000)::bigint::text||'-0','2100-03-01T00:00:00Z','message',NULL,'{}');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;

 -- 4. Idempotent write, account-scoped key.
 WITH inserted AS (INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,payload)
 VALUES(gen_random_uuid(),a,ca,sid,at_time,'message','{}') ON CONFLICT DO NOTHING RETURNING id) SELECT count(*) INTO n FROM inserted;
 IF n<>0 OR (SELECT count(*) FROM channel_events_raw WHERE stream_id=sid)<>1 THEN RAISE EXCEPTION 'duplicate raw write'; END IF;
 INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,payload)
 VALUES(gen_random_uuid(),a,ca2,sid,at_time,'message','{}');
 IF (SELECT count(*) FROM channel_events_raw WHERE stream_id=sid)<>2 THEN RAISE EXCEPTION 'account key not scoped'; END IF;
 -- 5. Redis sequence accepts the full 20-digit u64 maximum; 21 digits fail.
 INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,payload)
 VALUES(gen_random_uuid(),a,ca,split_part(sid,'-',1)||'-18446744073709551615',at_time,'message','{}');
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,payload)
  VALUES(gen_random_uuid(),a,ca,split_part(sid,'-',1)||'-'||repeat('1',21),at_time,'message','{}');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 -- Core-derived CHECKs only; no payload size restriction.
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,'abc',at_time,'message',NULL,'{}');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,'1-',at_time,'message',NULL,'{}');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,'1234567890123456-0',at_time,'message',NULL,'{}');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,sid,at_time+interval '1 millisecond','message',NULL,'{}');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,sid,at_time,'Message',NULL,'{}');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,sid,at_time,repeat('x',65),NULL,'{}');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,split_part(sid,'-',1)||'-1',at_time,repeat('x',64),repeat('x',128),'{}');
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,sid,at_time,'message',repeat('x',129),'{}');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,sid,at_time,'message','','{}');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,ca,sid,at_time,'message',NULL,'[]');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_events_raw(id,tenant_id,channel_account_id,stream_id,stream_at,event_type,external_event_id,payload) VALUES(gen_random_uuid(),a,cb,sid,at_time,'message',NULL,'{}');
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL;
 END;

 -- 6. Append-only even for the owner.
 BEGIN
  UPDATE channel_events_raw SET event_type='recall' WHERE id=raw_id;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  DELETE FROM channel_events_raw WHERE id=raw_id;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  TRUNCATE channel_events_raw;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  EXECUTE format('TRUNCATE public.%I','channel_events_raw_y2099m12');
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;

 -- 7. Each malformed shape is rolled back by its own expected-error block.
 BEGIN
  CREATE TABLE channel_events_raw_y2101m01 (LIKE channel_events_raw INCLUDING ALL);
  PERFORM tenant_partitions_ensure(parent,'2101-01-01');
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
 END;
 BEGIN
  GRANT SELECT ON channel_events_raw_y2099m11 TO spa_app;
  PERFORM tenant_partitions_ensure(parent,'2099-11-01');
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
 END;
 BEGIN
  DROP TRIGGER no_truncate ON channel_events_raw_y2099m11;
  PERFORM tenant_partitions_ensure(parent,'2099-11-01');
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
 END;
 BEGIN
  CREATE POLICY extra ON channel_events_raw_y2099m11 USING (true);
  PERFORM tenant_partitions_ensure(parent,'2099-11-01');
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
 END;
 BEGIN
  CREATE TABLE channel_events_raw_default (LIKE channel_events_raw INCLUDING ALL EXCLUDING INDEXES);
  ALTER TABLE channel_events_raw ATTACH PARTITION channel_events_raw_default DEFAULT;
  PERFORM tenant_partitions_ensure(parent,'2099-11-01');
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
 END;
 BEGIN
  PERFORM tenant_partitions_ensure('public.audit_logs','2099-11-01');
  RAISE EXCEPTION 'expected invalid_parameter_value';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
 BEGIN
  PERFORM tenant_partitions_ensure('public.channel_accounts','2099-11-01');
  RAISE EXCEPTION 'expected invalid_parameter_value';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
 BEGIN
  PERFORM tenant_partitions_ensure(parent,'2099-11-15');
  RAISE EXCEPTION 'expected invalid_parameter_value';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
 BEGIN
  PERFORM tenant_partitions_ensure(NULL,'2099-11-01');
  RAISE EXCEPTION 'expected invalid_parameter_value';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
 BEGIN
  PERFORM tenant_partitions_ensure(parent,NULL);
  RAISE EXCEPTION 'expected invalid_parameter_value';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;

 -- Non-owner guard executes before the closed-list check, locking or creating anything.
 -- pg_class is owned by the bootstrap superuser, not spa_migrator; no role grants needed.
 BEGIN
  PERFORM tenant_partitions_ensure('pg_catalog.pg_class','2102-01-01');
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN
  IF position('caller must own parent' IN SQLERRM)=0 THEN RAISE EXCEPTION 'wrong owner failure: %',SQLERRM; END IF;
 END;
 IF to_regclass('public.pg_class_y2102m01') IS NOT NULL THEN RAISE EXCEPTION 'non-owner created a table'; END IF;
 -- 8. Runway counts future coverage from the requested month, including a backlog month.
 IF tenant_partitions_runway(parent,'2099-10-15')<>4 THEN RAISE EXCEPTION 'backlog runway differs'; END IF;
 -- Runway and maintenance.
 IF tenant_partitions_runway(parent,'2099-11-15')<>3 OR tenant_partitions_runway(parent,'2098-01-15')<>-1 THEN
  RAISE EXCEPTION 'runway differs'; END IF;
 got := tenant_partitions_maintenance(2,false);
 IF got NOT LIKE 'partitions: ok%' THEN RAISE EXCEPTION 'first maintenance: %',got; END IF;
 got := tenant_partitions_maintenance(2,false);
 IF got NOT LIKE 'partitions: ok%' OR got LIKE '%created%' THEN RAISE EXCEPTION 'second maintenance: %',got; END IF;
 got := tenant_partitions_maintenance(3,true);
 IF got NOT LIKE 'partitions: ok%' THEN RAISE EXCEPTION 'check-only: %',got; END IF;
 BEGIN
  part := 'channel_events_raw_'||to_char(date_trunc('month',now() AT TIME ZONE 'UTC')+interval '3 months','"y"YYYY"m"MM');
  EXECUTE format('DROP TABLE public.%I',part);
  PERFORM tenant_partitions_maintenance(3,true);
  RAISE EXCEPTION 'expected object_not_in_prerequisite_state';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN
  IF position('ALERT: ' IN SQLERRM)=0 OR position(' runway ' IN SQLERRM)=0 THEN RAISE EXCEPTION 'wrong alert: %',SQLERRM; END IF;
 END;
 BEGIN
  PERFORM tenant_partitions_maintenance(4,true);
  RAISE EXCEPTION 'expected invalid_parameter_value';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
 BEGIN
  PERFORM tenant_partitions_maintenance(-1,true);
  RAISE EXCEPTION 'expected invalid_parameter_value';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
 BEGIN
  PERFORM tenant_partitions_maintenance(NULL,true);
  RAISE EXCEPTION 'expected invalid_parameter_value';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
 BEGIN
  PERFORM tenant_partitions_maintenance(2,NULL);
  RAISE EXCEPTION 'expected invalid_parameter_value';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;

 -- 9. FORCE RLS applies to parent and direct partition reads as owner.
 PERFORM set_config('app.tenant_id',b::text,true);
 IF EXISTS(SELECT 1 FROM channel_events_raw WHERE tenant_id=a) OR
    EXISTS(SELECT 1 FROM channel_events_raw_y2099m12 WHERE tenant_id=a) THEN
  RAISE EXCEPTION 'owner FORCE RLS leaked tenant A'; END IF;
END $suite$;
ROLLBACK;
