-- S5-03a: request/history catalog, constraints, tenant isolation and append-only behavior.
-- Run as spa_migrator and always roll back.
\set ON_ERROR_STOP 1
BEGIN;
SET LOCAL TIME ZONE 'UTC';

DO $catalog$
DECLARE
 tbl regclass;
 got text;
 expected text;
 index_n integer;
 r record;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 FOR r IN SELECT * FROM (VALUES
  ('public.time_off_requests'::regclass, 'time_off_requests_branch_fk,time_off_requests_decided_by_fk,time_off_requests_decision_fields_pair,time_off_requests_decision_reason_length,time_off_requests_decision_reason_rejected,time_off_requests_decision_status_pair,time_off_requests_pkey,time_off_requests_range,time_off_requests_reason_length,time_off_requests_requested_by_fk,time_off_requests_status,time_off_requests_tenant_id_id_key,time_off_requests_user_fk,time_off_requests_version_positive'),
  ('public.shift_swap_requests'::regclass, 'shift_swap_requests_branch_fk,shift_swap_requests_decided_by_fk,shift_swap_requests_decision_fields_pair,shift_swap_requests_decision_reason_length,shift_swap_requests_decision_reason_rejected,shift_swap_requests_decision_status_pair,shift_swap_requests_pkey,shift_swap_requests_reason_length,shift_swap_requests_status,shift_swap_requests_target_template_fk,shift_swap_requests_tenant_id_id_key,shift_swap_requests_user_fk,shift_swap_requests_version_positive'),
  ('public.time_off_request_history'::regclass, 'time_off_request_history_actor_fk,time_off_request_history_from_status,time_off_request_history_pkey,time_off_request_history_request_fk,time_off_request_history_tenant_id_id_key,time_off_request_history_to_status'),
  ('public.shift_swap_request_history'::regclass, 'shift_swap_request_history_actor_fk,shift_swap_request_history_from_status,shift_swap_request_history_pkey,shift_swap_request_history_request_fk,shift_swap_request_history_tenant_id_id_key,shift_swap_request_history_to_status')
 ) AS v(table_oid, constraints) LOOP
  tbl := r.table_oid;
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
   AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
   RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', tbl;
  END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = tbl;
  IF got IS DISTINCT FROM 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
   RAISE EXCEPTION '%: policies are %', tbl, got;
  END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got
   FROM pg_constraint WHERE conrelid = tbl;
  IF got IS DISTINCT FROM r.constraints THEN RAISE EXCEPTION '%: constraints are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END || ':' || x.privilege_type AS e
    FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) AS acl;
  expected := CASE WHEN tbl IN ('public.time_off_requests'::regclass, 'public.shift_swap_requests'::regclass)
   THEN 'spa_app:INSERT,spa_app:SELECT' ELSE 'spa_app:SELECT' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;
 END LOOP;

 -- S16-06a: validate existing rows and restore the original migrator owner ACL.
 FOR r IN SELECT * FROM (VALUES
  ('public.time_off_requests'::regclass, 'time_off_requests_user_fk'),
  ('public.shift_swap_requests'::regclass, 'shift_swap_requests_user_fk')
 ) AS v(table_oid, name) LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = r.table_oid
   AND relacl @> acldefault('r', relowner)) THEN
   RAISE EXCEPTION '%: migrator owner table privileges differ from the original default ACL', r.table_oid;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
   WHERE conrelid = r.table_oid AND conname = r.name AND convalidated) THEN
   RAISE EXCEPTION '%: expected a validated constraint', r.name;
  END IF;
  SELECT pg_get_constraintdef(oid) INTO got
   FROM pg_constraint WHERE conrelid = r.table_oid AND conname = r.name;
  IF got IS DISTINCT FROM 'FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)' THEN
   RAISE EXCEPTION '%: definition is %', r.name, got;
  END IF;
 END LOOP;

 FOR r IN SELECT * FROM (VALUES
  ('public.time_off_requests'::regclass, 'decided_at:spa_app:UPDATE,decided_by:spa_app:UPDATE,decision_reason:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE'),
  ('public.shift_swap_requests'::regclass, 'decided_at:spa_app:UPDATE,decided_by:spa_app:UPDATE,decision_reason:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE'),
  ('public.time_off_request_history'::regclass, 'actor_user_id:spa_app:INSERT,from_status:spa_app:INSERT,id:spa_app:INSERT,request_id:spa_app:INSERT,tenant_id:spa_app:INSERT,to_status:spa_app:INSERT'),
  ('public.shift_swap_request_history'::regclass, 'actor_user_id:spa_app:INSERT,from_status:spa_app:INSERT,id:spa_app:INSERT,request_id:spa_app:INSERT,tenant_id:spa_app:INSERT,to_status:spa_app:INSERT')
 ) AS v(table_oid, privileges) LOOP
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type AS e
    FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = r.table_oid) AS acl;
  IF got IS DISTINCT FROM r.privileges THEN RAISE EXCEPTION '%: column ACL is %', r.table_oid, got; END IF;
 END LOOP;

 FOR r IN SELECT * FROM (VALUES
  ('public.time_off_requests'::regclass, 8, 'time_off_requests_active_user_starts_idx,time_off_requests_branch_status_starts_idx,time_off_requests_decided_by_idx,time_off_requests_performer_idx,time_off_requests_requested_by_idx,time_off_requests_user_idx'),
  ('public.shift_swap_requests'::regclass, 7, 'shift_swap_requests_decided_by_idx,shift_swap_requests_source_idx,shift_swap_requests_target_status_idx,shift_swap_requests_target_template_idx,shift_swap_requests_user_idx'),
  ('public.time_off_request_history'::regclass, 4, 'time_off_request_history_actor_idx,time_off_request_history_request_idx'),
  ('public.shift_swap_request_history'::regclass, 4, 'shift_swap_request_history_actor_idx,shift_swap_request_history_request_idx')
 ) AS v(table_oid, index_count, index_names) LOOP
  SELECT count(*) INTO index_n FROM pg_index WHERE indrelid = r.table_oid;
  IF index_n <> r.index_count THEN RAISE EXCEPTION '%: index count is %', r.table_oid, index_n; END IF;
  SELECT string_agg(c.relname, ',' ORDER BY c.relname COLLATE "C") INTO got
   FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
   WHERE i.indrelid = r.table_oid AND NOT i.indisprimary AND NOT i.indisunique;
  IF got IS DISTINCT FROM r.index_names THEN RAISE EXCEPTION '%: indexes are %', r.table_oid, got; END IF;
 END LOOP;

 FOR r IN SELECT * FROM (VALUES
  ('public.time_off_requests'::regclass, 'no_truncate'),
  ('public.shift_swap_requests'::regclass, 'no_truncate'),
  ('public.time_off_request_history'::regclass, 'append_only,no_truncate'),
  ('public.shift_swap_request_history'::regclass, 'append_only,no_truncate')
 ) AS v(table_oid, trigger_names) LOOP
  SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") INTO got
   FROM pg_trigger WHERE tgrelid = r.table_oid AND NOT tgisinternal AND tgenabled = 'O';
  IF got IS DISTINCT FROM r.trigger_names THEN RAISE EXCEPTION '%: triggers are %', r.table_oid, got; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
   WHERE t.tgrelid = r.table_oid AND t.tgname = 'no_truncate' AND NOT t.tgisinternal
    AND pg_get_triggerdef(t.oid) LIKE 'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.' || c.relname ||
     ' FOR EACH STATEMENT EXECUTE FUNCTION %refuse_truncate()') THEN
   RAISE EXCEPTION '%: no_truncate definition differs', r.table_oid;
  END IF;
  IF r.table_oid IN ('public.time_off_request_history'::regclass, 'public.shift_swap_request_history'::regclass)
   AND NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE t.tgrelid = r.table_oid AND t.tgname = 'append_only' AND NOT t.tgisinternal
      AND pg_get_triggerdef(t.oid) LIKE 'CREATE TRIGGER append_only BEFORE DELETE OR UPDATE ON public.' || c.relname ||
      ' FOR EACH ROW EXECUTE FUNCTION %refuse_update_delete()') THEN
   RAISE EXCEPTION '%: append_only definition differs', r.table_oid;
  END IF;
 END LOOP;

 IF EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name IN ('time_off_request_history','shift_swap_request_history')
   AND column_name IN ('reason','decision_reason','branch_id','updated_at')) THEN
  RAISE EXCEPTION 'request history contains a forbidden column';
 END IF;
