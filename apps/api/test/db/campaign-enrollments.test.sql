-- S7-03a / S7-03b / S31-06, migrations 0075 / 0076 / 0137: enrollment catalog, source pairing and
-- isolation.
-- Run as spa_migrator and always roll back. FORCE RLS applies to the owner; runtime-role
-- access is checked through effective table/column privileges, without granting role membership.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 tbl constant regclass := 'public.campaign_enrollments'::regclass;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 account_a uuid := gen_random_uuid(); account_b uuid := gen_random_uuid();
 campaign_a uuid := gen_random_uuid(); campaign_b uuid := gen_random_uuid(); campaign_a2 uuid := gen_random_uuid();
 cust uuid := gen_random_uuid(); cust2 uuid := gen_random_uuid(); cust_b uuid := gen_random_uuid();
 cust3 uuid := gen_random_uuid(); cust4 uuid := gen_random_uuid();
 svc_a uuid := gen_random_uuid(); svc_b uuid := gen_random_uuid();
 appt_a uuid := gen_random_uuid(); appt_b uuid := gen_random_uuid();
 enrollment uuid := gen_random_uuid(); enrollment_b uuid := gen_random_uuid();
 t0 constant timestamptz := '2030-01-07 03:00+00';
 package_key constant text := 'package:0190a000-0000-7000-8000-000000000001';
 base jsonb; patch jsonb; r record; got text; actor text; priv text; reason text;
 n integer; birthday_year integer := 2040;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Exact owner, RLS and policy; neither PUBLIC nor an excluded role may gain access.
 IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
  RAISE EXCEPTION 'campaign_enrollments: owner or ENABLE/FORCE RLS differs';
 END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
  polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
  INTO got FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION 'campaign_enrollments: policies are %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) AS acl;
 IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN
  RAISE EXCEPTION 'campaign_enrollments: table ACL is %', got;
 END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = tbl) AS acl;
 IF got IS DISTINCT FROM 'current_step:spa_app:UPDATE,ended_at:spa_app:UPDATE,status:spa_app:UPDATE,stop_reason:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE' THEN
  RAISE EXCEPTION 'campaign_enrollments: column ACL is %', got;
 END IF;
 FOREACH actor IN ARRAY ARRAY['spa_platform', 'spa_gateway', 'spa_relay'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
   IF has_table_privilege(actor, tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
    AND has_any_column_privilege(actor, tbl, priv)) THEN
    RAISE EXCEPTION 'campaign_enrollments: % has %', actor, priv;
   END IF;
  END LOOP;
 END LOOP;
 FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
  IF NOT has_table_privilege('spa_app', tbl, priv) THEN
   RAISE EXCEPTION 'campaign_enrollments: spa_app lacks %', priv;
  END IF;
 END LOOP;
 FOREACH priv IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
  IF has_table_privilege('spa_app', tbl, priv) THEN
   RAISE EXCEPTION 'campaign_enrollments: spa_app has table-level %', priv;
  END IF;
 END LOOP;
 FOR r IN SELECT attname FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped LOOP
  IF has_column_privilege('spa_app', tbl, r.attname, 'UPDATE') IS DISTINCT FROM
   (r.attname = ANY(ARRAY['status', 'stop_reason', 'current_step', 'ended_at', 'version', 'updated_at'])) THEN
   RAISE EXCEPTION 'campaign_enrollments: spa_app UPDATE privilege differs for %', r.attname;
  END IF;
 END LOOP;

 -- Schema types/nullability are part of the contract, including the smallint step counter.
 IF (SELECT count(*) FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped) <> 15 THEN
  RAISE EXCEPTION 'campaign_enrollments: expected 15 columns';
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('id', 'uuid', true), ('tenant_id', 'uuid', true), ('campaign_id', 'uuid', true), ('customer_id', 'uuid', true),
  ('source_key', 'text', true), ('trigger_type', 'text', true), ('appointment_id', 'uuid', false),
  ('anchor_at', 'timestamp with time zone', true), ('status', 'text', true), ('stop_reason', 'text', false),
  ('current_step', 'smallint', true), ('ended_at', 'timestamp with time zone', false), ('version', 'integer', true),
  ('created_at', 'timestamp with time zone', true), ('updated_at', 'timestamp with time zone', true)
 ) AS v(col, typ, required) LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = tbl AND attname = r.col
   AND atttypid = r.typ::regtype AND attnotnull = r.required AND NOT attisdropped) THEN
   RAISE EXCEPTION 'campaign_enrollments: type/nullability differs for %', r.col;
  END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('campaign_enrollments_pkey', 'PRIMARY KEY (id)'),
  ('campaign_enrollments_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('campaign_enrollments_tenant_id_id_campaign_id_key', 'UNIQUE (tenant_id, id, campaign_id)')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint WHERE conrelid = tbl AND conname = r.name;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 -- A named UNIQUE constraint or unique index provides the same source identity guarantee.
 SELECT pg_get_indexdef(i.indexrelid) INTO got FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
  WHERE i.indrelid = tbl AND c.relname = 'campaign_enrollments_source_key' AND i.indisunique AND i.indisvalid;
 IF got IS DISTINCT FROM 'CREATE UNIQUE INDEX campaign_enrollments_source_key ON public.campaign_enrollments USING btree (tenant_id, campaign_id, source_key, customer_id)' THEN
  RAISE EXCEPTION 'campaign_enrollments_source_key: definition is %', got;
 END IF;
 -- The composite FKs must be validated and immediate, and must never cascade tenant data away.
 FOR r IN SELECT * FROM (VALUES
  ('campaign_enrollments_campaign_fk', 'FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaigns(tenant_id, id)'),
  ('campaign_enrollments_customer_fk', 'FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id)'),
  ('campaign_enrollments_appointment_fk', 'FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint WHERE conrelid = tbl AND conname = r.name
   AND contype = 'f' AND convalidated AND NOT condeferrable AND confdeltype IN ('a', 'r') AND confupdtype = 'a';
  IF got IS NULL OR got NOT IN (r.def, r.def || ' ON DELETE RESTRICT') THEN
   RAISE EXCEPTION '%: definition is %', r.name, got;
  END IF;
 END LOOP;
 IF (SELECT count(*) FROM pg_index WHERE indrelid = tbl) <> 8 THEN
  RAISE EXCEPTION 'campaign_enrollments: expected four key indexes and four lookup indexes';
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('campaign/status/step', 'CREATE INDEX % ON public.campaign_enrollments USING btree (tenant_id, campaign_id, status, current_step)'),
  ('active customer', 'CREATE INDEX % ON public.campaign_enrollments USING btree (tenant_id, customer_id) WHERE (status = ''active''::text)'),
  ('appointment', 'CREATE INDEX % ON public.campaign_enrollments USING btree (tenant_id, appointment_id) WHERE (appointment_id IS NOT NULL)'),
  ('campaign/created', 'CREATE INDEX % ON public.campaign_enrollments USING btree (tenant_id, campaign_id, created_at)')
 ) AS v(label, def) LOOP
  IF (SELECT count(*) FROM pg_index WHERE indrelid = tbl AND pg_get_indexdef(indexrelid) LIKE r.def) <> 1 THEN
   RAISE EXCEPTION 'campaign_enrollments: missing or duplicate % index', r.label;
  END IF;
 END LOOP;
 SELECT string_agg(t.tgname || ':' || p.proname || '():' || p.prosecdef::text || ':' ||
  array_to_string(p.proconfig, ',') || ':' || pg_get_userbyid(p.proowner), ';' ORDER BY t.tgname)
  INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE t.tgrelid = tbl AND NOT t.tgisinternal AND t.tgenabled = 'O';
 IF got IS DISTINCT FROM 'no_truncate:refuse_truncate():false:search_path=pg_catalog:spa_migrator' THEN
  RAISE EXCEPTION 'campaign_enrollments: triggers are %', got;
 END IF;
 BEGIN
  TRUNCATE campaign_enrollments, campaign_recipients;
  RAISE EXCEPTION 'expected no_truncate guard on campaign_enrollments';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;

 -- No context on this fresh psql connection must fail before FK evaluation.
 BEGIN
  INSERT INTO campaign_enrollments (id,tenant_id,campaign_id,customer_id,source_key,trigger_type,anchor_at)
   VALUES (gen_random_uuid(),a,campaign_a,cust,'customer','new_customer',t0);
  RAISE EXCEPTION 'expected missing tenant context to fail closed';
 EXCEPTION WHEN undefined_object THEN
  IF SQLERRM NOT LIKE '%app.tenant_id%' THEN RAISE; END IF;
 END;

 -- Tenant B first, then A. Use the established staff-appointment fixture including both
 -- branch_services and branch_performers, so appointment FK probes have real parent rows.
 FOR r IN SELECT * FROM (VALUES
  (b,bb,ub,account_b,campaign_b,cust_b,svc_b,appt_b),
  (a,ba,ua,account_a,campaign_a,cust,svc_a,appt_a)
 ) AS v(tenant, branch, staff, account, campaign, customer, service, appointment) LOOP
  PERFORM set_config('app.tenant_id', r.tenant::text, true);
  INSERT INTO tenants (id,tenant_id,name,slug)
   VALUES (r.tenant,r.tenant,'Test','s-' || replace(r.tenant::text,'-',''));
  INSERT INTO branches (id,tenant_id,name) VALUES (r.branch,r.tenant,'Branch');
  INSERT INTO users (id,tenant_id,full_name,email) VALUES (r.staff,r.tenant,'Staff','staff@spa.vn');
  INSERT INTO customers (id,tenant_id,source) VALUES (r.customer,r.tenant,'manual');
  INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (r.service,r.tenant,'Massage',60);
  INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (r.tenant,r.branch,r.service);
  INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (r.tenant,r.branch,r.staff);
  INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
   VALUES (r.appointment,r.tenant,r.customer,r.branch,r.service,r.staff,t0,t0 + interval '1 hour',
    t0 + interval '1 hour','pending','staff',r.staff);
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (r.account,r.tenant,r.branch,'zalo_personal');
  INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,kind,trigger,steps,created_by)
   VALUES (r.campaign,r.tenant,r.branch,r.account,'Continuous','event','{"type":"new_customer"}',
    '[{"delayDays":0,"template":"x"}]',r.staff);
  IF r.tenant = b THEN
   INSERT INTO campaign_enrollments (id,tenant_id,campaign_id,customer_id,source_key,trigger_type,anchor_at)
    VALUES (enrollment_b,b,campaign_b,cust_b,'customer','new_customer',t0);
   IF NOT EXISTS (SELECT 1 FROM campaign_enrollments WHERE id = enrollment_b) THEN
    RAISE EXCEPTION 'campaign_enrollments: tenant B fixture not visible to B';
   END IF;
  END IF;
 END LOOP;
 INSERT INTO customers (id,tenant_id,source)
  VALUES (cust2,a,'manual'),(cust3,a,'manual'),(cust4,a,'manual');
 INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,kind,trigger,steps,created_by)
  VALUES (campaign_a2,a,ba,account_a,'Second campaign','event','{"type":"birthday"}',
   '[{"delayDays":0,"template":"x"}]',ua);
 INSERT INTO campaign_enrollments (id,tenant_id,campaign_id,customer_id,source_key,trigger_type,anchor_at)
  VALUES (enrollment,a,campaign_a,cust,'customer','new_customer',t0);
 IF NOT EXISTS (SELECT 1 FROM campaign_enrollments WHERE id = enrollment AND tenant_id = a
  AND campaign_id = campaign_a AND customer_id = cust AND anchor_at = t0 AND appointment_id IS NULL
  AND status = 'active' AND stop_reason IS NULL AND current_step = 1 AND ended_at IS NULL
  AND version = 1 AND created_at = now() AND updated_at = now()) THEN
  RAISE EXCEPTION 'campaign_enrollments: own-tenant insert or defaults differ';
 END IF;
 -- This source is never stored by the valid cases, avoiding unique conflicts masking FK failures.
 base := jsonb_build_object('tenant_id', a, 'campaign_id', campaign_a, 'customer_id', cust,
  'source_key', 'birthday:2999', 'trigger_type', 'birthday', 'anchor_at', t0, 'status', 'active',
  'current_step', 1, 'version', 1, 'created_at', now(), 'updated_at', now());

 -- S7-03b / decision 50: both directions of the source/trigger equivalence are mandatory.
 FOR patch IN SELECT * FROM (VALUES
  ('{"source_key":"customer","trigger_type":"birthday"}'::jsonb),
  ('{"source_key":"birthday:2999","trigger_type":"new_customer"}')
 ) AS v(p) LOOP
  BEGIN
   INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
    base || patch || jsonb_build_object('id', gen_random_uuid(), 'customer_id', cust2));
   RAISE EXCEPTION 'expected campaign_enrollments_source_trigger check_violation: %', patch;
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got IS DISTINCT FROM 'campaign_enrollments_source_trigger' THEN
    RAISE EXCEPTION 'source/trigger mismatch failed on %, expected campaign_enrollments_source_trigger', got;
   END IF;
  END;
 END LOOP;

 -- S31-06 / migration 0137: a package reminder row, one per package and mark, and its rejects.
 FOR patch IN SELECT * FROM (VALUES
  (jsonb_build_object('source_key', package_key || ':7')),
  (jsonb_build_object('source_key', package_key || ':1', 'status', 'stopped', 'stop_reason', 'package_changed', 'ended_at', t0))
 ) AS v(p) LOOP
  INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
   base || jsonb_build_object('id', gen_random_uuid(), 'trigger_type', 'package_expiring') || patch);
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('package:not-a-uuid:7', 'package_expiring', 'campaign_enrollments_source'),
  (package_key || ':2', 'package_expiring', 'campaign_enrollments_source'),
  (package_key || ':7', 'new_customer', 'campaign_enrollments_source_trigger'),
  ('customer', 'package_expiring', 'campaign_enrollments_source_trigger')
 ) AS v(key, trigger_type, cname) LOOP
  BEGIN
   INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
    base || jsonb_build_object('id', gen_random_uuid(), 'customer_id', cust2,
     'source_key', r.key, 'trigger_type', r.trigger_type));
   RAISE EXCEPTION 'expected check_violation %: % %', r.cname, r.key, r.trigger_type;
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got IS DISTINCT FROM r.cname THEN RAISE EXCEPTION 'expected %, got %', r.cname, got; END IF;
  END;
 END LOOP;

 -- RLS hides both SELECT and UPDATE targets and rejects INSERT of another tenant's row.
 IF EXISTS (SELECT 1 FROM campaign_enrollments WHERE id = enrollment_b OR tenant_id = b) THEN
  RAISE EXCEPTION 'campaign_enrollments: tenant B rows visible to A';
 END IF;
 UPDATE campaign_enrollments SET version = version + 1 WHERE id = enrollment_b;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 0 THEN RAISE EXCEPTION 'campaign_enrollments: A updated a B row'; END IF;
 BEGIN
  INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
   base || jsonb_build_object('id', gen_random_uuid(), 'tenant_id', b, 'campaign_id', campaign_b, 'customer_id', cust_b));
  RAISE EXCEPTION 'expected WITH CHECK to reject tenant B insert from A';
 EXCEPTION WHEN insufficient_privilege THEN
  IF SQLERRM NOT LIKE '%row-level security%' THEN RAISE; END IF;
 END;
 PERFORM set_config('app.tenant_id', b::text, true);
 IF EXISTS (SELECT 1 FROM campaign_enrollments WHERE id = enrollment) OR
  NOT EXISTS (SELECT 1 FROM campaign_enrollments WHERE id = enrollment_b AND version = 1) THEN
  RAISE EXCEPTION 'campaign_enrollments: B isolation or untouched version differs';
 END IF;
 PERFORM set_config('app.tenant_id', '', true);
 BEGIN
  PERFORM count(*) FROM campaign_enrollments;
  RAISE EXCEPTION 'expected empty tenant context SELECT to fail closed on a populated table';
 EXCEPTION WHEN invalid_text_representation THEN NULL; END;
 BEGIN
  INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
   base || jsonb_build_object('id', gen_random_uuid()));
  RAISE EXCEPTION 'expected empty tenant context INSERT to fail closed';
 EXCEPTION WHEN invalid_text_representation THEN NULL; END;
 PERFORM set_config('app.tenant_id', a::text, true);

 -- Source uniqueness includes the year, customer and campaign, never the trigger or status.
 FOR patch IN SELECT * FROM (VALUES
  ('{"source_key":"birthday:2030"}'::jsonb), ('{"source_key":"birthday:2031"}'),
  (jsonb_build_object('source_key', 'birthday:2030', 'customer_id', cust2)),
  (jsonb_build_object('source_key', 'customer', 'campaign_id', campaign_a2, 'trigger_type', 'new_customer')),
  (jsonb_build_object('source_key', 'customer', 'customer_id', cust2, 'trigger_type', 'appointment_completed', 'appointment_id', appt_a)),
  (jsonb_build_object('source_key', 'customer', 'customer_id', cust3, 'trigger_type', 'segment_entry', 'current_step', 5)),
  (jsonb_build_object('source_key', 'customer', 'customer_id', cust4, 'trigger_type', 'reactivation')),
  (jsonb_build_object('source_key', 'birthday:2034', 'status', 'completed', 'ended_at', t0)),
  (jsonb_build_object('source_key', 'birthday:2035', 'status', 'excluded', 'stop_reason', 'baseline', 'ended_at', t0))
 ) AS v(p) LOOP
  INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
   base || patch || jsonb_build_object('id', gen_random_uuid()));
 END LOOP;
 FOREACH reason IN ARRAY ARRAY['opted_out', 'replied', 'booked', 'left_segment', 'merged',
  'appointment_reverted', 'rebooked', 'campaign_ended', 'campaign_cancelled', 'steps_changed'] LOOP
  INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
   base || jsonb_build_object('id', gen_random_uuid(), 'source_key', 'birthday:' || birthday_year,
    'status', 'stopped', 'stop_reason', reason, 'ended_at', t0));
  birthday_year := birthday_year + 1;
 END LOOP;
 FOR patch IN SELECT * FROM (VALUES
  ('{"source_key":"customer","trigger_type":"reactivation"}'::jsonb),
  (jsonb_build_object('source_key', 'birthday:2030', 'status', 'completed', 'ended_at', t0))
 ) AS v(p) LOOP
  BEGIN
   INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
    base || patch || jsonb_build_object('id', gen_random_uuid()));
   RAISE EXCEPTION 'expected duplicate enrollment source to fail';
  EXCEPTION WHEN unique_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got IS DISTINCT FROM 'campaign_enrollments_source_key' THEN RAISE EXCEPTION 'duplicate source failed on %', got; END IF;
  END;
 END LOOP;

 -- Real, existing parents from B must fail each tenant-composite FK, as must unknown ids.
 FOR r IN SELECT * FROM (VALUES
  (jsonb_build_object('campaign_id', campaign_b), 'campaign_enrollments_campaign_fk'),
  (jsonb_build_object('campaign_id', gen_random_uuid()), 'campaign_enrollments_campaign_fk'),
  (jsonb_build_object('customer_id', cust_b), 'campaign_enrollments_customer_fk'),
  (jsonb_build_object('customer_id', gen_random_uuid()), 'campaign_enrollments_customer_fk'),
  (jsonb_build_object('campaign_id', campaign_a2, 'customer_id', cust2, 'source_key', 'customer', 'trigger_type', 'appointment_completed', 'appointment_id', appt_b), 'campaign_enrollments_appointment_fk'),
  (jsonb_build_object('campaign_id', campaign_a2, 'customer_id', cust2, 'source_key', 'customer', 'trigger_type', 'appointment_completed', 'appointment_id', gen_random_uuid()), 'campaign_enrollments_appointment_fk')
 ) AS v(p, cname) LOOP
  BEGIN
   INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
    base || r.p || jsonb_build_object('id', gen_random_uuid()));
   RAISE EXCEPTION 'expected foreign_key_violation: %', r.cname;
  EXCEPTION WHEN foreign_key_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got IS DISTINCT FROM r.cname THEN RAISE EXCEPTION 'expected %, got %', r.cname, got; END IF;
  END;
 END LOOP;

 FOR r IN SELECT * FROM (VALUES
  ('empty source', '{"source_key":""}'::jsonb), ('unknown source', '{"source_key":"other"}'),
  ('source prefix', '{"source_key":"xcustomer"}'), ('source suffix', '{"source_key":"customer:2030"}'),
  ('birthday short year', '{"source_key":"birthday:203"}'), ('birthday long year', '{"source_key":"birthday:20300"}'),
  ('birthday non-digits', '{"source_key":"birthday:abcd"}'),
  ('unknown trigger', '{"source_key":"customer","trigger_type":"bogus"}'), ('unknown status', '{"status":"bogus"}'),
  ('step zero', '{"current_step":0}'), ('step six', '{"current_step":6}'),
  ('version zero', '{"version":0}'), ('version negative', '{"version":-1}'),
  ('appointment trigger without appointment', '{"source_key":"customer","trigger_type":"appointment_completed"}'),
  ('birthday with appointment', jsonb_build_object('appointment_id', appt_a)),
  ('new_customer with appointment', jsonb_build_object('source_key', 'customer', 'trigger_type', 'new_customer', 'appointment_id', appt_a)),
  ('segment_entry with appointment', jsonb_build_object('source_key', 'customer', 'trigger_type', 'segment_entry', 'appointment_id', appt_a)),
  ('reactivation with appointment', jsonb_build_object('source_key', 'customer', 'trigger_type', 'reactivation', 'appointment_id', appt_a)),
  ('active with end', jsonb_build_object('ended_at', t0)),
  ('active with reason', '{"stop_reason":"opted_out"}'),
  ('completed without end', '{"status":"completed"}'),
  ('completed with reason', jsonb_build_object('status', 'completed', 'stop_reason', 'replied', 'ended_at', t0)),
  ('stopped without reason', jsonb_build_object('status', 'stopped', 'ended_at', t0)),
  ('stopped baseline forbidden', jsonb_build_object('status', 'stopped', 'stop_reason', 'baseline', 'ended_at', t0)),
  ('stopped unknown reason', jsonb_build_object('status', 'stopped', 'stop_reason', 'bogus', 'ended_at', t0)),
  ('stopped without end', '{"status":"stopped","stop_reason":"booked"}'),
  ('excluded without reason', jsonb_build_object('status', 'excluded', 'ended_at', t0)),
  ('excluded non-baseline reason', jsonb_build_object('status', 'excluded', 'stop_reason', 'opted_out', 'ended_at', t0)),
  ('excluded without end', '{"status":"excluded","stop_reason":"baseline"}')
 ) AS v(label, p) LOOP
  BEGIN
   INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
    base || r.p || jsonb_build_object('id', gen_random_uuid()));
   RAISE EXCEPTION 'expected check_violation: %', r.label;
  EXCEPTION WHEN check_violation THEN NULL; END;
 END LOOP;
 FOREACH priv IN ARRAY ARRAY['id', 'campaign_id', 'customer_id', 'source_key', 'trigger_type', 'anchor_at',
  'status', 'current_step', 'version', 'created_at', 'updated_at'] LOOP
  BEGIN
   INSERT INTO campaign_enrollments SELECT * FROM jsonb_populate_record(NULL::campaign_enrollments,
    base || jsonb_build_object('id', gen_random_uuid()) || jsonb_build_object(priv, NULL));
   RAISE EXCEPTION 'expected not_null_violation: %', priv;
  EXCEPTION WHEN not_null_violation THEN
   GET STACKED DIAGNOSTICS got = COLUMN_NAME;
   IF got IS DISTINCT FROM priv THEN RAISE EXCEPTION 'expected NULL %, got %', priv, got; END IF;
  END;
 END LOOP;

 -- Mutable state, not append-only: the six spa_app-writable columns all support real updates.
 UPDATE campaign_enrollments SET current_step = 5, version = version + 1, updated_at = t0
  WHERE id = enrollment AND version = 1;
 IF NOT EXISTS (SELECT 1 FROM campaign_enrollments WHERE id = enrollment AND current_step = 5
  AND version = 2 AND updated_at = t0 AND status = 'active' AND ended_at IS NULL) THEN
  RAISE EXCEPTION 'campaign_enrollments: step/version/time did not update';
 END IF;
 UPDATE campaign_enrollments SET status = 'stopped', stop_reason = 'replied', ended_at = t0,
  version = version + 1, updated_at = t0 + interval '1 second' WHERE id = enrollment AND version = 2;
 IF NOT EXISTS (SELECT 1 FROM campaign_enrollments WHERE id = enrollment AND status = 'stopped'
  AND stop_reason = 'replied' AND ended_at = t0 AND version = 3 AND updated_at = t0 + interval '1 second') THEN
  RAISE EXCEPTION 'campaign_enrollments: stop/reason/end did not update';
 END IF;
 -- A stale version must affect no row; the DB does not perform an implicit version bump.
 UPDATE campaign_enrollments SET current_step = 1 WHERE id = enrollment AND version = 2;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 0 THEN RAISE EXCEPTION 'campaign_enrollments: stale version changed state'; END IF;
END
$suite$;
ROLLBACK;
