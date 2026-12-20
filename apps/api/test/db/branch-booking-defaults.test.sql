-- S16-02a / S16-04a / S27-03, migrations 0088 / 0089 / 0120: services.sample_key and branch_booking_defaults_apply,
-- the provision_tenant call site, and the frame the function writes (B2-B4 with C1/C2, plus the
-- default warehouse `Kho chính` of S27-03) under the caller's RLS; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 a1 uuid := gen_random_uuid(); a2 uuid := gen_random_uuid(); a3 uuid := gen_random_uuid();
 a4 uuid := gen_random_uuid(); a5 uuid := gen_random_uuid(); a6 uuid := gen_random_uuid();
 r record; w0 record; w1 record; got text; n int; fp text; fp2 text; src text; fsrc text; wins text; cname text;
 w5 uuid := gen_random_uuid(); w6 uuid := gen_random_uuid();
 fn constant regprocedure := 'public.branch_booking_defaults_apply(uuid, boolean)'::regprocedure;
 snap constant text := $q$SELECT md5(concat_ws('|',
  (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.branch_id) FROM branch_booking_settings x),
  (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.branch_id, x.weekday) FROM branch_opening_hours x),
  (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.id) FROM resources x),
  (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.id) FROM services x),
   (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.branch_id, x.service_id) FROM branch_services x),
   (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.id) FROM shift_templates x),
   (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.id) FROM shift_template_segments x),
   (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.id) FROM staff_weekly_schedules x),
   (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.id) FROM warehouses x)))$q$;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- ===== Catalog: the function.
 SELECT count(*) INTO n FROM pg_proc WHERE proname = 'branch_booking_defaults_apply'
  AND pronamespace = 'public'::regnamespace;
 IF n <> 1 THEN RAISE EXCEPTION 'branch_booking_defaults_apply: % overloads', n; END IF;
 SELECT count(*) INTO n FROM pg_proc WHERE oid = fn AND NOT prosecdef
  AND pg_get_userbyid(proowner) = 'spa_migrator' AND prorettype = 'void'::regtype
  AND proconfig = ARRAY['search_path=pg_catalog, pg_temp'] AND proacl IS NOT NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'branch_booking_defaults_apply: security, owner, config or ACL differs'; END IF;
 SELECT string_agg(CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',')
  INTO got FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = fn AND x.grantee <> p.proowner;
 IF got IS DISTINCT FROM 'spa_app:EXECUTE' THEN RAISE EXCEPTION 'function ACL is %', got; END IF;
 IF NOT has_function_privilege('spa_app', fn, 'EXECUTE') THEN RAISE EXCEPTION 'spa_app lacks EXECUTE'; END IF;
 FOR r IN SELECT unnest(ARRAY['spa_platform', 'spa_relay', 'spa_gateway']) AS role LOOP
  IF has_function_privilege(r.role, fn, 'EXECUTE') THEN RAISE EXCEPTION '% has EXECUTE', r.role; END IF;
 END LOOP;

 -- ===== S27-03 (0120): the last step of the body inserts one default warehouse, nothing else on warehouses.
 SELECT prosrc INTO fsrc FROM pg_proc WHERE oid = fn;
 IF fsrc ~* 'update\s+(public\.)?warehouses' OR fsrc ~* 'delete\s+from\s+(public\.)?warehouses'
  OR fsrc ~* 'on\s+conflict' THEN
  RAISE EXCEPTION 'the function must only insert into warehouses (no update, delete or conflict clause)';
 END IF;
 wins := substring(fsrc from 'INSERT INTO public\.warehouses[^;]*');
 IF wins IS NULL OR wins NOT LIKE '%''Kho chính''%' OR wins NOT LIKE '%true, ''active''%' OR wins ~* 'null' THEN
  RAISE EXCEPTION 'default warehouse insert differs: %', wins;
 END IF;

 -- ===== Catalog: services.sample_key.
 SELECT format_type(atttypid, atttypmod) || ':' || attnotnull::text INTO got FROM pg_attribute
  WHERE attrelid = 'public.services'::regclass AND attname = 'sample_key' AND NOT attisdropped;
 IF got IS DISTINCT FROM 'text:false' THEN RAISE EXCEPTION 'sample_key column is %', got; END IF;
 IF has_column_privilege('spa_app', 'public.services', 'sample_key', 'UPDATE') THEN
  RAISE EXCEPTION 'spa_app may UPDATE sample_key';
 END IF;
 IF NOT has_column_privilege('spa_app', 'public.services', 'sample_key', 'INSERT') THEN
  RAISE EXCEPTION 'spa_app may not INSERT sample_key';
 END IF;
 SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
  WHERE conname = 'services_sample_key_format' AND conrelid = 'public.services'::regclass;
 IF got IS DISTINCT FROM 'CHECK ((sample_key ~ ''^[a-z][a-z0-9_]{0,39}$''::text))' THEN
  RAISE EXCEPTION 'services_sample_key_format is %', got;
 END IF;
 got := pg_get_indexdef('public.services_sample_key'::regclass);
 IF got NOT LIKE 'CREATE UNIQUE INDEX %' OR got NOT LIKE '%USING btree (tenant_id, sample_key) WHERE (sample_key IS NOT NULL)'
 THEN RAISE EXCEPTION 'services_sample_key differs: %', got; END IF;

 -- ===== provision_tenant gives the first branch the frame, after the branch and before the audit.
 SELECT prosrc INTO src FROM pg_proc WHERE oid = 'public.provision_tenant'::regproc;
 IF position('INSERT INTO public.branches' IN src) = 0
  OR position('branch_booking_defaults_apply(p_branch_id, true)' IN src) = 0
  OR position('platform_record_tenant_audit(' IN src) = 0
  OR position('INSERT INTO public.branches' IN src) > position('branch_booking_defaults_apply(p_branch_id, true)' IN src)
  OR position('branch_booking_defaults_apply(p_branch_id, true)' IN src) > position('platform_record_tenant_audit(' IN src)
 THEN RAISE EXCEPTION 'provision_tenant does not apply the frame between the branch and the audit'; END IF;
 -- S16-11b: the frame copy is audited right after it, before platform.tenant.created.
 IF position('''platform.tenant.booking_defaults_applied''' IN src) = 0
  OR position('''platform.tenant.created''' IN src) = 0
  OR position('branch_booking_defaults_apply(p_branch_id, true)' IN src) > position('''platform.tenant.booking_defaults_applied''' IN src)
  OR position('''platform.tenant.booking_defaults_applied''' IN src) > position('''platform.tenant.created''' IN src)
 THEN RAISE EXCEPTION 'provision_tenant does not audit the frame between the copy and platform.tenant.created'; END IF;

 -- ===== Data. Tenant A with active branches A1, A2, A3 and an archived A4; no service yet.
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (a1,a,'Branch 1'), (a2,a,'Branch 2'), (a3,a,'Branch 3');
 INSERT INTO branches (id,tenant_id,name,status,archived_at) VALUES (a4,a,'Branch 4','archived',now());

 -- A1 with sample services: B2 settings, hours, beds; B3 services offered by A1; nothing published.
 PERFORM public.branch_booking_defaults_apply(a1, true);
 SELECT count(*) INTO n FROM branch_booking_settings WHERE branch_id = a1 AND min_lead_minutes = 60
  AND max_advance_days = 30 AND slot_step_minutes = 30 AND NOT use_shifts AND NOT auto_approve AND version = 1;
 IF n <> 1 THEN RAISE EXCEPTION 'A1 settings differ'; END IF;
 SELECT string_agg(weekday || '@' || opens_at || '-' || closes_at, ',' ORDER BY weekday) INTO got
  FROM branch_opening_hours WHERE branch_id = a1;
 IF got IS DISTINCT FROM '1@08:00:00-20:00:00,2@08:00:00-20:00:00,3@08:00:00-20:00:00,4@08:00:00-20:00:00,5@08:00:00-20:00:00,6@08:00:00-20:00:00,7@08:00:00-20:00:00'
 THEN RAISE EXCEPTION 'A1 opening hours are %', got; END IF;
 SELECT string_agg(concat_ws(':', name, kind, capacity, status, substring(id::text, 15, 1)), ',' ORDER BY name)
  INTO got FROM resources WHERE branch_id = a1;
 IF got IS DISTINCT FROM 'Giường 1:bed:1:active:7,Giường 2:bed:1:active:7' THEN RAISE EXCEPTION 'A1 beds are %', got; END IF;
 SELECT string_agg(concat_ws(':', sample_key, name, category, description, duration_minutes, cleanup_minutes,
   coalesce(price_vnd::text, 'null'), requires_doctor::text, resource_kind, sort_order, status, substring(id::text, 15, 1)),
   ',' ORDER BY sample_key) INTO got FROM services;
 IF got IS DISTINCT FROM 'facial_basic:Mẫu - Chăm sóc da cơ bản:Mẫu:Dịch vụ mẫu: sửa hoặc lưu trữ khi không dùng.:60:0:null:false:bed:1:active:7,'
  || 'head_spa:Mẫu - Gội đầu dưỡng sinh:Mẫu:Dịch vụ mẫu: sửa hoặc lưu trữ khi không dùng.:45:0:null:false:bed:2:active:7'
 THEN RAISE EXCEPTION 'sample services are %', got; END IF;
 SELECT string_agg(concat_ws(':', s.sample_key, bs.enabled::text, coalesce(bs.duration_minutes::text, 'null'),
   coalesce(bs.cleanup_minutes::text, 'null')), ',' ORDER BY s.sample_key) INTO got
  FROM branch_services bs JOIN services s ON s.id = bs.service_id WHERE bs.branch_id = a1;
 IF got IS DISTINCT FROM 'facial_basic:true:null:null,head_spa:true:null:null' THEN
  RAISE EXCEPTION 'A1 branch services are %', got;
 END IF;
 SELECT count(*) INTO n FROM portal_services;
 IF n <> 0 THEN RAISE EXCEPTION '% portal_services rows', n; END IF;
 -- S27-03: exactly one default warehouse for A1, UUID v7, active, version 1, never spa-wide.
 SELECT count(*) INTO n FROM warehouses;
 IF n <> 1 THEN RAISE EXCEPTION '% warehouses after A1', n; END IF;
 SELECT count(*) INTO n FROM warehouses WHERE branch_id = a1 AND tenant_id = a AND name = 'Kho chính'
  AND is_default AND status = 'active' AND version = 1 AND archived_at IS NULL AND substring(id::text, 15, 1) = '7';
 IF n <> 1 THEN RAISE EXCEPTION 'A1 default warehouse differs'; END IF;

 -- An archived sample is not offered by a later branch; no service is created for it (false).
 UPDATE services SET status = 'archived', archived_at = now() WHERE sample_key = 'head_spa';
 SELECT id, version, updated_at INTO w0 FROM warehouses WHERE branch_id = a1;
 PERFORM public.branch_booking_defaults_apply(a2, false);
 -- S27-03: A2 gets its own default warehouse; A1's row is untouched.
 SELECT id, version, updated_at INTO w1 FROM warehouses WHERE branch_id = a1;
 IF w0 IS DISTINCT FROM w1 THEN RAISE EXCEPTION 'A1 warehouse changed by the call for A2'; END IF;
 SELECT count(*) INTO n FROM warehouses WHERE branch_id = a2 AND tenant_id = a AND name = 'Kho chính'
  AND is_default AND status = 'active' AND version = 1 AND archived_at IS NULL AND substring(id::text, 15, 1) = '7';
 IF n <> 1 THEN RAISE EXCEPTION 'A2 default warehouse differs'; END IF;
 SELECT count(*) INTO n FROM warehouses;
 IF n <> 2 THEN RAISE EXCEPTION '% warehouses after A2', n; END IF;
 SELECT count(*) INTO n FROM warehouses WHERE branch_id IS NULL;
 IF n <> 0 THEN RAISE EXCEPTION '% spa-wide warehouses after A2', n; END IF;
 SELECT count(DISTINCT branch_id) INTO n FROM warehouses;
 IF n <> 2 THEN RAISE EXCEPTION '% distinct warehouse branches after A2', n; END IF;
 SELECT string_agg(s.sample_key, ',' ORDER BY s.sample_key) INTO got
  FROM branch_services bs JOIN services s ON s.id = bs.service_id WHERE bs.branch_id = a2;
 IF got IS DISTINCT FROM 'facial_basic' THEN RAISE EXCEPTION 'A2 branch services are %', got; END IF;
 SELECT count(*) INTO n FROM services;
 IF n <> 2 THEN RAISE EXCEPTION '% services after A2', n; END IF;
  SELECT count(*) INTO n FROM resources WHERE branch_id = a2;
  IF n <> 2 THEN RAISE EXCEPTION '% beds in A2', n; END IF;

  -- C1: both branches have all three presets, with one segment each. C2: no role holders here.
  FOR r IN SELECT unnest(ARRAY[a1, a2]) AS branch LOOP
   SELECT count(*) INTO n FROM shift_templates WHERE branch_id = r.branch;
   IF n <> 3 THEN RAISE EXCEPTION '% templates in branch %', n, r.branch; END IF;
   SELECT string_agg(concat_ws(':', st.preset_key, st.name, sg.starts_local || '-' || sg.ends_local,
     sg.position), ',' ORDER BY st.preset_key) INTO got
    FROM shift_templates st JOIN shift_template_segments sg ON sg.template_id = st.id
    WHERE st.branch_id = r.branch;
   IF got IS DISTINCT FROM 'afternoon:Ca chiều:14:00:00-20:00:00:1,full_day:Cả ngày:08:00:00-20:00:00:1,morning:Ca sáng:08:00:00-14:00:00:1' THEN
    RAISE EXCEPTION 'branch % presets are %', r.branch, got;
   END IF;
  END LOOP;
  SELECT count(*) INTO n FROM staff_weekly_schedules;
  IF n <> 0 THEN RAISE EXCEPTION '% weekly rows without role holders', n; END IF;

 -- A second call for A1 fails on the settings PK and leaves A unchanged.
 EXECUTE snap INTO fp;
 BEGIN
  PERFORM public.branch_booking_defaults_apply(a1, true);
  RAISE EXCEPTION 'expected 23505 on a second call';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> '23505' THEN RAISE EXCEPTION 'second call: expected 23505, got % (%)', SQLSTATE, SQLERRM; END IF;
 END;
 EXECUTE snap INTO fp2;
 IF fp IS DISTINCT FROM fp2 THEN RAISE EXCEPTION 'tenant A changed after the second call'; END IF;

 -- Sample services requested while the tenant already has services: 55000, nothing written for A3.
 BEGIN
  PERFORM public.branch_booking_defaults_apply(a3, true);
  RAISE EXCEPTION 'expected 55000 with existing services';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> '55000' OR SQLERRM <> 'BOOKING_DEFAULTS_SERVICES_EXIST' THEN
   RAISE EXCEPTION 'existing services: expected 55000, got % (%)', SQLSTATE, SQLERRM;
  END IF;
 END;
  FOR r IN SELECT unnest(ARRAY['branch_booking_settings', 'branch_opening_hours', 'resources', 'branch_services',
    'shift_templates', 'shift_template_segments', 'staff_weekly_schedules', 'warehouses']) AS t LOOP
  EXECUTE format('SELECT count(*) FROM %I WHERE branch_id = $1', r.t) INTO n USING a3;
  IF n <> 0 THEN RAISE EXCEPTION 'A3: % rows in %', n, r.t; END IF;
 END LOOP;
 SELECT count(*) INTO n FROM services;
 IF n <> 2 THEN RAISE EXCEPTION '% services after A3', n; END IF;

 -- An archived branch is unknown.
 BEGIN
  PERFORM public.branch_booking_defaults_apply(a4, false);
  RAISE EXCEPTION 'expected P0002 for an archived branch';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> 'P0002' OR SQLERRM <> 'BOOKING_DEFAULTS_BRANCH_UNKNOWN' THEN
   RAISE EXCEPTION 'archived branch: expected P0002, got % (%)', SQLSTATE, SQLERRM;
  END IF;
 END;

 -- Without a tenant context: 42501 before any read.
 PERFORM set_config('app.tenant_id', '', true);
 BEGIN
  PERFORM public.branch_booking_defaults_apply(a3, false);
  RAISE EXCEPTION 'expected 42501 without a context';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> '42501' OR SQLERRM <> 'BOOKING_DEFAULTS_CONTEXT_MISSING' THEN
   RAISE EXCEPTION 'no context: expected 42501, got % (%)', SQLSTATE, SQLERRM;
  END IF;
 END;

 -- Tenant B's context with a branch of A: unknown (RLS), nothing written in B or A.
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 BEGIN
  PERFORM public.branch_booking_defaults_apply(a1, true);
  RAISE EXCEPTION 'expected P0002 for a branch of another tenant';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> 'P0002' OR SQLERRM <> 'BOOKING_DEFAULTS_BRANCH_UNKNOWN' THEN
   RAISE EXCEPTION 'foreign branch: expected P0002, got % (%)', SQLSTATE, SQLERRM;
  END IF;
 END;
 FOR r IN SELECT unnest(ARRAY['branch_booking_settings', 'branch_opening_hours', 'resources', 'services',
    'branch_services', 'shift_templates', 'shift_template_segments', 'staff_weekly_schedules', 'warehouses']) AS t LOOP
  EXECUTE format('SELECT count(*) FROM %I', r.t) INTO n;
  IF n <> 0 THEN RAISE EXCEPTION 'tenant B: % rows in %', n, r.t; END IF;
 END LOOP;
 PERFORM set_config('app.tenant_id', a::text, true);
 EXECUTE snap INTO fp2;
 IF fp IS DISTINCT FROM fp2 THEN RAISE EXCEPTION 'tenant A changed by the call under B'; END IF;

 -- S27-03: a branch that already has any warehouse keeps exactly that row; a spa-wide (null-branch)
 -- warehouse of the same name does not stop the branch from getting its own default.
 INSERT INTO branches (id,tenant_id,name) VALUES (a5,a,'Branch 5'), (a6,a,'Branch 6');
 INSERT INTO warehouses (id,tenant_id,branch_id,name,is_default,status) VALUES
  (w5, a, a5, 'Kho phụ', false, 'active'), (w6, a, NULL, 'Kho chính', false, 'active');
 PERFORM public.branch_booking_defaults_apply(a5, false);
 SELECT count(*) INTO n FROM warehouses WHERE branch_id = a5;
 IF n <> 1 THEN RAISE EXCEPTION '% warehouses in A5', n; END IF;
 SELECT count(*) INTO n FROM warehouses WHERE id = w5 AND branch_id = a5 AND name = 'Kho phụ' AND NOT is_default AND version = 1;
 IF n <> 1 THEN RAISE EXCEPTION 'A5 pre-existing warehouse changed or replaced'; END IF;
 PERFORM public.branch_booking_defaults_apply(a6, false);
 SELECT count(*) INTO n FROM warehouses WHERE branch_id = a6 AND name = 'Kho chính' AND is_default AND status = 'active'
  AND version = 1 AND substring(id::text, 15, 1) = '7';
 IF n <> 1 THEN RAISE EXCEPTION 'A6 does not get its own default warehouse'; END IF;
 SELECT count(*) INTO n FROM warehouses WHERE id = w6 AND branch_id IS NULL AND name = 'Kho chính' AND NOT is_default
  AND status = 'active' AND version = 1;
 IF n <> 1 THEN RAISE EXCEPTION 'the spa-wide warehouse changed'; END IF;
 SELECT count(*) INTO n FROM warehouses;
 IF n <> 5 THEN RAISE EXCEPTION '% warehouses at the end', n; END IF;

 -- sample_key: unique per tenant, archived samples included; format CHECK.
 FOR r IN SELECT * FROM (VALUES
  ('head_spa', 'Dup archived', '23505', 'services_sample_key'),
  ('facial_basic', 'Dup active', '23505', 'services_sample_key'),
  ('Bad Key', 'Bad key', '23514', 'services_sample_key_format')
 ) AS v(k, nm, code, con) LOOP
  BEGIN
   INSERT INTO services (id,tenant_id,name,duration_minutes,sample_key) VALUES (gen_random_uuid(),a,r.nm,60,r.k);
   RAISE EXCEPTION 'expected % for sample_key %', r.code, r.k;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
   IF SQLSTATE <> r.code OR cname IS DISTINCT FROM r.con THEN
    RAISE EXCEPTION 'sample_key %: expected % on %, got % on % (%)', r.k, r.code, r.con, SQLSTATE, cname, SQLERRM;
   END IF;
  END;
 END LOOP;
END
$suite$;
ROLLBACK;
