-- S4-02a2, migration 0053: exact catalog and owner-side data contract of branch_opening_hours,
-- branch_closures and branch_booking_settings, and the no_overlap trigger; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 r record; got text; n int; role text; priv text; stmt text; code text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.branch_opening_hours'::regclass,
  'public.branch_closures'::regclass, 'public.branch_booking_settings'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- ===== Catalog, per table: table ACL, columns, column ACL, triggers, constraint names, index count.
 FOR r IN SELECT * FROM (VALUES
  ('public.branch_opening_hours'::regclass, 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT',
   'tenant_id,branch_id,weekday,opens_at,closes_at,created_at,updated_at',
   'closes_at:spa_app:UPDATE,updated_at:spa_app:UPDATE',
   'no_overlap:branch_opening_hours_no_overlap(),no_truncate:refuse_truncate()',
   'branch_opening_hours_branch_fk,branch_opening_hours_pkey,branch_opening_hours_span,branch_opening_hours_weekday_range',
   1),
  ('public.branch_closures'::regclass, 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,branch_id,closed_on,reason,created_at,updated_at',
   'reason:spa_app:UPDATE,updated_at:spa_app:UPDATE',
   'no_truncate:refuse_truncate()',
   'branch_closures_branch_day_key,branch_closures_branch_fk,branch_closures_pkey,branch_closures_reason_length,branch_closures_tenant_id_id_key',
   3),
  ('public.branch_booking_settings'::regclass, 'spa_app:INSERT,spa_app:SELECT',
    'tenant_id,branch_id,min_lead_minutes,max_advance_days,slot_step_minutes,auto_approve,created_at,updated_at,version,use_shifts',
    'max_advance_days:spa_app:UPDATE,min_lead_minutes:spa_app:UPDATE,slot_step_minutes:spa_app:UPDATE,updated_at:spa_app:UPDATE,use_shifts:spa_app:UPDATE,version:spa_app:UPDATE',
   'no_truncate:refuse_truncate()',
   'branch_booking_settings_auto_approve_off,branch_booking_settings_branch_fk,branch_booking_settings_lead_within_advance,branch_booking_settings_max_advance_days_range,branch_booking_settings_min_lead_minutes_range,branch_booking_settings_pkey,branch_booking_settings_slot_step_minutes,branch_booking_settings_version_positive',
   1)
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
  FOREACH priv IN ARRAY ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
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
 -- Exact definitions of keys, foreign keys (no ON DELETE action) and the domain CHECKs.
 FOR r IN SELECT * FROM (VALUES
  ('branch_opening_hours_pkey', 'PRIMARY KEY (tenant_id, branch_id, weekday, opens_at)'),
  ('branch_opening_hours_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)'),
  ('branch_opening_hours_weekday_range', 'CHECK (((weekday >= 1) AND (weekday <= 7)))'),
  ('branch_opening_hours_span', 'CHECK ((opens_at < closes_at))'),
  ('branch_closures_pkey', 'PRIMARY KEY (id)'),
  ('branch_closures_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('branch_closures_branch_day_key', 'UNIQUE (tenant_id, branch_id, closed_on)'),
  ('branch_closures_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)'),
  ('branch_booking_settings_pkey', 'PRIMARY KEY (tenant_id, branch_id)'),
  ('branch_booking_settings_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)'),
  ('branch_booking_settings_auto_approve_off', 'CHECK ((auto_approve = false))'),
  ('branch_booking_settings_lead_within_advance', 'CHECK ((min_lead_minutes < (max_advance_days * 1440)))')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conname = r.name AND conrelid = ANY(tables);
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 -- Column types (ERD §14): smallint weekday, time without time zone, date.
 SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod), ',' ORDER BY attname COLLATE "C") INTO got
  FROM pg_attribute WHERE attrelid IN ('public.branch_opening_hours'::regclass, 'public.branch_closures'::regclass)
   AND attname IN ('weekday', 'opens_at', 'closes_at', 'closed_on');
 IF got IS DISTINCT FROM 'closed_on:date,closes_at:time without time zone,opens_at:time without time zone,weekday:smallint'
 THEN RAISE EXCEPTION 'column types are %', got; END IF;
 -- The overlap trigger: BEFORE INSERT OR UPDATE OF closes_at, SECURITY INVOKER, fixed search_path,
 -- owned by spa_migrator, no EXECUTE for PUBLIC or any other role.
 SELECT pg_get_triggerdef(oid) INTO got FROM pg_trigger
  WHERE tgrelid = 'public.branch_opening_hours'::regclass AND tgname = 'no_overlap';
 IF got NOT LIKE '%BEFORE INSERT OR UPDATE OF closes_at ON public.branch_opening_hours FOR EACH ROW EXECUTE FUNCTION %branch_opening_hours_no_overlap()'
 THEN RAISE EXCEPTION 'no_overlap trigger is %', got; END IF;
 SELECT count(*) INTO n FROM pg_proc
  WHERE oid = 'public.branch_opening_hours_no_overlap()'::regprocedure AND NOT prosecdef
   AND proconfig = ARRAY['search_path=pg_catalog'] AND pg_get_userbyid(proowner) = 'spa_migrator'
   AND proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(proacl) x WHERE x.grantee <> proowner);
 IF n <> 1 THEN RAISE EXCEPTION 'branch_opening_hours_no_overlap(): definer, config, owner or ACL differs'; END IF;

 -- ===== Data. Tenant B first, then tenant A (the context stays A below).
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO branch_booking_settings (tenant_id,branch_id) VALUES (b,bb);
 INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES (b,bb,1,'10:00','12:00');
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch'), (ba2,a,'Branch 2');
 INSERT INTO branch_booking_settings (tenant_id,branch_id) VALUES (a,ba);
 INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES (a,ba,1,'10:00','12:00');
 INSERT INTO branch_closures (id,tenant_id,branch_id,closed_on) VALUES (gen_random_uuid(),a,ba,'2026-12-01');
 -- Defaults (ERD §14).
 SELECT count(*) INTO n FROM branch_booking_settings WHERE branch_id = ba AND min_lead_minutes = 60
  AND max_advance_days = 14 AND slot_step_minutes = 15 AND NOT auto_approve;
 IF n <> 1 THEN RAISE EXCEPTION 'branch_booking_settings defaults differ'; END IF;

 -- Rejected statements: $1 tenant A, $2 branch of A (with settings), $3 branch of B,
 -- $4 branch of A without settings.
 FOR stmt, code IN SELECT * FROM (VALUES
  ('INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES ($1,$2,0,''10:00'',''12:00'')', '23514'),
  ('INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES ($1,$2,8,''10:00'',''12:00'')', '23514'),
  ('INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES ($1,$2,3,''12:00'',''12:00'')', '23514'),
  ('INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES ($1,$2,3,''13:00'',''11:00'')', '23514'),
  ('INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES ($1,$2,1,''11:00'',''13:00'')', '23P01'),
  ('INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES ($1,$2,1,''09:00'',''10:30'')', '23P01'),
  ('INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES ($1,$2,1,''08:00'',''18:00'')', '23P01'),
  ('INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES ($1,$2,1,''10:30'',''11:30'')', '23P01'),
  ('INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES ($1,$4,1,''10:00'',''12:00'')', 'P0002'),
  ('INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES ($1,$3,1,''10:00'',''12:00'')', 'P0002'),
  ('INSERT INTO branch_closures (id,tenant_id,branch_id,closed_on) VALUES (gen_random_uuid(),$1,$2,''2026-12-01'')', '23505'),
  ('INSERT INTO branch_closures (id,tenant_id,branch_id,closed_on,reason) VALUES (gen_random_uuid(),$1,$2,''2026-12-02'',repeat(''x'',201))', '23514'),
  ('INSERT INTO branch_closures (id,tenant_id,branch_id,closed_on) VALUES (gen_random_uuid(),$1,$3,''2026-12-03'')', '23503'),
  ('INSERT INTO branch_booking_settings (tenant_id,branch_id,slot_step_minutes) VALUES ($1,$4,7)', '23514'),
  ('INSERT INTO branch_booking_settings (tenant_id,branch_id,max_advance_days) VALUES ($1,$4,0)', '23514'),
  ('INSERT INTO branch_booking_settings (tenant_id,branch_id,max_advance_days) VALUES ($1,$4,91)', '23514'),
  ('INSERT INTO branch_booking_settings (tenant_id,branch_id,min_lead_minutes) VALUES ($1,$4,-1)', '23514'),
  ('INSERT INTO branch_booking_settings (tenant_id,branch_id,min_lead_minutes) VALUES ($1,$4,10081)', '23514'),
  ('INSERT INTO branch_booking_settings (tenant_id,branch_id,min_lead_minutes,max_advance_days) VALUES ($1,$4,1440,1)', '23514'),
  ('INSERT INTO branch_booking_settings (tenant_id,branch_id,auto_approve) VALUES ($1,$4,true)', '23514'),
  ('UPDATE branch_booking_settings SET auto_approve = true WHERE branch_id = $2', '23514'),
  ('INSERT INTO branch_booking_settings (tenant_id,branch_id) VALUES ($1,$3)', '23503'),
  ('INSERT INTO branch_booking_settings (tenant_id,branch_id) VALUES ($1,$2)', '23505'),
  ('TRUNCATE branch_opening_hours, branch_closures, branch_booking_settings', '42501'),
  ('TRUNCATE branch_opening_hours', '42501'),
  ('TRUNCATE branch_closures', '42501'),
  ('TRUNCATE branch_booking_settings CASCADE', '42501')
 ) AS v(s, c) LOOP
  BEGIN
   IF stmt LIKE 'TRUNCATE %' THEN EXECUTE stmt; ELSE EXECUTE stmt USING a, ba, bb, ba2; END IF;
   RAISE EXCEPTION 'expected %: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, stmt; END IF;
  END;
 END LOOP;

 -- Accepted: boundary values of the settings (0, 1/90, 10080, 60).
 INSERT INTO branch_booking_settings (tenant_id,branch_id,min_lead_minutes,max_advance_days,slot_step_minutes) VALUES (a,ba2,0,1,60);
 UPDATE branch_booking_settings SET min_lead_minutes = 10080, max_advance_days = 90 WHERE branch_id = ba2;
 -- Adjacent ranges (10-12 then 12-14, 08-10) and other weekdays are allowed; an UPDATE that stays
 -- clear of the others too; an identical range of another branch is no overlap.
 INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES (a,ba,1,'12:00','14:00');
 INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES (a,ba,1,'08:00','10:00');
 INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES (a,ba,2,'10:00','12:00');
 INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES (a,ba,7,'00:00','23:59');
 INSERT INTO branch_opening_hours (tenant_id,branch_id,weekday,opens_at,closes_at) VALUES (a,ba2,1,'11:00','13:00');
 UPDATE branch_opening_hours SET closes_at = '11:30' WHERE branch_id = ba AND weekday = 1 AND opens_at = '10:00';
 UPDATE branch_opening_hours SET closes_at = '12:00' WHERE branch_id = ba AND weekday = 1 AND opens_at = '10:00';
 BEGIN
  UPDATE branch_opening_hours SET closes_at = '13:00' WHERE branch_id = ba AND weekday = 1 AND opens_at = '10:00';
  RAISE EXCEPTION 'expected 23P01 on an overlapping UPDATE';
 EXCEPTION WHEN sqlstate '23P01' THEN NULL; END;
 SELECT count(*) INTO n FROM branch_opening_hours WHERE branch_id = ba AND weekday = 1 AND closes_at <= '14:00';
 IF n <> 3 THEN RAISE EXCEPTION 'weekday 1 has % ranges, expected 3', n; END IF;
 -- Tenant B's identical range on its own branch was never an overlap for tenant A.
 SELECT count(*) INTO n FROM branch_opening_hours WHERE branch_id = bb;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant A sees % opening hours of tenant B', n; END IF;
 -- FORCE RLS: each tenant sees its own rows only, in every table.
 FOR r IN SELECT * FROM (VALUES
  ('branch_opening_hours', 6, 1), ('branch_closures', 1, 0), ('branch_booking_settings', 2, 1)
 ) AS v(t, na, nb) LOOP
  PERFORM set_config('app.tenant_id', a::text, true);
  EXECUTE format('SELECT count(*) FROM %I', r.t) INTO n;
  IF n <> r.na THEN RAISE EXCEPTION '%: % rows in A, expected %', r.t, n, r.na; END IF;
  PERFORM set_config('app.tenant_id', b::text, true);
  EXECUTE format('SELECT count(*) FROM %I', r.t) INTO n;
  IF n <> r.nb THEN RAISE EXCEPTION '%: % rows in B, expected %', r.t, n, r.nb; END IF;
 END LOOP;
END
$suite$;
ROLLBACK;
