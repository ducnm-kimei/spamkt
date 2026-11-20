-- S5-03b: owner-side catalog and row constraints. Runtime role probes live in migration.test.ts.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 tbl constant regclass := 'public.appointment_reminders'::regclass;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tenant uuid := gen_random_uuid(); branch uuid := gen_random_uuid(); other_branch uuid := gen_random_uuid();
 performer uuid := gen_random_uuid(); customer uuid := gen_random_uuid(); service uuid := gen_random_uuid();
 appt uuid := gen_random_uuid();
 t0 constant timestamptz := '2030-01-07 03:00+00';
 r record; got text;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
  RAISE EXCEPTION 'appointment_reminders: owner or ENABLE/FORCE RLS differs';
 END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
  polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
  INTO got FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION 'appointment_reminders: policies are %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) AS acl;
 IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN RAISE EXCEPTION 'appointment_reminders: table ACL is %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = tbl) AS acl;
 IF got IS DISTINCT FROM 'outbound_message_id:spa_app:UPDATE,reason_code:spa_app:UPDATE,sent_at:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE' THEN
  RAISE EXCEPTION 'appointment_reminders: column ACL is %', got;
 END IF;
 SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
 IF got IS DISTINCT FROM 'appointment_reminders_appointment_fk,appointment_reminders_branch_fk,appointment_reminders_dedupe_key,appointment_reminders_kind,appointment_reminders_pkey,appointment_reminders_reason_code_format,appointment_reminders_status,appointment_reminders_tenant_id_id_key' THEN
  RAISE EXCEPTION 'appointment_reminders: constraints are %', got;
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('appointment_reminders_pkey', 'PRIMARY KEY (id)'),
  ('appointment_reminders_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('appointment_reminders_dedupe_key', 'UNIQUE (tenant_id, appointment_id, kind, starts_at)'),
  ('appointment_reminders_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)'),
  ('appointment_reminders_appointment_fk', 'FOREIGN KEY (tenant_id, appointment_id, branch_id) REFERENCES appointments(tenant_id, id, branch_id)')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint WHERE conrelid = tbl AND conname = r.name;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 IF (SELECT count(*) FROM pg_index WHERE indrelid = tbl) <> 6 THEN
  RAISE EXCEPTION 'appointment_reminders: expected three lookup indexes and three key indexes';
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('appointment_reminders_status_due_idx', '(tenant_id, status, due_at)'),
  ('appointment_reminders_branch_due_idx', '(tenant_id, branch_id, due_at)'),
  ('appointment_reminders_appointment_idx', '(tenant_id, appointment_id, branch_id)')
 ) AS v(name, def) LOOP
  SELECT pg_get_indexdef(i.indexrelid) INTO got FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
   WHERE i.indrelid = tbl AND c.relname = r.name;
  IF got IS DISTINCT FROM 'CREATE INDEX ' || r.name || ' ON public.appointment_reminders USING btree ' || r.def THEN
   RAISE EXCEPTION '%: index is %', r.name, got;
  END IF;
 END LOOP;
 BEGIN
  TRUNCATE appointment_reminders;
  RAISE EXCEPTION 'expected no_truncate guard';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;

 -- Nullable columns without defaults or stored missing values read as NULL on pre-0064 rows.
 IF (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.appointments'::regclass
     AND attname IN ('performer_ack_at', 'performer_ack_by') AND NOT attisdropped
     AND NOT attnotnull AND NOT atthasdef AND NOT atthasmissing) <> 2 THEN
  RAISE EXCEPTION 'expected both acknowledgement columns to be nullable without defaults';
 END IF;

 PERFORM set_config('app.tenant_id', tenant::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (tenant,tenant,'Test','s-' || replace(tenant::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (branch,tenant,'Branch'), (other_branch,tenant,'Other branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (performer,tenant,'Staff','staff@spa.vn');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (customer,tenant,branch,'manual');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (service,tenant,'Massage',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (tenant,branch,service);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (tenant,branch,performer);
 INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (appt,tenant,customer,branch,service,performer,t0,t0 + interval '1 hour',t0 + interval '1 hour','confirmed','staff',performer);

 INSERT INTO appointment_reminders (id,tenant_id,branch_id,appointment_id,kind,starts_at,due_at)
  VALUES (gen_random_uuid(),tenant,branch,appt,'reminder_24h',t0,t0 - interval '24 hours');
 IF NOT EXISTS (SELECT 1 FROM appointment_reminders WHERE appointment_id = appt
  AND status = 'queued' AND reason_code IS NULL AND created_at = now() AND updated_at = now()) THEN
  RAISE EXCEPTION 'appointment_reminders: defaults differ';
 END IF;
 INSERT INTO appointment_reminders (id,tenant_id,branch_id,appointment_id,kind,starts_at,due_at,status,reason_code)
  VALUES (gen_random_uuid(),tenant,branch,appt,'reminder_24h',t0 + interval '1 day',t0,'skipped','skipped_quiet_hours'),
   (gen_random_uuid(),tenant,branch,appt,'reminder_2h',t0,t0 - interval '2 hours','queued',NULL);

 FOR r IN SELECT * FROM (VALUES
  (branch, 'reminder_24h', t0, 'queued', NULL, '23505', 'appointment_reminders_dedupe_key'),
  (branch, 'unknown', t0, 'queued', NULL, '23514', 'appointment_reminders_kind'),
  (branch, 'reminder_24h', t0 + interval '1 hour', 'unknown', NULL, '23514', 'appointment_reminders_status'),
  (branch, 'reminder_24h', t0 + interval '1 hour', 'skipped', 'Bad-Code', '23514', 'appointment_reminders_reason_code_format'),
  (branch, 'reminder_24h', t0 + interval '1 hour', 'skipped', '', '23514', 'appointment_reminders_reason_code_format'),
  (branch, 'reminder_24h', t0 + interval '1 hour', 'skipped', repeat('a', 41), '23514', 'appointment_reminders_reason_code_format'),
  (other_branch, 'reminder_24h', t0 + interval '1 hour', 'queued', NULL, '23503', 'appointment_reminders_appointment_fk')
 ) AS v(branch_id, kind, starts_at, status, reason_code, code, constraint_name) LOOP
  BEGIN
   INSERT INTO appointment_reminders (id,tenant_id,branch_id,appointment_id,kind,starts_at,due_at,status,reason_code)
    VALUES (gen_random_uuid(),tenant,r.branch_id,appt,r.kind,r.starts_at,r.starts_at - interval '24 hours',r.status,r.reason_code);
   RAISE EXCEPTION 'expected %: %', r.code, r.constraint_name;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> r.code OR got IS DISTINCT FROM r.constraint_name THEN
    RAISE EXCEPTION 'expected % (%), got % (%): %', r.code, r.constraint_name, SQLSTATE, got, SQLERRM;
   END IF;
  END;
 END LOOP;
END
$suite$;
ROLLBACK;
