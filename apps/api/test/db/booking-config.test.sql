-- S4-02a, migration 0052: exact catalog and owner-side data contract of services, branch_services
-- and resources; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 svc uuid := gen_random_uuid(); svcb uuid := gen_random_uuid(); res uuid := gen_random_uuid();
 r record; got text; n int; role text; priv text; stmt text; code text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.services'::regclass, 'public.branch_services'::regclass,
  'public.resources'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- ===== Catalog, per table: table ACL, columns, column ACL, triggers, constraint names, index count.
 FOR r IN SELECT * FROM (VALUES
  ('public.services'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,name,category,description,duration_minutes,cleanup_minutes,price_vnd,requires_doctor,resource_kind,sort_order,status,archived_at,created_at,updated_at,version,sample_key,image_key',
   'archived_at:spa_app:UPDATE,category:spa_app:UPDATE,cleanup_minutes:spa_app:UPDATE,description:spa_app:UPDATE,duration_minutes:spa_app:UPDATE,image_key:spa_app:UPDATE,name:spa_app:UPDATE,price_vnd:spa_app:UPDATE,requires_doctor:spa_app:UPDATE,resource_kind:spa_app:UPDATE,sort_order:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE',
   -- version: S4-05b, migration 0059 (asserted in booking-config-version.test.sql).
   -- sample_key: S16-02a, migration 0088 (asserted in branch-booking-defaults.test.sql).
   -- doctor_flag: S4-02b, migration 0054 (asserted in booking-skills.test.sql).
   'doctor_flag:services_doctor_flag(),no_truncate:refuse_truncate()',
   'services_archived_at_matches_status,services_category_length,services_cleanup_minutes_range,services_description_length,services_duration_minutes_range,services_image_key_format,services_name_length,services_pkey,services_price_vnd_nonnegative,services_resource_kind,services_sample_key_format,services_status,services_tenant_id_id_key,services_version_positive',
   4),
  ('public.branch_services'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'tenant_id,branch_id,service_id,enabled,duration_minutes,cleanup_minutes,created_at,updated_at',
   'cleanup_minutes:spa_app:UPDATE,duration_minutes:spa_app:UPDATE,enabled:spa_app:UPDATE,updated_at:spa_app:UPDATE',
   'no_truncate:refuse_truncate()',
   'branch_services_branch_fk,branch_services_cleanup_minutes_range,branch_services_duration_minutes_range,branch_services_pkey,branch_services_service_fk',
   2),
  ('public.resources'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,branch_id,name,kind,capacity,status,archived_at,created_at,updated_at,version',
   'archived_at:spa_app:UPDATE,capacity:spa_app:UPDATE,kind:spa_app:UPDATE,name:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE',
   'branch_id_final:refuse_column_change(),no_truncate:refuse_truncate()',
   'resources_archived_at_matches_status,resources_branch_fk,resources_capacity_range,resources_kind,resources_name_length,resources_pkey,resources_status,resources_tenant_id_branch_id_id_key,resources_tenant_id_id_key,resources_version_positive',
   4)
 ) AS v(tbl, acl, cols, colacl, trg, cons, idx) LOOP
  SELECT count(*) INTO n FROM pg_class
   WHERE oid = r.tbl AND relrowsecurity AND relforcerowsecurity
    AND pg_get_userbyid(relowner) = 'spa_migrator';
  IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', r.tbl; END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = r.tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', r.tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = r.tbl AND x.grantee <> c.relowner) AS acl;
  IF got IS DISTINCT FROM r.acl THEN RAISE EXCEPTION '%: table ACL is %', r.tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = r.tbl AND attnum > 0 AND NOT attisdropped;
  IF got IS DISTINCT FROM r.cols THEN RAISE EXCEPTION '%: columns are %', r.tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
     || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
     FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = r.tbl) grants;
  IF got IS DISTINCT FROM r.colacl THEN RAISE EXCEPTION '%: column ACL is %', r.tbl, got; END IF;
  FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_relay', 'spa_gateway'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege(role, r.tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
     AND has_any_column_privilege(role, r.tbl, priv)) THEN
     RAISE EXCEPTION '%: % has %', r.tbl, role, priv;
    END IF;
   END LOOP;
  END LOOP;
  FOREACH priv IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
   IF has_table_privilege('spa_app', r.tbl, priv) THEN RAISE EXCEPTION '%: spa_app has %', r.tbl, priv; END IF;
  END LOOP;
  SELECT string_agg(t.tgname || ':' || p.oid::regprocedure::text, ',' ORDER BY t.tgname COLLATE "C")
   INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE t.tgrelid = r.tbl AND NOT t.tgisinternal;
  IF got IS DISTINCT FROM r.trg THEN RAISE EXCEPTION '%: triggers are %', r.tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = r.tbl;
  IF got IS DISTINCT FROM r.cons THEN RAISE EXCEPTION '%: constraints are %', r.tbl, got; END IF;
  SELECT count(*) INTO n FROM pg_index WHERE indrelid = r.tbl;
  IF n <> r.idx THEN RAISE EXCEPTION '%: % indexes, expected %', r.tbl, n, r.idx; END IF;
 END LOOP;
 -- Exact definitions of keys and foreign keys (tenant-leading, no ON DELETE action).
 FOR r IN SELECT * FROM (VALUES
  ('services_pkey', 'PRIMARY KEY (id)'),
  ('services_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('branch_services_pkey', 'PRIMARY KEY (tenant_id, branch_id, service_id)'),
  ('branch_services_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)'),
  ('branch_services_service_fk', 'FOREIGN KEY (tenant_id, service_id) REFERENCES services(tenant_id, id)'),
  ('resources_pkey', 'PRIMARY KEY (id)'),
  ('resources_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('resources_tenant_id_branch_id_id_key', 'UNIQUE (tenant_id, branch_id, id)'),
  ('resources_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conname = r.name AND conrelid = ANY(tables);
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 got := pg_get_indexdef('public.services_name_key'::regclass);
 IF got NOT LIKE 'CREATE UNIQUE INDEX %' OR got NOT LIKE '%(tenant_id, lower(name)) WHERE (status = ''active''::text)'
 THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.resources_name_key'::regclass);
 IF got NOT LIKE 'CREATE UNIQUE INDEX %' OR got NOT LIKE '%(tenant_id, branch_id, lower(name)) WHERE (status = ''active''::text)'
 THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.branch_services_service_idx'::regclass);
 IF got NOT LIKE 'CREATE INDEX %' OR got NOT LIKE '%USING btree (tenant_id, service_id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;

 -- ===== Data. Tenant B first, then tenant A (the context stays A below).
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (svcb,b,'Massage',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (b,bb,svcb);
 INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (gen_random_uuid(),b,bb,'Room 1','room');
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch'), (ba2,a,'Branch 2');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (svc,a,'Massage',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (a,ba,svc);
 INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (res,a,ba,'Room 1','room');
 -- Defaults (ERD §14).
 SELECT count(*) INTO n FROM services WHERE id = svc AND cleanup_minutes = 0 AND price_vnd IS NULL
  AND NOT requires_doctor AND resource_kind IS NULL AND sort_order = 0 AND status = 'active' AND archived_at IS NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'services defaults differ'; END IF;
 SELECT count(*) INTO n FROM branch_services WHERE service_id = svc AND enabled
  AND duration_minutes IS NULL AND cleanup_minutes IS NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'branch_services defaults differ'; END IF;
 SELECT count(*) INTO n FROM resources WHERE id = res AND capacity = 1 AND status = 'active';
 IF n <> 1 THEN RAISE EXCEPTION 'resources defaults differ'; END IF;

 -- Rejected statements: $1 tenant A, $2 branch of A, $3 service of A, $4 branch of B,
 -- $5 service of B, $6 resource of A, $7 second branch of A.
 FOR stmt, code IN SELECT * FROM (VALUES
  ('INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (gen_random_uuid(),$1,''D4'',4)', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (gen_random_uuid(),$1,''D7'',7)', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (gen_random_uuid(),$1,''D605'',605)', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes,cleanup_minutes) VALUES (gen_random_uuid(),$1,''C'',60,121)', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes,cleanup_minutes) VALUES (gen_random_uuid(),$1,''C'',60,-1)', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes,price_vnd) VALUES (gen_random_uuid(),$1,''P'',60,-1)', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes,resource_kind) VALUES (gen_random_uuid(),$1,''K'',60,''chair'')', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes,status) VALUES (gen_random_uuid(),$1,''S'',60,''archived'')', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes,archived_at) VALUES (gen_random_uuid(),$1,''S'',60,now())', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes,status,archived_at) VALUES (gen_random_uuid(),$1,''S'',60,''deleted'',now())', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (gen_random_uuid(),$1,repeat(''x'',121),60)', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (gen_random_uuid(),$1,'''',60)', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes,category) VALUES (gen_random_uuid(),$1,''Cat'',60,repeat(''x'',61))', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes,category) VALUES (gen_random_uuid(),$1,''Cat'',60,'''')', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes,description) VALUES (gen_random_uuid(),$1,''Desc'',60,repeat(''x'',501))', '23514'),
  ('INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (gen_random_uuid(),$1,''mASSAGE'',30)', '23505'),
  ('UPDATE services SET status = ''archived'' WHERE id = $3', '23514'),
  ('INSERT INTO branch_services (tenant_id,branch_id,service_id,duration_minutes) VALUES ($1,$7,$3,7)', '23514'),
  ('INSERT INTO branch_services (tenant_id,branch_id,service_id,duration_minutes) VALUES ($1,$7,$3,605)', '23514'),
  ('INSERT INTO branch_services (tenant_id,branch_id,service_id,cleanup_minutes) VALUES ($1,$7,$3,121)', '23514'),
  ('INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES ($1,$2,$3)', '23505'),
  ('INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES ($1,$4,$3)', '23503'),
  ('INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES ($1,$2,$5)', '23503'),
  ('INSERT INTO resources (id,tenant_id,branch_id,name,kind,capacity) VALUES (gen_random_uuid(),$1,$2,''R0'',''bed'',0)', '23514'),
  ('INSERT INTO resources (id,tenant_id,branch_id,name,kind,capacity) VALUES (gen_random_uuid(),$1,$2,''R21'',''bed'',21)', '23514'),
  ('INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (gen_random_uuid(),$1,$2,''Chair'',''chair'')', '23514'),
  ('INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (gen_random_uuid(),$1,$2,repeat(''x'',101),''room'')', '23514'),
  ('INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (gen_random_uuid(),$1,$2,'''',''room'')', '23514'),
  ('INSERT INTO resources (id,tenant_id,branch_id,name,kind,status) VALUES (gen_random_uuid(),$1,$2,''Arch'',''room'',''archived'')', '23514'),
  ('INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (gen_random_uuid(),$1,$2,''ROOM 1'',''bed'')', '23505'),
  ('INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (gen_random_uuid(),$1,$4,''Room'',''room'')', '23503'),
  -- branch_id is final for every role, the owner included (refuse_column_change).
  ('UPDATE resources SET branch_id = $7 WHERE id = $6', '42501'),
  -- FORCE RLS on the owner: a row of tenant B under tenant A's context.
  ('INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (gen_random_uuid(),$8,''Other'',60)', '42501'),
  -- Include both campaign FK descendants in each explicit list to reach no_truncate.
    ('TRUNCATE services, customer_order_items, customer_payments, customer_order_returns, portal_services, branch_services, resources, branch_performers, shifts, staff_skills, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes, booking_links, appointment_holds, time_off_requests, shift_swap_requests, time_off_request_history, shift_swap_request_history, campaign_enrollments, campaign_recipients, service_material_norm_sets, service_material_norms, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_package_items, service_package_items, customer_package_usages, customer_clinical_photos, customer_clinical_session_metrics', '42501'),
  ('TRUNCATE services CASCADE', '42501'),
    ('TRUNCATE branch_services, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes, booking_links, appointment_holds, campaign_enrollments, campaign_recipients, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_package_usages, customer_clinical_photos, customer_clinical_session_metrics', '42501'),
    ('TRUNCATE resources, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes, booking_links, appointment_holds, campaign_enrollments, campaign_recipients, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_package_usages, customer_clinical_photos, customer_clinical_session_metrics', '42501')
 ) AS v(s, c) LOOP
  BEGIN
   IF stmt LIKE 'TRUNCATE %' THEN EXECUTE stmt; ELSE EXECUTE stmt USING a, ba, svc, bb, svcb, res, ba2, b; END IF;
   RAISE EXCEPTION 'expected %: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, stmt; END IF;
  END;
 END LOOP;

 -- Accepted: archived services do not hold a name; boundary values (5/600, 0/120, 0, 1/20).
 INSERT INTO services (id,tenant_id,name,duration_minutes,status,archived_at) VALUES (gen_random_uuid(),a,'Facial',60,'archived',now());
 INSERT INTO services (id,tenant_id,name,duration_minutes,status,archived_at) VALUES (gen_random_uuid(),a,'FACIAL',60,'archived',now());
 INSERT INTO services (id,tenant_id,name,duration_minutes,cleanup_minutes,price_vnd) VALUES (gen_random_uuid(),a,'facial',600,120,0);
 INSERT INTO services (id,tenant_id,name,duration_minutes,resource_kind,category,description) VALUES (gen_random_uuid(),a,'Short',5,'machine','Body',repeat('x',500));
 INSERT INTO resources (id,tenant_id,branch_id,name,kind,capacity) VALUES (gen_random_uuid(),a,ba,'Bed 1','bed',20);
 INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (gen_random_uuid(),a,ba2,'Room 1','machine');
 INSERT INTO resources (id,tenant_id,branch_id,name,kind,status,archived_at) VALUES (gen_random_uuid(),a,ba,'room 1','room','archived',now());
 INSERT INTO branch_services (tenant_id,branch_id,service_id,enabled,duration_minutes,cleanup_minutes) VALUES (a,ba2,svc,false,600,0);
 -- Archiving and reactivating: a reactivation into a taken active name fails.
 UPDATE services SET status = 'archived', archived_at = now() WHERE id = svc;
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (gen_random_uuid(),a,'Massage',30);
 BEGIN
  UPDATE services SET status = 'active', archived_at = NULL WHERE id = svc;
  RAISE EXCEPTION 'expected 23505 on reactivation into a taken name';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 -- Other columns of a resource stay writable for the owner (branch_id_final checks branch_id only).
 UPDATE resources SET name = 'Room A', capacity = 2 WHERE id = res;
 -- FORCE RLS: each tenant sees its own rows only, in every table.
 FOR r IN SELECT * FROM (VALUES ('services', 6, 1), ('branch_services', 2, 1), ('resources', 4, 1))
  AS v(t, na, nb) LOOP
  PERFORM set_config('app.tenant_id', a::text, true);
  EXECUTE format('SELECT count(*) FROM %I', r.t) INTO n;
  IF n <> r.na THEN RAISE EXCEPTION '%: % rows in A, expected %', r.t, n, r.na; END IF;
  EXECUTE format('SELECT count(*) FROM %I WHERE tenant_id = $1', r.t) INTO n USING b;
  IF n <> 0 THEN RAISE EXCEPTION '%: tenant A sees % rows of B', r.t, n; END IF;
  PERFORM set_config('app.tenant_id', b::text, true);
  EXECUTE format('SELECT count(*) FROM %I', r.t) INTO n;
  IF n <> r.nb THEN RAISE EXCEPTION '%: % rows in B, expected %', r.t, n, r.nb; END IF;
 END LOOP;
END
$suite$;
ROLLBACK;
