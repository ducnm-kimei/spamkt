-- S4-02b, migration 0054: exact catalog and owner-side data contract of branch_performers and
-- staff_skills, and the three doctor-only triggers; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ud uuid := gen_random_uuid(); us uuid := gen_random_uuid(); u3 uuid := gen_random_uuid();
 ub uuid := gen_random_uuid();
 sd uuid := gen_random_uuid(); sp uuid := gen_random_uuid(); sb uuid := gen_random_uuid();
 r record; got text; n int; role text; priv text; stmt text; code text; msg text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.branch_performers'::regclass, 'public.staff_skills'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- ===== Catalog, per table: table ACL, columns, column ACL, triggers, constraints, index count,
 -- and what spa_app must not hold.
 FOR r IN SELECT * FROM (VALUES
  ('public.branch_performers'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'tenant_id,branch_id,user_id,is_doctor,status,created_at,updated_at',
   'is_doctor:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE',
   'doctor_flag:branch_performers_doctor_flag(),no_truncate:refuse_truncate()',
   'branch_performers_branch_fk,branch_performers_pkey,branch_performers_status,branch_performers_user_fk',
   2, ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']),
  ('public.staff_skills'::regclass, 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT',
   'tenant_id,branch_id,user_id,service_id,created_at,updated_at',
   NULL,
   'doctor_only:staff_skills_doctor_only(),no_truncate:refuse_truncate()',
   'staff_skills_performer_fk,staff_skills_pkey,staff_skills_service_fk',
   2, ARRAY['UPDATE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
 ) AS v(tbl, acl, cols, colacl, trg, cons, idx, app_denied) LOOP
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
  FOREACH priv IN ARRAY r.app_denied LOOP
   IF has_table_privilege('spa_app', r.tbl, priv) OR (priv IN ('UPDATE', 'REFERENCES')
    AND has_any_column_privilege('spa_app', r.tbl, priv)) THEN
    RAISE EXCEPTION '%: spa_app has %', r.tbl, priv;
   END IF;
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
 -- Exact definitions of keys, foreign keys (tenant-leading, no ON DELETE action) and the CHECK.
 FOR r IN SELECT * FROM (VALUES
  ('branch_performers_pkey', 'PRIMARY KEY (tenant_id, branch_id, user_id)'),
  ('branch_performers_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)'),
  ('branch_performers_user_fk', 'FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)'),
  ('branch_performers_status', 'CHECK ((status = ANY (ARRAY[''active''::text, ''inactive''::text])))'),
  ('staff_skills_pkey', 'PRIMARY KEY (tenant_id, branch_id, user_id, service_id)'),
  ('staff_skills_performer_fk', 'FOREIGN KEY (tenant_id, branch_id, user_id) REFERENCES branch_performers(tenant_id, branch_id, user_id)'),
  ('staff_skills_service_fk', 'FOREIGN KEY (tenant_id, service_id) REFERENCES services(tenant_id, id)')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conname = r.name AND conrelid = ANY(tables);
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 got := pg_get_indexdef('public.branch_performers_user_idx'::regclass);
 IF got NOT LIKE 'CREATE INDEX %' OR got NOT LIKE '%USING btree (tenant_id, user_id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.staff_skills_service_idx'::regclass);
 IF got NOT LIKE 'CREATE INDEX %' OR got NOT LIKE '%USING btree (tenant_id, service_id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 -- The three doctor-only triggers: exact event, row level, INVOKER functions with a fixed
 -- search_path, owned by spa_migrator, no EXECUTE for PUBLIC.
 FOR r IN SELECT * FROM (VALUES
  ('public.staff_skills'::regclass, 'doctor_only', 'BEFORE INSERT ON public.staff_skills FOR EACH ROW EXECUTE FUNCTION %staff_skills_doctor_only()'),
  ('public.branch_performers'::regclass, 'doctor_flag', 'BEFORE UPDATE OF is_doctor ON public.branch_performers FOR EACH ROW EXECUTE FUNCTION %branch_performers_doctor_flag()'),
  ('public.services'::regclass, 'doctor_flag', 'BEFORE UPDATE OF requires_doctor ON public.services FOR EACH ROW EXECUTE FUNCTION %services_doctor_flag()')
 ) AS v(tbl, tg, def) LOOP
  SELECT pg_get_triggerdef(t.oid) INTO got FROM pg_trigger t WHERE t.tgrelid = r.tbl AND t.tgname = r.tg AND t.tgenabled = 'O';
  IF got IS NULL OR got NOT LIKE 'CREATE TRIGGER ' || r.tg || ' ' || r.def THEN RAISE EXCEPTION '%.%: trigger is %', r.tbl, r.tg, got; END IF;
  SELECT count(*) INTO n FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE t.tgrelid = r.tbl AND t.tgname = r.tg AND NOT p.prosecdef
    AND p.proconfig = ARRAY['search_path=pg_catalog'] AND pg_get_userbyid(p.proowner) = 'spa_migrator'
    AND p.prorettype = 'trigger'::regtype AND p.proacl IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee <> p.proowner);
  IF n <> 1 THEN RAISE EXCEPTION '%.%: function is not INVOKER/pinned/owner-only', r.tbl, r.tg; END IF;
 END LOOP;

 -- ===== Data. Tenant B first, then tenant A (the context stays A below).
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Other','other@spa.vn');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (sb,b,'Massage',60);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (b,bb,ub);
 INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES (b,bb,ub,sb);
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ud,a,'Doctor','doctor@spa.vn'),
  (us,a,'Staff','staff@spa.vn'), (u3,a,'New','new@spa.vn');
 INSERT INTO services (id,tenant_id,name,duration_minutes,requires_doctor) VALUES (sd,a,'Laser',60,true);
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (sp,a,'Massage',60);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id,is_doctor) VALUES (a,ba,ud,true);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (a,ba,us);
 -- Defaults (ERD §14).
 SELECT count(*) INTO n FROM branch_performers WHERE user_id = us AND NOT is_doctor AND status = 'active';
 IF n <> 1 THEN RAISE EXCEPTION 'branch_performers defaults differ'; END IF;
 -- A doctor may take a doctor-only service; anyone may take a plain one.
 INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES (a,ba,ud,sd), (a,ba,ud,sp), (a,ba,us,sp);

 -- Rejected statements: $1 tenant A, $2 branch of A, $3 doctor of A, $4 staff of A, $5 doctor-only
 -- service of A, $6 plain service of A, $7 branch of B, $8 user of B, $9 service of B, $10 user of
 -- A without a performer row, $11 tenant B.
 FOR stmt, code, msg IN SELECT * FROM (VALUES
  ('INSERT INTO branch_performers (tenant_id,branch_id,user_id,status) VALUES ($1,$2,$10,''paused'')', '23514', NULL),
  ('INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES ($1,$2,$3)', '23505', NULL),
  ('INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES ($1,$7,$10)', '23503', NULL),
  ('INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES ($1,$2,$8)', '23503', NULL),
  ('UPDATE branch_performers SET status = ''paused'' WHERE user_id = $4', '23514', NULL),
  ('INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES ($1,$2,$4,$5)', '23514', 'PERFORMER_NOT_QUALIFIED'),
  ('INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES ($1,$2,$4,$6)', '23505', NULL),
  ('INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES ($1,$2,$3,$9)', '23503', NULL),
  ('INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES ($1,$2,$8,$6)', '23503', NULL),
  ('INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES ($1,$2,$10,$5)', '23503', NULL),
  ('INSERT INTO staff_skills (tenant_id,branch_id,user_id,service_id) VALUES ($1,$7,$3,$6)', '23503', NULL),
  -- Lowering is_doctor while a doctor-only skill remains; raising requires_doctor while a
  -- non-doctor holds the skill.
  ('UPDATE branch_performers SET is_doctor = false WHERE user_id = $3', '23514', 'PERFORMER_NOT_QUALIFIED'),
  ('UPDATE services SET requires_doctor = true WHERE id = $6', '23514', 'PERFORMER_NOT_QUALIFIED'),
  -- FORCE RLS on the owner: a row of tenant B under tenant A's context.
  ('INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES ($11,$7,$8)', '42501', NULL),
    ('TRUNCATE branch_performers, shifts, staff_skills, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes, booking_links, appointment_holds, time_off_requests, shift_swap_requests, time_off_request_history, shift_swap_request_history, campaign_enrollments, campaign_recipients, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_package_usages, customer_clinical_photos, customer_clinical_session_metrics', '42501', NULL),
  ('TRUNCATE branch_performers CASCADE', '42501', NULL),
  ('TRUNCATE staff_skills', '42501', NULL)
 ) AS v(s, c, m) LOOP
  BEGIN
   IF stmt LIKE 'TRUNCATE %' THEN EXECUTE stmt; ELSE EXECUTE stmt USING a, ba, ud, us, sd, sp, bb, ub, sb, u3, b; END IF;
   RAISE EXCEPTION 'expected %: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, stmt; END IF;
   IF msg IS NOT NULL AND position(msg IN SQLERRM) = 0 THEN RAISE EXCEPTION 'message lacks %: % (%)', msg, SQLERRM, stmt; END IF;
  END;
 END LOOP;

 -- Accepted: requires_doctor true -> false always, and back to true while only doctors hold it.
 UPDATE services SET requires_doctor = false WHERE id = sd;
 UPDATE services SET requires_doctor = true WHERE id = sd;
 -- Other columns of a service and a performer stay writable (the triggers watch one column).
 UPDATE services SET name = 'Massage body' WHERE id = sp;
 UPDATE branch_performers SET status = 'inactive', updated_at = now() WHERE user_id = us;
 -- Without the doctor-only skill a doctor can be lowered, and raised again.
 DELETE FROM staff_skills WHERE user_id = ud AND service_id = sd;
 UPDATE branch_performers SET is_doctor = false WHERE user_id = ud;
 UPDATE branch_performers SET is_doctor = true WHERE user_id = ud;
 -- Status is not a qualification: an inactive performer keeps its skills.
 SELECT count(*) INTO n FROM staff_skills WHERE user_id = us;
 IF n <> 1 THEN RAISE EXCEPTION 'inactive performer lost a skill'; END IF;
 -- No row ends up as a non-doctor holding a doctor-only service.
 SELECT count(*) INTO n FROM staff_skills k
  JOIN services s ON s.tenant_id = k.tenant_id AND s.id = k.service_id
  JOIN branch_performers p ON p.tenant_id = k.tenant_id AND p.branch_id = k.branch_id AND p.user_id = k.user_id
  WHERE s.requires_doctor AND NOT p.is_doctor;
 IF n <> 0 THEN RAISE EXCEPTION '% unqualified skills', n; END IF;
 -- FORCE RLS: each tenant sees its own rows only.
 FOR r IN SELECT * FROM (VALUES ('branch_performers', 2, 1), ('staff_skills', 2, 1)) AS v(t, na, nb) LOOP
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