END
$catalog$;

-- Seed two tenants while acting as the migrator; policies still apply under FORCE RLS.
SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000001', true);
INSERT INTO tenants (id,tenant_id,name,slug) VALUES
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001','Test A','timeoff-a');
INSERT INTO branches (id,tenant_id,name) VALUES
 ('00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000001','A1'),
 ('00000000-0000-0000-0000-000000000012','00000000-0000-0000-0000-000000000001','A2');
INSERT INTO users (id,tenant_id,full_name,email) VALUES
 ('00000000-0000-0000-0000-000000000101','00000000-0000-0000-0000-000000000001','A performer','timeoff-a-performer@spa.vn'),
 ('00000000-0000-0000-0000-000000000102','00000000-0000-0000-0000-000000000001','A other branch','timeoff-a-other@spa.vn'),
 ('00000000-0000-0000-0000-000000000103','00000000-0000-0000-0000-000000000001','A unassigned','timeoff-a-unassigned@spa.vn');
INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101'),
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000012','00000000-0000-0000-0000-000000000102');
INSERT INTO shift_templates (id,tenant_id,branch_id,name) VALUES
 ('00000000-0000-0000-0000-000000000111','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','A template'),
 ('00000000-0000-0000-0000-000000000112','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000012','A other template');
SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000002', true);
INSERT INTO tenants (id,tenant_id,name,slug) VALUES
 ('00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000002','Test B','timeoff-b');
