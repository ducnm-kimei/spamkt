-- S5-02a: catalog, tenant isolation, and data constraints; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ta uuid := gen_random_uuid(); ta2 uuid := gen_random_uuid(); ta3 uuid := gen_random_uuid(); tb uuid := gen_random_uuid();
 segment uuid := gen_random_uuid();
 r record; got text; n int; actor text; priv text; stmt text; code text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('public.shift_templates'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,branch_id,name,status,version,created_at,updated_at',
   'name:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE',
   'no_truncate',
    'shift_templates_branch_fk,shift_templates_name_length,shift_templates_pkey,shift_templates_preset_key_value,shift_templates_status,shift_templates_tenant_id_id_branch_id_key,shift_templates_tenant_id_id_key,shift_templates_version_positive',
    6),
  ('public.shift_template_segments'::regclass, 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,template_id,branch_id,position,starts_local,ends_local,created_at,updated_at',
   NULL, 'no_overlap,no_truncate',
   'shift_template_segments_ends_before_midnight,shift_template_segments_ends_step,shift_template_segments_pkey,shift_template_segments_position_key,shift_template_segments_position_positive,shift_template_segments_range,shift_template_segments_starts_step,shift_template_segments_template_fk,shift_template_segments_tenant_id_id_key',
   4)
 ) AS v(tbl, acl, cols, colacl, triggers, constraints, indexes) LOOP
  SELECT count(*) INTO n FROM pg_class WHERE oid = r.tbl AND relrowsecurity AND relforcerowsecurity
   AND pg_get_userbyid(relowner) = 'spa_migrator';
  IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', r.tbl; END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = r.tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', r.tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = r.tbl AND x.grantee <> c.relowner) AS grants;
  IF got IS DISTINCT FROM r.acl THEN RAISE EXCEPTION '%: table ACL is %', r.tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = r.tbl AND attnum > 0 AND NOT attisdropped AND attnotnull;
  IF got IS DISTINCT FROM r.cols OR EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid = r.tbl AND attnum > 0 AND NOT attisdropped AND NOT attnotnull
     AND NOT (attrelid = 'public.shift_templates'::regclass AND attname = 'preset_key')) THEN
   RAISE EXCEPTION '%: NOT NULL columns are %', r.tbl, got;
  END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = r.tbl) AS grants;
  IF got IS DISTINCT FROM r.colacl THEN RAISE EXCEPTION '%: column ACL is %', r.tbl, got; END IF;
  FOREACH actor IN ARRAY ARRAY['spa_platform','spa_gateway','spa_relay'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege(actor, r.tbl, priv) OR (priv IN ('SELECT','INSERT','UPDATE','REFERENCES')
     AND has_any_column_privilege(actor, r.tbl, priv)) THEN
     RAISE EXCEPTION '%: % has %', r.tbl, actor, priv;
    END IF;
   END LOOP;
  END LOOP;
  SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") INTO got FROM pg_trigger
   WHERE tgrelid = r.tbl AND NOT tgisinternal AND tgenabled = 'O';
  IF got IS DISTINCT FROM r.triggers THEN RAISE EXCEPTION '%: enabled triggers are %', r.tbl, got; END IF;
  SELECT count(*) INTO n FROM pg_trigger WHERE tgrelid = r.tbl AND tgname = 'no_truncate'
   AND tgfoid = 'public.refuse_truncate()'::regprocedure AND tgtype = 34; -- BEFORE TRUNCATE, statement-level
  IF n <> 1 THEN RAISE EXCEPTION '%: no_truncate definition differs', r.tbl; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = r.tbl;
  IF got IS DISTINCT FROM r.constraints THEN RAISE EXCEPTION '%: constraints are %', r.tbl, got; END IF;
  SELECT count(*) INTO n FROM pg_index WHERE indrelid = r.tbl;
  IF n <> r.indexes THEN RAISE EXCEPTION '%: % indexes, expected %', r.tbl, n, r.indexes; END IF;
 END LOOP;

 SELECT pg_get_triggerdef(oid) INTO got FROM pg_trigger
  WHERE tgrelid = 'public.shift_template_segments'::regclass AND tgname = 'no_overlap'
   AND tgfoid = 'public.shift_template_segments_no_overlap()'::regprocedure;
 IF got IS NULL OR got NOT LIKE
  'CREATE TRIGGER no_overlap BEFORE INSERT OR UPDATE OF starts_local, ends_local ON public.shift_template_segments FOR EACH ROW EXECUTE FUNCTION %shift_template_segments_no_overlap()' THEN
  RAISE EXCEPTION 'no_overlap trigger is %', got;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.shift_template_segments_no_overlap()'::regprocedure
  AND NOT prosecdef AND proconfig = ARRAY['search_path=pg_catalog'] AND pg_get_userbyid(proowner) = 'spa_migrator'
  AND prorettype = 'trigger'::regtype AND proacl IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM aclexplode(proacl) x WHERE x.grantee <> proowner)) THEN
  RAISE EXCEPTION 'no_overlap function must be INVOKER with fixed search_path and owner-only EXECUTE';
 END IF;

 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO shift_templates (id,tenant_id,branch_id,name) VALUES (tb,b,bb,'Morning');
 INSERT INTO shift_template_segments (id,tenant_id,template_id,branch_id,position,starts_local,ends_local)
  VALUES (gen_random_uuid(),b,tb,bb,1,'08:00','12:00');
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch'), (ba2,a,'Other branch');

 -- Runtime-role behavior is tested with separate logins in migration.test.ts. The owner
 -- has no role memberships and is itself subject to FORCE RLS in this rolled-back suite.
 INSERT INTO shift_templates (id,tenant_id,branch_id,name) VALUES
  (ta,a,ba,'Morning'), (ta2,a,ba2,'Morning'), (ta3,a,ba,repeat('x',60));
 INSERT INTO shift_templates (id,tenant_id,branch_id,name,status) VALUES (gen_random_uuid(),a,ba,'MORNING','archived');
 IF NOT EXISTS (SELECT 1 FROM shift_templates WHERE id = ta AND status = 'active' AND version = 1) THEN
  RAISE EXCEPTION 'owner cannot read its own template or defaults differ';
 END IF;
 INSERT INTO shift_template_segments (id,tenant_id,template_id,branch_id,position,starts_local,ends_local) VALUES
  (segment,a,ta,ba,1,'08:00','12:00'), (gen_random_uuid(),a,ta,ba,2,'12:00','14:00'),
  (gen_random_uuid(),a,ta2,ba2,1,'08:00','12:00'), (gen_random_uuid(),a,ta3,ba,1,'08:00','12:00');
 IF NOT EXISTS (SELECT 1 FROM shift_template_segments WHERE id = segment) THEN
  RAISE EXCEPTION 'owner cannot read its own segment';
 END IF;
 IF EXISTS (SELECT 1 FROM shift_templates WHERE tenant_id = b)
  OR EXISTS (SELECT 1 FROM shift_template_segments WHERE tenant_id = b) THEN
  RAISE EXCEPTION 'tenant A sees data of tenant B';
 END IF;

 -- $1/$2: tenant A and its branch. $3/$4/$5: tenant B, its template, its branch.
 FOR stmt, code IN SELECT * FROM (VALUES
  ('INSERT INTO shift_templates (id,tenant_id,branch_id,name) VALUES (gen_random_uuid(),$1,$2,'''')', '23514'),
  ('INSERT INTO shift_templates (id,tenant_id,branch_id,name) VALUES (gen_random_uuid(),$1,$2,repeat(''x'',61))', '23514'),
  ('INSERT INTO shift_templates (id,tenant_id,branch_id,name,status) VALUES (gen_random_uuid(),$1,$2,''Other'',''x'')', '23514'),
  ('INSERT INTO shift_templates (id,tenant_id,branch_id,name,version) VALUES (gen_random_uuid(),$1,$2,''Other'',0)', '23514'),
  ('INSERT INTO shift_templates (id,tenant_id,branch_id,name) VALUES (gen_random_uuid(),$1,$2,''mORNING'')', '23505'),
  ('INSERT INTO shift_templates (id,tenant_id,branch_id,name) VALUES (gen_random_uuid(),$3,$5,''Other'')', '42501'),
  ('INSERT INTO shift_template_segments (id,tenant_id,template_id,branch_id,position,starts_local,ends_local) VALUES (gen_random_uuid(),$3,$4,$5,2,''14:00'',''15:00'')', '42501'),
  ('TRUNCATE shift_template_segments', '42501'),
   ('TRUNCATE shift_templates, shift_template_segments, shifts, time_off_requests, shift_swap_requests, time_off_request_history, shift_swap_request_history, staff_weekly_schedules', '42501')
 ) AS v(s,c) LOOP
  BEGIN
   IF stmt LIKE 'TRUNCATE %' THEN EXECUTE stmt; ELSE EXECUTE stmt USING a, ba, b, tb, bb; END IF;
   RAISE EXCEPTION 'expected %: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, stmt; END IF;
  END;
 END LOOP;

 -- Bad times do not intersect existing segments, so they reach their CHECKs.
 FOR r IN SELECT * FROM (VALUES
  (3, time '07:03', time '08:00', ba, '23514'),
  (3, time '07:00:01', time '08:00', ba, '23514'),
  (3, time '14:00', time '14:05:01', ba, '23514'),
  (3, time '14:00', time '14:03', ba, '23514'),
  (3, time '12:00', time '08:00', ba, '23514'),
  (3, time '14:00', time '14:00', ba, '23514'),
  (3, time '14:00', time '24:00', ba, '23514'),
  (0, time '14:00', time '15:00', ba, '23514'),
  (3, time '11:55', time '14:00', ba, '23P01'),
  (3, time '14:00', time '15:00', ba2, '23503'),
  (1, time '14:00', time '15:00', ba, '23505')
 ) AS v(pos, starts, ends, branch, expected) LOOP
  BEGIN
   INSERT INTO shift_template_segments (id,tenant_id,template_id,branch_id,position,starts_local,ends_local)
    VALUES (gen_random_uuid(),a,ta,r.branch,r.pos,r.starts,r.ends);
   RAISE EXCEPTION 'expected %: %', r.expected, r;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> r.expected THEN RAISE EXCEPTION 'expected %, got % (%): %', r.expected, SQLSTATE, SQLERRM, r; END IF;
  END;
 END LOOP;
END
$suite$;
ROLLBACK;
