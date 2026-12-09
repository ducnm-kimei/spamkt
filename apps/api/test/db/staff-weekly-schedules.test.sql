-- S16-04a, migration 0089: C1 preset templates and C2 weekly defaults under forced tenant RLS.
-- Catalog, grants, default frame, idempotence and negative cases; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 a1 uuid := gen_random_uuid(); a2 uuid := gen_random_uuid(); a4 uuid := gen_random_uuid();
 u0 uuid := gen_random_uuid(); u1 uuid := gen_random_uuid(); u2 uuid := gen_random_uuid();
 u3 uuid := gen_random_uuid(); u4 uuid := gen_random_uuid(); u5 uuid := gen_random_uuid(); role_a uuid := gen_random_uuid();
 tpl uuid; other_tpl uuid := gen_random_uuid();
 r record; got text; n int; actor text; priv text; stmt text; code text; cname text; fp text; fp2 text;
 tbl constant regclass := 'public.staff_weekly_schedules'::regclass;
 fn constant regprocedure := 'public.staff_weekly_schedule_apply(uuid, uuid)'::regprocedure;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 snap constant text := $q$SELECT md5(concat_ws('|',
  (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.id) FROM staff_weekly_schedules x),
  (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.id) FROM shift_templates x),
  (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.id) FROM shift_template_segments x),
  (SELECT string_agg(row_to_json(x)::text, ',' ORDER BY x.branch_id, x.weekday) FROM branch_opening_hours x)))$q$;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- ===== Catalog: table, policy, exact grants and immutable keys.
 SELECT count(*) INTO n FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator';
 IF n <> 1 THEN RAISE EXCEPTION 'staff_weekly_schedules: owner or ENABLE/FORCE RLS differs'; END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
  polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
  INTO got FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION 'weekly policies are %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) AS grants;
 IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN RAISE EXCEPTION 'weekly table ACL is %', got; END IF;
 SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
  WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped AND attnotnull;
 IF got IS DISTINCT FROM 'id,tenant_id,branch_id,user_id,weekday,version,created_at,updated_at' THEN
  RAISE EXCEPTION 'weekly NOT NULL columns are %', got;
 END IF;
 SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
  WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped AND NOT attnotnull;
 IF got IS DISTINCT FROM 'template_id' THEN RAISE EXCEPTION 'weekly nullable columns are %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = tbl) AS grants;
 IF got IS DISTINCT FROM 'template_id:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE' THEN
  RAISE EXCEPTION 'weekly column ACL is %', got;
 END IF;
 FOREACH actor IN ARRAY ARRAY['spa_platform','spa_gateway','spa_relay'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   IF has_table_privilege(actor, tbl, priv) OR (priv IN ('SELECT','INSERT','UPDATE','REFERENCES')
    AND has_any_column_privilege(actor, tbl, priv)) THEN
    RAISE EXCEPTION 'weekly: % has %', actor, priv;
   END IF;
  END LOOP;
 END LOOP;
 SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") INTO got FROM pg_trigger
  WHERE tgrelid = tbl AND NOT tgisinternal AND tgenabled = 'O';
 IF got IS DISTINCT FROM 'no_truncate' THEN RAISE EXCEPTION 'weekly triggers are %', got; END IF;
 SELECT count(*) INTO n FROM pg_trigger WHERE tgrelid = tbl AND tgname = 'no_truncate'
  AND tgfoid = 'public.refuse_truncate()'::regprocedure AND tgtype = 34;
 IF n <> 1 THEN RAISE EXCEPTION 'weekly no_truncate definition differs'; END IF;
 SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
 IF got IS DISTINCT FROM 'staff_weekly_schedules_branch_fk,staff_weekly_schedules_day_key,staff_weekly_schedules_pkey,staff_weekly_schedules_template_fk,staff_weekly_schedules_tenant_id_id_key,staff_weekly_schedules_user_fk,staff_weekly_schedules_version_positive,staff_weekly_schedules_weekday' THEN
  RAISE EXCEPTION 'weekly constraints are %', got;
 END IF;
 SELECT count(*) INTO n FROM pg_index WHERE indrelid = tbl;
 IF n <> 5 THEN RAISE EXCEPTION 'weekly has % indexes, expected 5', n; END IF;
 got := pg_get_indexdef('public.staff_weekly_schedules_user_idx'::regclass);
 IF got NOT LIKE '%USING btree (tenant_id, user_id)' THEN RAISE EXCEPTION 'weekly user index is %', got; END IF;
 got := pg_get_indexdef('public.staff_weekly_schedules_template_idx'::regclass);
 IF got NOT LIKE '%USING btree (tenant_id, template_id, branch_id) WHERE (template_id IS NOT NULL)' THEN
  RAISE EXCEPTION 'weekly template index is %', got;
 END IF;

 -- ===== Catalog: one INVOKER function with only spa_app EXECUTE.
 SELECT count(*) INTO n FROM pg_proc WHERE proname = 'staff_weekly_schedule_apply'
  AND pronamespace = 'public'::regnamespace;
 IF n <> 1 THEN RAISE EXCEPTION 'staff_weekly_schedule_apply: % overloads', n; END IF;
 SELECT count(*) INTO n FROM pg_proc WHERE oid = fn AND NOT prosecdef
  AND pg_get_userbyid(proowner) = 'spa_migrator' AND prorettype = 'integer'::regtype
  AND proconfig = ARRAY['search_path=pg_catalog, pg_temp'] AND proacl IS NOT NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'weekly function: security, owner, config or ACL differs'; END IF;
 SELECT string_agg(CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',')
  INTO got FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = fn AND x.grantee <> p.proowner;
 IF got IS DISTINCT FROM 'spa_app:EXECUTE' THEN RAISE EXCEPTION 'weekly function ACL is %', got; END IF;
 IF NOT has_function_privilege('spa_app', fn, 'EXECUTE') THEN RAISE EXCEPTION 'spa_app lacks weekly EXECUTE'; END IF;
 FOREACH actor IN ARRAY ARRAY['spa_platform','spa_gateway','spa_relay'] LOOP
  IF has_function_privilege(actor, fn, 'EXECUTE') THEN RAISE EXCEPTION '% has weekly EXECUTE', actor; END IF;
 END LOOP;

 -- ===== Catalog: preset_key is insertable, never updatable, and unique even when archived.
 SELECT format_type(atttypid, atttypmod) || ':' || attnotnull::text INTO got FROM pg_attribute
  WHERE attrelid = 'public.shift_templates'::regclass AND attname = 'preset_key' AND NOT attisdropped;
 IF got IS DISTINCT FROM 'text:false' THEN RAISE EXCEPTION 'preset_key column is %', got; END IF;
 IF has_column_privilege('spa_app', 'public.shift_templates', 'preset_key', 'UPDATE')
  OR NOT has_column_privilege('spa_app', 'public.shift_templates', 'preset_key', 'INSERT') THEN
  RAISE EXCEPTION 'preset_key INSERT/UPDATE grants differ';
 END IF;
 SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
  WHERE conname = 'shift_templates_preset_key_value' AND conrelid = 'public.shift_templates'::regclass;
 IF got IS DISTINCT FROM 'CHECK ((preset_key = ANY (ARRAY[''full_day''::text, ''morning''::text, ''afternoon''::text])))' THEN
  RAISE EXCEPTION 'preset_key CHECK is %', got;
 END IF;
 got := pg_get_indexdef('public.shift_templates_preset_key'::regclass);
 IF got NOT LIKE 'CREATE UNIQUE INDEX %'
  OR got NOT LIKE '%USING btree (tenant_id, branch_id, preset_key) WHERE (preset_key IS NOT NULL)' THEN
  RAISE EXCEPTION 'preset_key index is %', got;
 END IF;

 -- ===== Fixtures: u0 is chain-wide, u1 belongs only to A2, u3 has no role.
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (a1,a,'Branch 1'), (a2,a,'Branch 2');
 INSERT INTO branches (id,tenant_id,name,status,archived_at) VALUES (a4,a,'Branch 4','archived',now());
 INSERT INTO roles (id,tenant_id,name) VALUES (role_a,a,'Staff');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES
  (u0,a,'Chain staff','chain@spa.vn'), (u1,a,'A2 staff','a2@spa.vn'), (u3,a,'No role','none@spa.vn');
 INSERT INTO users (id,tenant_id,full_name,email,status,disabled_at) VALUES (u5,a,'Disabled chain staff','off@spa.vn','disabled',now());
 INSERT INTO user_branch_roles (id,tenant_id,user_id,branch_id,role_id) VALUES
  (gen_random_uuid(),a,u0,NULL,role_a), (gen_random_uuid(),a,u1,a2,role_a), (gen_random_uuid(),a,u5,NULL,role_a);
 PERFORM public.branch_booking_defaults_apply(a1, true);
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (u2,a,'Later staff','later@spa.vn');
 INSERT INTO user_branch_roles (id,tenant_id,user_id,branch_id,role_id) VALUES (gen_random_uuid(),a,u2,a1,role_a);

 -- C1: exactly three active templates, one segment each, with v7 ids.
 SELECT count(*) INTO n FROM shift_templates WHERE branch_id = a1;
 IF n <> 3 THEN RAISE EXCEPTION 'A1 has % templates', n; END IF;
 SELECT string_agg(concat_ws(':', st.preset_key, st.name, sg.starts_local || '-' || sg.ends_local,
   sg.position, substring(st.id::text, 15, 1), substring(sg.id::text, 15, 1)), ',' ORDER BY st.preset_key)
  INTO got FROM shift_templates st JOIN shift_template_segments sg ON sg.template_id = st.id
  WHERE st.branch_id = a1;
 IF got IS DISTINCT FROM 'afternoon:Ca chiều:14:00:00-20:00:00:1:7:7,full_day:Cả ngày:08:00:00-20:00:00:1:7:7,morning:Ca sáng:08:00:00-14:00:00:1:7:7' THEN
  RAISE EXCEPTION 'A1 presets are %', got;
 END IF;
 IF EXISTS (SELECT 1 FROM shift_templates WHERE branch_id = a1 AND (status <> 'active' OR version <> 1)) THEN
  RAISE EXCEPTION 'A1 preset defaults differ';
 END IF;
 SELECT id INTO tpl FROM shift_templates WHERE branch_id = a1 AND preset_key = 'full_day';
 SELECT count(*) INTO n FROM staff_weekly_schedules WHERE branch_id = a1 AND user_id = u0;
 IF n <> 7 OR EXISTS (SELECT 1 FROM staff_weekly_schedules WHERE branch_id = a1 AND user_id = u0
  AND (template_id IS DISTINCT FROM tpl OR version <> 1 OR substring(id::text, 15, 1) <> '7'
   OR created_at <> now() OR updated_at <> now())) THEN
  RAISE EXCEPTION 'A1 chain-wide staff defaults differ (% rows)', n;
 END IF;
 IF EXISTS (SELECT 1 FROM staff_weekly_schedules WHERE branch_id = a1 AND user_id IN (u1, u2, u3, u5)) THEN
  RAISE EXCEPTION 'defaults added staff without a role or a disabled user at A1 when the frame was applied';
 END IF;

 BEGIN
  PERFORM public.staff_weekly_schedule_apply(a1, u3);
  RAISE EXCEPTION 'expected P0002 for a user without a role';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> 'P0002' OR SQLERRM <> 'STAFF_WEEKLY_ROLE_UNKNOWN' THEN
   RAISE EXCEPTION 'no role: got % (%)', SQLSTATE, SQLERRM;
  END IF;
 END;

 -- C2: closed Sunday becomes a day off; an explicit day off survives repeated calls.
 DELETE FROM branch_opening_hours WHERE branch_id = a1 AND weekday = 7;
 n := public.staff_weekly_schedule_apply(a1, u2);
 IF n <> 7 THEN RAISE EXCEPTION 'expected 7 inserted rows, got %', n; END IF;
 SELECT count(*) INTO n FROM staff_weekly_schedules WHERE branch_id = a1 AND user_id = u2;
 IF n <> 7 OR EXISTS (SELECT 1 FROM staff_weekly_schedules WHERE branch_id = a1 AND user_id = u2
  AND template_id IS DISTINCT FROM CASE WHEN weekday <> 7 THEN tpl END) THEN
  RAISE EXCEPTION 'A1 new staff weekly days differ';
 END IF;
 UPDATE staff_weekly_schedules SET template_id = NULL WHERE branch_id = a1 AND user_id = u2 AND weekday = 1;
 EXECUTE snap INTO fp;
 n := public.staff_weekly_schedule_apply(a1, u2);
 IF n <> 0 THEN RAISE EXCEPTION 'second apply inserted % rows', n; END IF;
 EXECUTE snap INTO fp2;
 IF fp IS DISTINCT FROM fp2 THEN RAISE EXCEPTION 'second apply changed existing weekly days'; END IF;
 IF NOT EXISTS (SELECT 1 FROM staff_weekly_schedules WHERE branch_id = a1 AND user_id = u2
  AND weekday = 1 AND template_id IS NULL) THEN RAISE EXCEPTION 'explicit day off was overwritten'; END IF;

 n := public.staff_weekly_schedule_apply(a2, u1);
 IF n <> 0 OR EXISTS (SELECT 1 FROM staff_weekly_schedules WHERE branch_id = a2) THEN
  RAISE EXCEPTION 'branch without full_day got weekly defaults';
 END IF;
 UPDATE shift_templates SET status = 'archived' WHERE id = tpl;
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (u4,a,'Archived preset staff','archived@spa.vn');
 INSERT INTO user_branch_roles (id,tenant_id,user_id,branch_id,role_id) VALUES (gen_random_uuid(),a,u4,a1,role_a);
 n := public.staff_weekly_schedule_apply(a1, u4);
 IF n <> 0 OR EXISTS (SELECT 1 FROM staff_weekly_schedules WHERE user_id = u4) THEN
  RAISE EXCEPTION 'archived full_day created weekly defaults';
 END IF;
 BEGIN
  PERFORM public.staff_weekly_schedule_apply(a4, u0);
  RAISE EXCEPTION 'expected P0002 for an archived branch';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> 'P0002' OR SQLERRM <> 'STAFF_WEEKLY_BRANCH_UNKNOWN' THEN
   RAISE EXCEPTION 'archived branch: got % (%)', SQLSTATE, SQLERRM;
  END IF;
 END;
 PERFORM set_config('app.tenant_id', '', true);
 BEGIN
  PERFORM public.staff_weekly_schedule_apply(a1, u0);
  RAISE EXCEPTION 'expected 42501 without a tenant context';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> '42501' OR SQLERRM <> 'STAFF_WEEKLY_CONTEXT_MISSING' THEN
   RAISE EXCEPTION 'empty context: got % (%)', SQLSTATE, SQLERRM;
  END IF;
 END;

 -- A foreign branch is unknown under RLS; neither tenant is changed.
 PERFORM set_config('app.tenant_id', a::text, true);
 EXECUTE snap INTO fp;
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 BEGIN
  PERFORM public.staff_weekly_schedule_apply(a1, u0);
  RAISE EXCEPTION 'expected P0002 for a branch of another tenant';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> 'P0002' OR SQLERRM <> 'STAFF_WEEKLY_BRANCH_UNKNOWN' THEN
   RAISE EXCEPTION 'foreign branch: got % (%)', SQLSTATE, SQLERRM;
  END IF;
 END;
 FOR r IN SELECT unnest(ARRAY['staff_weekly_schedules','shift_templates','shift_template_segments']) AS t LOOP
  EXECUTE format('SELECT count(*) FROM %I', r.t) INTO n;
  IF n <> 0 THEN RAISE EXCEPTION 'tenant B: % rows in %', n, r.t; END IF;
 END LOOP;
 PERFORM set_config('app.tenant_id', a::text, true);
 EXECUTE snap INTO fp2;
 IF fp IS DISTINCT FROM fp2 THEN RAISE EXCEPTION 'tenant A changed by the call under B'; END IF;

 -- Rows survive role removal; the weekly schedule does not grant membership or availability.
 DELETE FROM user_branch_roles WHERE user_id = u2;
 SELECT count(*) INTO n FROM staff_weekly_schedules WHERE user_id = u2;
 IF n <> 7 THEN RAISE EXCEPTION 'weekly rows were removed with the role'; END IF;

 -- Constraints and FORCE RLS (the owner has no role memberships).
 -- Restore the preset so the duplicate case also checks a second active full_day.
 UPDATE shift_templates SET status = 'active' WHERE id = tpl;
 INSERT INTO shift_templates (id,tenant_id,branch_id,name) VALUES (other_tpl,a,a2,'Other branch template');
 FOR stmt, code, cname IN SELECT * FROM (VALUES
  ('INSERT INTO staff_weekly_schedules (id,tenant_id,branch_id,user_id,weekday) VALUES (gen_random_uuid(),$1,$2,$3,0)', '23514', 'staff_weekly_schedules_weekday'),
  ('INSERT INTO staff_weekly_schedules (id,tenant_id,branch_id,user_id,weekday) VALUES (gen_random_uuid(),$1,$2,$3,8)', '23514', 'staff_weekly_schedules_weekday'),
  ('INSERT INTO staff_weekly_schedules (id,tenant_id,branch_id,user_id,weekday,version) VALUES (gen_random_uuid(),$1,$2,$6,1,0)', '23514', 'staff_weekly_schedules_version_positive'),
  ('INSERT INTO staff_weekly_schedules (id,tenant_id,branch_id,user_id,weekday) VALUES (gen_random_uuid(),$1,$2,$3,1)', '23505', 'staff_weekly_schedules_day_key'),
  ('UPDATE staff_weekly_schedules SET template_id = $4 WHERE tenant_id = $1 AND branch_id = $2 AND user_id = $3 AND weekday = 1', '23503', 'staff_weekly_schedules_template_fk'),
  ('INSERT INTO staff_weekly_schedules (id,tenant_id,branch_id,user_id,weekday) VALUES (gen_random_uuid(),$5,$2,$3,1)', '42501', NULL),
  ('TRUNCATE staff_weekly_schedules', '42501', NULL),
  ('INSERT INTO shift_templates (id,tenant_id,branch_id,name,preset_key) VALUES (gen_random_uuid(),$1,$2,''Bad preset'',''x'')', '23514', 'shift_templates_preset_key_value'),
  ('INSERT INTO shift_templates (id,tenant_id,branch_id,name,preset_key) VALUES (gen_random_uuid(),$1,$2,''Duplicate preset'',''full_day'')', '23505', 'shift_templates_preset_key')
 ) AS v(s,c,k) LOOP
  BEGIN
   IF stmt LIKE 'TRUNCATE %' THEN EXECUTE stmt; ELSE EXECUTE stmt USING a, a1, u0, other_tpl, b, u3; END IF;
   RAISE EXCEPTION 'expected %: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code OR (cname IS NOT NULL AND got IS DISTINCT FROM cname) THEN
    RAISE EXCEPTION 'expected % on %, got % on % (%): %', code, cname, SQLSTATE, got, SQLERRM, stmt;
   END IF;
  END;
 END LOOP;
END
$suite$;
ROLLBACK;