INSERT INTO branches (id,tenant_id,name) VALUES
 ('00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000002','B1');
INSERT INTO users (id,tenant_id,full_name,email) VALUES
 ('00000000-0000-0000-0000-000000000201','00000000-0000-0000-0000-000000000002','B performer','timeoff-b-performer@spa.vn');
INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES
 ('00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000201');
INSERT INTO shift_templates (id,tenant_id,branch_id,name) VALUES
 ('00000000-0000-0000-0000-000000000211','00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000021','B template');
INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,requested_by)
 VALUES ('00000000-0000-0000-0000-000000000701','00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000201','2026-11-22 01:00Z','2026-11-22 02:00Z','00000000-0000-0000-0000-000000000201');
INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id)
 VALUES ('00000000-0000-0000-0000-000000000702','00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000201','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000211');

-- The table owner is still subject to FORCE RLS, but append-only triggers must reject it too.
SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000001', true);
INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,requested_by)
 VALUES ('00000000-0000-0000-0000-000000000301','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z','00000000-0000-0000-0000-000000000101');
INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id)
 VALUES ('00000000-0000-0000-0000-000000000401','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000111');
INSERT INTO time_off_request_history (id,tenant_id,request_id,from_status,to_status,actor_user_id)
 VALUES ('00000000-0000-0000-0000-000000000501','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000301',NULL,'pending','00000000-0000-0000-0000-000000000101');
INSERT INTO shift_swap_request_history (id,tenant_id,request_id,from_status,to_status,actor_user_id)
 VALUES ('00000000-0000-0000-0000-000000000601','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000401',NULL,'pending',NULL);
DO $owner_guard$
BEGIN
 BEGIN UPDATE time_off_request_history SET to_status = 'approved';
  RAISE EXCEPTION 'expected append-only UPDATE rejection';
 EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
 BEGIN UPDATE shift_swap_request_history SET to_status = 'approved';
  RAISE EXCEPTION 'expected shift-swap append-only UPDATE rejection';
 EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
 BEGIN DELETE FROM shift_swap_request_history;
  RAISE EXCEPTION 'expected append-only DELETE rejection';
 EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
 BEGIN DELETE FROM time_off_request_history;
  RAISE EXCEPTION 'expected time-off append-only DELETE rejection';
 EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
 BEGIN TRUNCATE time_off_request_history;
  RAISE EXCEPTION 'expected append-only TRUNCATE rejection';
 EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
 BEGIN TRUNCATE shift_swap_request_history;
  RAISE EXCEPTION 'expected shift-swap append-only TRUNCATE rejection';
 EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
END
$owner_guard$;

SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000001', true);
DO $request_behavior$
BEGIN
 IF (SELECT count(*) FROM time_off_requests) <> 1 OR (SELECT count(*) FROM shift_swap_requests) <> 1 THEN
  RAISE EXCEPTION 'tenant A cannot see its own requests or sees another tenant';
 END IF;
 IF (SELECT count(*) FROM time_off_requests WHERE tenant_id = '00000000-0000-0000-0000-000000000002') <> 0 THEN
  RAISE EXCEPTION 'tenant A sees tenant B time-off request';
 END IF;
 IF (SELECT count(*) FROM shift_swap_requests WHERE tenant_id = '00000000-0000-0000-0000-000000000002') <> 0 THEN
  RAISE EXCEPTION 'tenant A sees tenant B shift-swap request';
 END IF;

 INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,reason,requested_by)
  VALUES ('00000000-0000-0000-0000-000000000302','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-24 01:00Z','2026-11-24 02:00Z',repeat('x',500),'00000000-0000-0000-0000-000000000101');
 INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by,decided_by,decided_at)
  VALUES ('00000000-0000-0000-0000-000000000303','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-25 01:00Z','2026-11-25 02:00Z','approved','00000000-0000-0000-0000-000000000101','00000000-0000-0000-0000-000000000101',clock_timestamp());
 INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id,reason)
  VALUES ('00000000-0000-0000-0000-000000000402','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000111',NULL);
 INSERT INTO time_off_request_history (id,tenant_id,request_id,from_status,to_status,actor_user_id)
  VALUES ('00000000-0000-0000-0000-000000000502','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000302',NULL,'pending','00000000-0000-0000-0000-000000000101');
 INSERT INTO shift_swap_request_history (id,tenant_id,request_id,from_status,to_status,actor_user_id)
  VALUES ('00000000-0000-0000-0000-000000000602','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000402',NULL,'pending',NULL);

 UPDATE time_off_requests SET status = 'approved', decided_by = '00000000-0000-0000-0000-000000000101',
  decided_at = clock_timestamp(), version = version + 1, updated_at = now()
  WHERE id = '00000000-0000-0000-0000-000000000302';
 UPDATE shift_swap_requests SET status = 'rejected', decided_by = '00000000-0000-0000-0000-000000000101',
  decided_at = clock_timestamp(), decision_reason = 'No coverage', version = version + 1, updated_at = now()
  WHERE id = '00000000-0000-0000-0000-000000000402';

 BEGIN
  INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000201','2026-11-22 01:00Z','2026-11-22 02:00Z','00000000-0000-0000-0000-000000000201');
  RAISE EXCEPTION 'expected tenant WITH CHECK rejection';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
 BEGIN INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000021','00000000-0000-0000-0000-000000000201','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000211');
  RAISE EXCEPTION 'expected shift-swap tenant WITH CHECK rejection';
 EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;

 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 01:00Z','00000000-0000-0000-0000-000000000101');
  RAISE EXCEPTION 'expected invalid time range'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,reason,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z',repeat('x',501),'00000000-0000-0000-0000-000000000101');
  RAISE EXCEPTION 'expected long reason rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,decision_reason,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z',repeat('x',201),'00000000-0000-0000-0000-000000000101');
  RAISE EXCEPTION 'expected long decision reason rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,version,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z',0,'00000000-0000-0000-0000-000000000101');
  RAISE EXCEPTION 'expected zero version rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z','unknown','00000000-0000-0000-0000-000000000101');
  RAISE EXCEPTION 'expected invalid status rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,decision_reason,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z','pending','bad','00000000-0000-0000-0000-000000000101');
  RAISE EXCEPTION 'expected pending decision reason rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,decision_reason,requested_by,decided_by,decided_at)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z','approved','bad','00000000-0000-0000-0000-000000000101','00000000-0000-0000-0000-000000000101',now());
  RAISE EXCEPTION 'expected approved decision reason rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z','approved','00000000-0000-0000-0000-000000000101');
  RAISE EXCEPTION 'expected missing decision pair rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by,decided_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z','approved','00000000-0000-0000-0000-000000000101','00000000-0000-0000-0000-000000000101');
  RAISE EXCEPTION 'expected incomplete decision pair rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by,decided_by,decided_at)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z','pending','00000000-0000-0000-0000-000000000101','00000000-0000-0000-0000-000000000101',now());
  RAISE EXCEPTION 'expected pending decision pair rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;

 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000201','2026-11-22 01:00Z','2026-11-22 02:00Z','00000000-0000-0000-0000-000000000101');
  RAISE EXCEPTION 'expected cross-tenant user rejection'; EXCEPTION WHEN SQLSTATE '23503' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011',gen_random_uuid(),'2026-11-22 01:00Z','2026-11-22 02:00Z','00000000-0000-0000-0000-000000000101');
  RAISE EXCEPTION 'expected missing user rejection'; EXCEPTION WHEN SQLSTATE '23503' THEN NULL; END;
 BEGIN INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,requested_by)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22 01:00Z','2026-11-22 02:00Z','00000000-0000-0000-0000-000000000201');
  RAISE EXCEPTION 'expected cross-tenant requester rejection'; EXCEPTION WHEN SQLSTATE '23503' THEN NULL; END;
 BEGIN INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000201','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000111');
  RAISE EXCEPTION 'expected swap cross-tenant user rejection'; EXCEPTION WHEN SQLSTATE '23503' THEN NULL; END;
  BEGIN INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id)
    VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000112');
   RAISE EXCEPTION 'expected other-branch target template rejection'; EXCEPTION WHEN SQLSTATE '23503' THEN NULL; END;
  BEGIN INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id,reason)
    VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000111',repeat('x',501));
   RAISE EXCEPTION 'expected long shift-swap reason rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
  BEGIN INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id,status)
    VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000111','unknown');
   RAISE EXCEPTION 'expected invalid shift-swap status rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
  BEGIN INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id,version)
    VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000111',0);
   RAISE EXCEPTION 'expected zero shift-swap version rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
  BEGIN INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id,status,decided_by)
    VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000111','pending','00000000-0000-0000-0000-000000000101');
   RAISE EXCEPTION 'expected pending shift-swap decision rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
   BEGIN INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id,status)
     VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000111','approved');
    RAISE EXCEPTION 'expected approved shift-swap decision rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
   BEGIN INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id,status,decision_reason,decided_by,decided_at)
     VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000101','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000111','rejected',repeat('x',201),'00000000-0000-0000-0000-000000000101',now());
   RAISE EXCEPTION 'expected long shift-swap decision reason rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;

 BEGIN INSERT INTO shift_swap_request_history (id,tenant_id,request_id,from_status,to_status)
   VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000702',NULL,'pending');
  RAISE EXCEPTION 'expected cross-tenant history request rejection'; EXCEPTION WHEN SQLSTATE '23503' THEN NULL; END;
  BEGIN INSERT INTO time_off_request_history (id,tenant_id,request_id,from_status,to_status)
    VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000302','bad','pending');
   RAISE EXCEPTION 'expected invalid history from_status rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;
  BEGIN INSERT INTO shift_swap_request_history (id,tenant_id,request_id,from_status,to_status)
    VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000402',NULL,'bad');
   RAISE EXCEPTION 'expected invalid history to_status rejection'; EXCEPTION WHEN SQLSTATE '23514' THEN NULL; END;

 -- C5: non-performer staff can request time off and a shift swap at the database boundary.
 INSERT INTO time_off_requests (id,tenant_id,branch_id,user_id,starts_at,ends_at,requested_by)
  VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000103','2026-11-22 01:00Z','2026-11-22 02:00Z','00000000-0000-0000-0000-000000000103');
 INSERT INTO shift_swap_requests (id,tenant_id,branch_id,user_id,source_work_date,target_work_date,target_template_id)
  VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000103','2026-11-22','2026-11-23','00000000-0000-0000-0000-000000000111');
 PERFORM set_config('app.tenant_id', '00000000-0000-0000-0000-000000000002', true);
 IF EXISTS (SELECT 1 FROM time_off_requests WHERE user_id = '00000000-0000-0000-0000-000000000103')
  OR EXISTS (SELECT 1 FROM shift_swap_requests WHERE user_id = '00000000-0000-0000-0000-000000000103') THEN
  RAISE EXCEPTION 'tenant B sees tenant A non-performer requests';
 END IF;
 PERFORM set_config('app.tenant_id', '00000000-0000-0000-0000-000000000001', true);
END
$request_behavior$;
ROLLBACK;
