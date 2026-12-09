-- S5-02b: shifts catalog and row constraints, run as spa_migrator and always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
SET LOCAL TIME ZONE 'UTC';
DO $suite$
DECLARE
 tbl constant regclass := 'public.shifts'::regclass;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ua2 uuid := gen_random_uuid(); unassigned uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ta uuid := gen_random_uuid(); ta2 uuid := gen_random_uuid();
 morning constant timestamptz := '2026-11-20 01:00:00Z';
 noon constant timestamptz := '2026-11-20 05:00:00Z';
 day constant date := '2026-11-20';
 r record; got text; n int;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
  RAISE EXCEPTION 'shifts: owner or ENABLE/FORCE RLS differs';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = tbl
  AND relacl @> acldefault('r', relowner)) THEN
  RAISE EXCEPTION 'shifts: migrator owner table privileges differ from the original default ACL';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint
  WHERE conrelid = tbl AND conname = 'shifts_user_fk' AND convalidated) THEN
  RAISE EXCEPTION 'shifts_user_fk: expected a validated constraint';
 END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
  polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
  INTO got FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION 'shifts: policies are %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) AS acl;
 IF got IS DISTINCT FROM 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT' THEN RAISE EXCEPTION 'shifts: table ACL is %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = tbl) AS acl;
 IF got IS DISTINCT FROM 'ends_at:spa_app:UPDATE,starts_at:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE' THEN
  RAISE EXCEPTION 'shifts: column ACL is %', got;
 END IF;
 SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
 IF got IS DISTINCT FROM 'shifts_branch_fk,shifts_created_by_fk,shifts_ends_step,shifts_pkey,shifts_range,shifts_starts_step,shifts_template_fk,shifts_tenant_id_id_key,shifts_user_fk,shifts_version_positive,shifts_work_date_end,shifts_work_date_start' THEN
  RAISE EXCEPTION 'shifts: constraints are %', got;
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('shifts_pkey', 'PRIMARY KEY (id)'),
  ('shifts_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('shifts_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)'),
  ('shifts_user_fk', 'FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)'),
  ('shifts_template_fk', 'FOREIGN KEY (tenant_id, template_id, branch_id) REFERENCES shift_templates(tenant_id, id, branch_id)'),
  ('shifts_created_by_fk', 'FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint WHERE conrelid = tbl AND conname = r.name;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 SELECT count(*) INTO n FROM pg_index WHERE indrelid = tbl;
 IF n <> 7 THEN RAISE EXCEPTION 'shifts: % indexes, expected 7', n; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('shifts_user_starts_idx', '(tenant_id, user_id, starts_at)'),
  ('shifts_branch_starts_idx', '(tenant_id, branch_id, starts_at)'),
  ('shifts_performer_idx', '(tenant_id, branch_id, user_id)'),
  ('shifts_template_idx', '(tenant_id, template_id, branch_id) WHERE (template_id IS NOT NULL)'),
  ('shifts_created_by_idx', '(tenant_id, created_by)')
 ) AS v(name, def) LOOP
  SELECT pg_get_indexdef(i.indexrelid) INTO got FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
   WHERE i.indrelid = tbl AND c.relname = r.name;
  IF got IS DISTINCT FROM 'CREATE INDEX ' || r.name || ' ON public.shifts USING btree ' || r.def THEN
   RAISE EXCEPTION '%: index is %', r.name, got;
  END IF;
 END LOOP;
 SELECT string_agg(pg_get_triggerdef(oid), ';' ORDER BY tgname) INTO got FROM pg_trigger
  WHERE tgrelid = tbl AND NOT tgisinternal AND tgenabled = 'O';
 IF got IS NULL OR got NOT LIKE 'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.shifts FOR EACH STATEMENT EXECUTE FUNCTION %refuse_truncate()' THEN
  RAISE EXCEPTION 'shifts: trigger is %', got;
 END IF;

 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Other','other@spa.vn');
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (b,bb,ub);
 INSERT INTO shifts (id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by)
  VALUES (gen_random_uuid(),b,bb,ub,day,morning,noon,ub);

 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch'), (ba2,a,'Other branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES
  (ua,a,'Staff','staff@spa.vn'), (ua2,a,'Other staff','staff2@spa.vn'), (unassigned,a,'New','new@spa.vn');
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (a,ba,ua), (a,ba2,ua2);
 INSERT INTO shift_templates (id,tenant_id,branch_id,name) VALUES (ta,a,ba,'Morning'), (ta2,a,ba2,'Morning');
 INSERT INTO shifts (id,tenant_id,branch_id,user_id,template_id,work_date,starts_at,ends_at,created_by) VALUES
  (gen_random_uuid(),a,ba,ua,ta,day,morning,noon,ua),
  (gen_random_uuid(),a,ba,ua,NULL,day,'2026-11-20 16:00Z','2026-11-20 16:55Z',ua);
 SELECT count(*) INTO n FROM shifts WHERE version = 1 AND created_at = now() AND updated_at = now();
 IF n <> 2 OR EXISTS (SELECT 1 FROM shifts WHERE tenant_id = b) THEN
  RAISE EXCEPTION 'shifts: defaults or tenant visibility differ';
 END IF;

 FOR r IN SELECT * FROM (VALUES
  ('starts off grid', a, ba, ua, ta, day, morning + interval '3 min', noon, ua, 1, '23514', 'shifts_starts_step'),
  ('starts with seconds', a, ba, ua, ta, day, morning + interval '1 s', noon, ua, 1, '23514', 'shifts_starts_step'),
  ('starts with fractional seconds', a, ba, ua, ta, day, morning + interval '0.1 s', noon, ua, 1, '23514', 'shifts_starts_step'),
  ('ends off grid', a, ba, ua, ta, day, morning, noon + interval '3 min', ua, 1, '23514', 'shifts_ends_step'),
  ('ends with seconds', a, ba, ua, ta, day, morning, noon + interval '1 s', ua, 1, '23514', 'shifts_ends_step'),
  ('ends with fractional seconds', a, ba, ua, ta, day, morning, noon - interval '0.1 s', ua, 1, '23514', 'shifts_ends_step'),
  ('empty span', a, ba, ua, ta, day, morning, morning, ua, 1, '23514', 'shifts_range'),
  ('reversed span', a, ba, ua, ta, day, noon, morning, ua, 1, '23514', 'shifts_range'),
  ('ends at midnight', a, ba, ua, ta, day, morning, noon + interval '12 h', ua, 1, '23514', 'shifts_work_date_end'),
  ('ends past midnight', a, ba, ua, ta, day, morning, noon + interval '12 h 5 min', ua, 1, '23514', 'shifts_work_date_end'),
  ('wrong work date', a, ba, ua, ta, day + 1, morning, noon, ua, 1, '23514', NULL),
  ('starts on previous day', a, ba, ua, ta, day, morning - interval '9 h', noon, ua, 1, '23514', 'shifts_work_date_start'),
  ('zero version', a, ba, ua, ta, day, morning, noon, ua, 0, '23514', 'shifts_version_positive'),
  ('user of another tenant', a, ba, ub, ta, day, morning, noon, ua, 1, '23503', 'shifts_user_fk'),
  ('missing user', a, ba, gen_random_uuid(), ta, day, morning, noon, ua, 1, '23503', 'shifts_user_fk'),
  ('template of another branch', a, ba, ua, ta2, day, morning, noon, ua, 1, '23503', 'shifts_template_fk'),
  ('creator of another tenant', a, ba, ua, ta, day, morning, noon, ub, 1, '23503', 'shifts_created_by_fk'),
  ('missing creator', a, ba, ua, ta, day, morning, noon, gen_random_uuid(), 1, '23503', 'shifts_created_by_fk'),
  ('tenant B under tenant A context', b, bb, ub, NULL, day, morning, noon, ub, 1, '42501', NULL)
 ) AS v(label, tenant, branch, performer, template, work_date, starts, ends, creator, version, code, constraint_name) LOOP
  BEGIN
   INSERT INTO shifts (id,tenant_id,branch_id,user_id,template_id,work_date,starts_at,ends_at,created_by,version)
    VALUES (gen_random_uuid(),r.tenant,r.branch,r.performer,r.template,r.work_date,r.starts,r.ends,r.creator,r.version);
   RAISE EXCEPTION 'expected %: %', r.code, r.label;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> r.code OR (r.constraint_name IS NOT NULL AND got IS DISTINCT FROM r.constraint_name) THEN
    RAISE EXCEPTION '%: expected % (%), got % (%): %', r.label, r.code, r.constraint_name, SQLSTATE, got, SQLERRM;
   END IF;
  END;
 END LOOP;

 -- The constant default also supplies false for pre-existing tuples with no physical value.
 IF NOT EXISTS (SELECT 1 FROM pg_attribute att JOIN pg_attrdef d
  ON d.adrelid = att.attrelid AND d.adnum = att.attnum
  WHERE att.attrelid = 'public.branch_booking_settings'::regclass AND att.attname = 'use_shifts'
   AND att.atttypid = 'boolean'::regtype AND att.attnotnull AND NOT att.attisdropped
   AND pg_get_expr(d.adbin, d.adrelid) = 'false'
   AND (NOT att.atthasmissing OR att.attmissingval::text = '{f}')) THEN
  RAISE EXCEPTION 'use_shifts: expected boolean NOT NULL DEFAULT false and no different missing value';
 END IF;

 -- C5: scheduling rows belong to users, including staff without a performer at this branch.
 INSERT INTO shifts (id,tenant_id,branch_id,user_id,template_id,work_date,starts_at,ends_at,created_by) VALUES
  (gen_random_uuid(),a,ba,unassigned,ta,day,morning,noon,ua),
  (gen_random_uuid(),a,ba,ua2,ta,day,morning,noon,ua);
 SELECT count(*) INTO n FROM shifts WHERE user_id IN (unassigned, ua2);
 IF n <> 2 THEN RAISE EXCEPTION 'shifts: non-performer users could not be scheduled'; END IF;
 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO n FROM shifts WHERE user_id IN (unassigned, ua2);
 IF n <> 0 THEN RAISE EXCEPTION 'shifts: tenant B sees tenant A non-performer shifts'; END IF;
 PERFORM set_config('app.tenant_id', a::text, true);
END
$suite$;
ROLLBACK;
