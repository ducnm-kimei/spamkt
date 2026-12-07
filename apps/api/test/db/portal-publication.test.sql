-- S10-03a: exact publication catalog and owner-side constraints; spa_migrator, always rollback.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid(); sender_branch uuid := gen_random_uuid();
 sa uuid := gen_random_uuid(); sb uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 r record; col record; got text; expected text; n int; role text; priv text; stmt text; code text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('portal_settings', 'tenant_id,enabled,display_name,intro,primary_color,logo_key,cover_key,show_prices,sender_channel_account_id,visit_reminder_text,consent_text_version,terms_version,clinical_default_photos_visible,clinical_default_notes_visible,version,updated_by,created_at,updated_at',
   'portal_settings_consent_text_version_length,portal_settings_cover_key_prefix,portal_settings_display_name_length,portal_settings_intro_length,portal_settings_logo_key_prefix,portal_settings_pkey,portal_settings_primary_color_format,portal_settings_sender_fk,portal_settings_terms_version_length,portal_settings_updated_by_fk,portal_settings_visit_reminder_length'),
  ('portal_branches', 'tenant_id,branch_id,published,public_phone_e164,zalo_url,sort_order,version,updated_by,created_at,updated_at',
   'portal_branches_branch_fk,portal_branches_phone_e164_format,portal_branches_pkey,portal_branches_updated_by_fk,portal_branches_zalo_url_format'),
  ('portal_services', 'tenant_id,service_id,published,public_description,sort_order,version,updated_by,created_at,updated_at',
   'portal_services_pkey,portal_services_public_description_length,portal_services_service_fk,portal_services_updated_by_fk')
 ) AS v(tbl,cols,cons) LOOP
  IF NOT EXISTS (SELECT FROM pg_class WHERE oid = ('public.' || r.tbl)::regclass
   AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
   RAISE EXCEPTION '% owner/RLS differs',r.tbl;
  END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual,polrelid) || ':' || pg_get_expr(polwithcheck,polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = ('public.' || r.tbl)::regclass;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '% policy: %',r.tbl,got; END IF;
  SELECT string_agg(attname,',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = ('public.' || r.tbl)::regclass AND attnum > 0 AND NOT attisdropped;
  IF got IS DISTINCT FROM r.cols THEN RAISE EXCEPTION '% columns: %',r.tbl,got; END IF;
  IF EXISTS (SELECT FROM pg_class c, aclexplode(c.relacl) x
   WHERE c.oid = ('public.' || r.tbl)::regclass AND x.grantee <> c.relowner) THEN
   RAISE EXCEPTION '% has non-owner table grants',r.tbl;
  END IF;
  -- Exact column ACL, including absence of grant options and grants to any other role.
  SELECT string_agg(attname || ':' || pg_get_userbyid(x.grantee) || ':' || x.privilege_type ||
   CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY attname COLLATE "C", x.privilege_type COLLATE "C")
   INTO got FROM pg_attribute c, aclexplode(c.attacl) x WHERE c.attrelid = ('public.' || r.tbl)::regclass;
  SELECT string_agg(c || ':spa_app:' || p, ',' ORDER BY c COLLATE "C", p COLLATE "C") INTO expected
   FROM unnest(string_to_array(r.cols,',')) c CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE']) p
   WHERE p <> 'UPDATE' OR c NOT IN ('tenant_id','branch_id','service_id','created_at');
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% column ACL: % expected %',r.tbl,got,expected; END IF;
  FOR col IN SELECT unnest(string_to_array(r.cols,',')) AS name LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE'] LOOP
    IF has_column_privilege('spa_app',('public.' || r.tbl)::regclass,col.name,priv)
      IS DISTINCT FROM (priv <> 'UPDATE' OR col.name NOT IN ('tenant_id','branch_id','service_id','created_at')) THEN
     RAISE EXCEPTION '% column % privilege % differs',r.tbl,col.name,priv;
    END IF;
   END LOOP;
  END LOOP;
  FOREACH role IN ARRAY ARRAY['spa_platform','spa_gateway','spa_relay'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege(role,('public.' || r.tbl)::regclass,priv) OR
     (priv IN ('SELECT','INSERT','UPDATE','REFERENCES') AND has_any_column_privilege(role,('public.' || r.tbl)::regclass,priv)) THEN
     RAISE EXCEPTION '% has % on %',role,priv,r.tbl;
    END IF;
   END LOOP;
  END LOOP;
  SELECT string_agg(conname,',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint
   WHERE conrelid = ('public.' || r.tbl)::regclass;
  IF got IS DISTINCT FROM r.cons THEN RAISE EXCEPTION '% constraints: %',r.tbl,got; END IF;
  SELECT count(*) INTO n FROM pg_index WHERE indrelid = ('public.' || r.tbl)::regclass;
  IF n <> 1 THEN RAISE EXCEPTION '% index count %',r.tbl,n; END IF;
  SELECT string_agg(pg_get_triggerdef(oid),';') INTO got FROM pg_trigger
   WHERE tgrelid = ('public.' || r.tbl)::regclass AND NOT tgisinternal;
  IF got IS DISTINCT FROM format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate()',r.tbl) OR
    EXISTS (SELECT FROM pg_trigger WHERE tgrelid = ('public.' || r.tbl)::regclass AND NOT tgisinternal AND tgenabled <> 'O') THEN
   RAISE EXCEPTION '% triggers: %',r.tbl,got;
  END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('portal_settings','sender','sender_channel_account_id','channel_accounts'),
  ('portal_settings','updated_by','updated_by','users'),
  ('portal_branches','branch','branch_id','branches'),
  ('portal_branches','updated_by','updated_by','users'),
  ('portal_services','service','service_id','services'),
  ('portal_services','updated_by','updated_by','users')
 ) AS v(tbl,label,col,parent) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conrelid = ('public.' || r.tbl)::regclass AND conname = r.tbl || '_' || r.label || '_fk';
  expected := format('FOREIGN KEY (tenant_id, %I) REFERENCES %I(tenant_id, id) ON DELETE RESTRICT',r.col,r.parent);
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'FK differs: % expected %',got,expected; END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('portal_settings','PRIMARY KEY (tenant_id)'),
  ('portal_branches','PRIMARY KEY (tenant_id, branch_id)'),
  ('portal_services','PRIMARY KEY (tenant_id, service_id)')
 ) AS v(tbl,def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conrelid = ('public.' || r.tbl)::regclass AND conname = r.tbl || '_pkey';
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '% primary key: %',r.tbl,got; END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES (a,ua,ba,sa,ca),(b,ub,bb,sb,cb)) AS v(t,u,br,s,ch) LOOP
  PERFORM set_config('app.tenant_id',r.t::text,true);
  INSERT INTO tenants (id,tenant_id,name,slug) VALUES (r.t,r.t,'Portal','s-' || replace(r.t::text,'-',''));
  INSERT INTO users (id,tenant_id,full_name,email) VALUES (r.u,r.t,'Staff',r.u || '@example.test');
  INSERT INTO branches (id,tenant_id,name) VALUES (r.br,r.t,'Branch');
  INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (r.s,r.t,'Service',60);
  IF r.t = a THEN
   -- Keep the sender on a separate branch so portal_branches alone blocks deleting ba.
   INSERT INTO branches (id,tenant_id,name) VALUES (sender_branch,a,'Sender branch');
  END IF;
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,created_by)
   VALUES (r.ch,r.t,CASE WHEN r.t = a THEN sender_branch ELSE r.br END,'zalo_personal',r.u);
 END LOOP;
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO portal_settings (tenant_id,display_name,updated_by) VALUES (a,'Portal',ua);
 INSERT INTO portal_branches (tenant_id,branch_id,updated_by) VALUES (a,ba,ua);
 INSERT INTO portal_services (tenant_id,service_id,updated_by) VALUES (a,sa,ua);
 IF NOT EXISTS (SELECT FROM portal_settings WHERE tenant_id=a AND NOT enabled AND NOT show_prices
  AND primary_color='#b6457f' AND clinical_default_photos_visible AND NOT clinical_default_notes_visible
  AND version=1 AND created_at IS NOT NULL AND updated_at IS NOT NULL) OR
  NOT EXISTS (SELECT FROM portal_branches WHERE tenant_id=a AND NOT published AND sort_order=0 AND version=1) OR
  NOT EXISTS (SELECT FROM portal_services WHERE tenant_id=a AND NOT published AND sort_order=0 AND version=1) THEN
  RAISE EXCEPTION 'minimal defaults differ';
 END IF;
 -- Parameters: A, B, user A, user B, branch A, branch B, service A, service B, sender B.
 FOR stmt,code IN SELECT * FROM (VALUES
  ('UPDATE portal_branches SET branch_id=$6 WHERE tenant_id=$1','23503'),
  ('UPDATE portal_services SET service_id=$8 WHERE tenant_id=$1','23503'),
  ('UPDATE portal_settings SET sender_channel_account_id=$9 WHERE tenant_id=$1','23503'),
  ('UPDATE portal_settings SET updated_by=$4 WHERE tenant_id=$1','23503'),
  ('UPDATE portal_branches SET updated_by=$4 WHERE tenant_id=$1','23503'),
  ('UPDATE portal_services SET updated_by=$4 WHERE tenant_id=$1','23503'),
  ('INSERT INTO portal_settings (tenant_id,display_name,updated_by) VALUES ($2,''Other'',$4)','42501'),
  ('INSERT INTO portal_branches (tenant_id,branch_id,updated_by) VALUES ($2,$6,$4)','42501'),
  ('INSERT INTO portal_services (tenant_id,service_id,updated_by) VALUES ($2,$8,$4)','42501'),
  ('INSERT INTO portal_settings (tenant_id,display_name,updated_by) VALUES ($1,''Other'',$3)','23505'),
  ('INSERT INTO portal_branches (tenant_id,branch_id,updated_by) VALUES ($1,$5,$3)','23505'),
  ('INSERT INTO portal_services (tenant_id,service_id,updated_by) VALUES ($1,$7,$3)','23505'),
  ('UPDATE portal_settings SET primary_color=''#B6457F''','23514'),
  ('UPDATE portal_settings SET display_name=''''','23514'),
  ('UPDATE portal_settings SET display_name=repeat(''x'',81)','23514'),
  ('UPDATE portal_settings SET intro=repeat(''x'',1001)','23514'),
  ('UPDATE portal_settings SET visit_reminder_text=repeat(''x'',301)','23514'),
  ('UPDATE portal_settings SET consent_text_version=''''','23514'),
  ('UPDATE portal_settings SET consent_text_version=repeat(''x'',51)','23514'),
  ('UPDATE portal_settings SET terms_version=''''','23514'),
  ('UPDATE portal_settings SET terms_version=repeat(''x'',51)','23514'),
  ('UPDATE portal_services SET public_description=repeat(''x'',1001)','23514'),
  ('UPDATE portal_settings SET logo_key=''tenants/'' || $2::text || ''/portal/00000000-0000-0000-0000-000000000000.png''','23514'),
  ('UPDATE portal_settings SET cover_key=''tenants/'' || $2::text || ''/portal/00000000-0000-0000-0000-000000000000.png''','23514'),
  ('UPDATE portal_settings SET logo_key=''tenants/'' || $1::text || ''/portal/00000000-0000-0000-0000-000000000000.svg''','23514'),
  ('UPDATE portal_settings SET cover_key=''tenants/'' || $1::text || ''/portal/00000000-0000-0000-0000-000000000000.svg''','23514'),
  ('UPDATE portal_settings SET logo_key=''tenants/'' || $1::text || ''/portal/../00000000-0000-0000-0000-000000000000.png''','23514'),
  ('UPDATE portal_settings SET cover_key=''tenants/'' || $1::text || ''/portal/../00000000-0000-0000-0000-000000000000.png''','23514'),
  ('UPDATE portal_branches SET public_phone_e164=''0901234567''','23514'),
  ('UPDATE portal_branches SET zalo_url=''http://zalo.me/x''','23514'),
  ('UPDATE portal_branches SET zalo_url=''https://zalo.me.evil.test/x''','23514'),
  ('UPDATE portal_branches SET zalo_url=''https://zalo.me/''','23514'),
  ('UPDATE portal_branches SET zalo_url=''https://zalo.me/a b''','23514'),
  ('UPDATE portal_branches SET zalo_url=''https://zalo.me/'' || repeat(''x'',185)','23514'),
  ('DELETE FROM branches WHERE id=$5','23503'),
  ('DELETE FROM services WHERE id=$7','23503'),
  ('TRUNCATE portal_settings,portal_branches,portal_services','42501')
 ) AS v(s,c) LOOP
  BEGIN
   EXECUTE stmt USING a,b,ua,ub,ba,bb,sa,sb,cb;
   RAISE EXCEPTION 'expected %: %',code,stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %',code,SQLSTATE,SQLERRM,stmt; END IF;
  END;
 END LOOP;
 UPDATE portal_settings SET display_name=repeat('x',80),intro=repeat('x',1000),visit_reminder_text=repeat('x',300),
  consent_text_version=repeat('x',50),terms_version=repeat('x',50),sender_channel_account_id=ca,
  logo_key='tenants/' || a || '/portal/' || gen_random_uuid() || '.png',
  cover_key='tenants/' || a || '/portal/' || gen_random_uuid() || '.webp';
 UPDATE portal_branches SET public_phone_e164='+84901234567',zalo_url='https://zalo.me/0901234567';
 UPDATE portal_services SET public_description=repeat('x',1000);
 PERFORM set_config('app.tenant_id',b::text,true);
 FOR r IN SELECT unnest(ARRAY['portal_settings','portal_branches','portal_services']) AS tbl LOOP
  EXECUTE format('SELECT count(*) FROM %I WHERE tenant_id=$1',r.tbl) INTO n USING a;
  IF n <> 0 THEN RAISE EXCEPTION 'B reads A: %',r.tbl; END IF;
  EXECUTE format('UPDATE %I SET version=2 WHERE tenant_id=$1',r.tbl) USING a;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'B updates A: %',r.tbl; END IF;
 END LOOP;
 PERFORM set_config('app.tenant_id','',true);
 FOR r IN SELECT unnest(ARRAY['portal_settings','portal_branches','portal_services']) AS tbl LOOP
  BEGIN
   EXECUTE format('SELECT count(*) FROM %I',r.tbl);
   RAISE EXCEPTION 'expected missing tenant failure: %',r.tbl;
  EXCEPTION WHEN invalid_text_representation THEN NULL; END;
 END LOOP;
END
$suite$;
ROLLBACK;
