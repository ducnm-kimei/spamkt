-- S3-03b, migration 0045: exact catalog and owner-side data contract; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 note uuid := gen_random_uuid(); noteb uuid := gen_random_uuid(); first_deleted timestamptz;
 cust uuid := gen_random_uuid(); custb uuid := gen_random_uuid();
 tag uuid := gen_random_uuid(); tagb uuid := gen_random_uuid(); field uuid := gen_random_uuid();
 tbl regclass; got text; expected text; n int; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.customer_tag_defs'::regclass,'public.customer_tags'::regclass,'public.customer_field_defs'::regclass,'public.customer_notes'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 FOREACH tbl IN ARRAY tables LOOP
  SELECT count(*) INTO n FROM pg_class
   WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
    AND pg_get_userbyid(relowner) = 'spa_migrator';
  IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', tbl; END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
    || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
  expected := CASE tbl WHEN 'public.customer_tag_defs'::regclass THEN 'spa_app:INSERT,spa_app:SELECT' WHEN 'public.customer_tags'::regclass THEN 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT' WHEN 'public.customer_field_defs'::regclass THEN 'spa_app:INSERT,spa_app:SELECT' WHEN 'public.customer_notes'::regclass THEN 'spa_app:SELECT' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;
  FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_relay', 'spa_gateway'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege(role, tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
     AND has_any_column_privilege(role, tbl, priv)) THEN
     RAISE EXCEPTION '%: % has %', tbl, role, priv;
    END IF;
   END LOOP;
  END LOOP;
  SELECT string_agg(t.tgname || ':' || p.oid::regprocedure::text, ',' ORDER BY t.tgname COLLATE "C")
   INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE t.tgrelid = tbl AND NOT t.tgisinternal;
  expected := CASE tbl WHEN 'public.customer_tag_defs'::regclass THEN 'no_truncate:refuse_truncate()' WHEN 'public.customer_tags'::regclass THEN 'no_truncate:refuse_truncate()' WHEN 'public.customer_field_defs'::regclass THEN 'definition_final:refuse_column_change(),no_truncate:refuse_truncate()' WHEN 'public.customer_notes'::regclass THEN 'body_final:refuse_column_change(),deleted_at_final:keep_once_set(),no_truncate:refuse_truncate()' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: triggers are %', tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
  expected := CASE tbl WHEN 'public.customer_tag_defs'::regclass THEN 'id,tenant_id,name,color,archived_at,created_at,updated_at' WHEN 'public.customer_tags'::regclass THEN 'tenant_id,customer_id,tag_id,created_by,created_at' WHEN 'public.customer_field_defs'::regclass THEN 'id,tenant_id,key,label,type,options,sort_order,archived_at,version,created_at,updated_at' WHEN 'public.customer_notes'::regclass THEN 'id,tenant_id,customer_id,author_user_id,body,deleted_at,created_at,updated_at' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: columns are %', tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
  expected := CASE tbl WHEN 'public.customer_tag_defs'::regclass THEN 'customer_tag_defs_color,customer_tag_defs_name_length,customer_tag_defs_pkey,customer_tag_defs_tenant_id_id_key' WHEN 'public.customer_tags'::regclass THEN 'customer_tags_created_by_fk,customer_tags_customer_fk,customer_tags_pkey,customer_tags_tag_fk' WHEN 'public.customer_field_defs'::regclass THEN 'customer_field_defs_key,customer_field_defs_key_format,customer_field_defs_label_length,customer_field_defs_options_array,customer_field_defs_options_match_type,customer_field_defs_pkey,customer_field_defs_tenant_id_id_key,customer_field_defs_type,customer_field_defs_version_positive' WHEN 'public.customer_notes'::regclass THEN 'customer_notes_author_fk,customer_notes_body_length,customer_notes_customer_fk,customer_notes_pkey,customer_notes_tenant_id_id_key' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: constraints are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END
     || ':' || acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
     FROM pg_attribute col, aclexplode(col.attacl) acl WHERE col.attrelid = tbl) grants;
  expected := CASE tbl WHEN 'public.customer_tag_defs'::regclass THEN 'archived_at:spa_app:UPDATE,color:spa_app:UPDATE,name:spa_app:UPDATE,updated_at:spa_app:UPDATE' WHEN 'public.customer_tags'::regclass THEN NULL WHEN 'public.customer_field_defs'::regclass THEN 'archived_at:spa_app:UPDATE,label:spa_app:UPDATE,options:spa_app:UPDATE,sort_order:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE' WHEN 'public.customer_notes'::regclass THEN 'author_user_id:spa_app:INSERT,body:spa_app:INSERT,customer_id:spa_app:INSERT,deleted_at:spa_app:UPDATE,id:spa_app:INSERT,tenant_id:spa_app:INSERT,updated_at:spa_app:UPDATE' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: column ACL is %', tbl, got; END IF;
 END LOOP;

 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
 FROM (SELECT c.relname || '.' || a.attname || ':' ||
   CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END || ':' ||
   acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid,
   aclexplode(a.attacl) acl WHERE c.oid = ANY(tables)) grants;
 IF got IS DISTINCT FROM 'customer_field_defs.archived_at:spa_app:UPDATE,customer_field_defs.label:spa_app:UPDATE,customer_field_defs.options:spa_app:UPDATE,customer_field_defs.sort_order:spa_app:UPDATE,customer_field_defs.updated_at:spa_app:UPDATE,customer_field_defs.version:spa_app:UPDATE,customer_notes.author_user_id:spa_app:INSERT,customer_notes.body:spa_app:INSERT,customer_notes.customer_id:spa_app:INSERT,customer_notes.deleted_at:spa_app:UPDATE,customer_notes.id:spa_app:INSERT,customer_notes.tenant_id:spa_app:INSERT,customer_notes.updated_at:spa_app:UPDATE,customer_tag_defs.archived_at:spa_app:UPDATE,customer_tag_defs.color:spa_app:UPDATE,customer_tag_defs.name:spa_app:UPDATE,customer_tag_defs.updated_at:spa_app:UPDATE'
 THEN RAISE EXCEPTION 'combined column ACL differs: %', got; END IF;

 got := pg_get_indexdef('public.customer_tag_defs_name_key'::regclass);
 IF got NOT LIKE 'CREATE UNIQUE INDEX %' OR got NOT LIKE '%(tenant_id, lower(name))' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.customer_tags_tag_idx'::regclass);
 IF got NOT LIKE 'CREATE INDEX %' OR got NOT LIKE '%(tenant_id, tag_id, customer_id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.customer_tags_created_by_idx'::regclass);
 IF got NOT LIKE 'CREATE INDEX %' OR got NOT LIKE '%(tenant_id, created_by)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.customer_notes_customer_recent_idx'::regclass);
 IF got NOT LIKE 'CREATE INDEX %' OR got NOT LIKE '%(tenant_id, customer_id, created_at DESC, id DESC)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.customer_notes_author_idx'::regclass);
 IF got NOT LIKE 'CREATE INDEX %' OR got NOT LIKE '%(tenant_id, author_user_id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (custb,b,bb,'manual');
 INSERT INTO customer_tag_defs (id,tenant_id,name,color) VALUES (tagb,b,'VIP','rose');
 INSERT INTO customer_tags (tenant_id,customer_id,tag_id,created_by) VALUES (b,custb,tagb,ub);
 INSERT INTO customer_field_defs (id,tenant_id,key,label,type) VALUES (gen_random_uuid(),b,'nickname','Nickname','text');
 INSERT INTO customer_notes (id,tenant_id,customer_id,author_user_id,body) VALUES (noteb,b,custb,ub,'Note');
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (cust,a,ba,'manual');
 INSERT INTO customer_tag_defs (id,tenant_id,name,color) VALUES (tag,a,'VIP','rose');
 INSERT INTO customer_tags (tenant_id,customer_id,tag_id,created_by) VALUES (a,cust,tag,ua);
 INSERT INTO customer_field_defs (id,tenant_id,key,label,type) VALUES (field,a,'nickname','Nickname','text');
 INSERT INTO customer_notes (id,tenant_id,customer_id,author_user_id,body) VALUES (note,a,cust,ua,'Note');
 BEGIN
  INSERT INTO customer_tag_defs (id,tenant_id,name,color) VALUES (gen_random_uuid(),a,'','rose');
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_tag_defs (id,tenant_id,name,color) VALUES (gen_random_uuid(),a,repeat('x',41),'rose');
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_tag_defs (id,tenant_id,name,color) VALUES (gen_random_uuid(),a,'Valid','red');
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_tag_defs (id,tenant_id,name,color) VALUES (gen_random_uuid(),a,'vip','rose');
  RAISE EXCEPTION 'expected 23505';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 BEGIN
  INSERT INTO customer_tags (tenant_id,customer_id,tag_id,created_by) VALUES (a,cust,tag,ua);
  RAISE EXCEPTION 'expected 23505';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 BEGIN
  INSERT INTO customer_tags (tenant_id,customer_id,tag_id,created_by) VALUES (a,cust,tagb,ua);
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO customer_tags (tenant_id,customer_id,tag_id,created_by) VALUES (a,custb,tag,ua);
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options) VALUES (gen_random_uuid(),a,'choices','Choices','select','["a","b"]');
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options,version) VALUES (gen_random_uuid(),a,'select_missing','Label','select',NULL,1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options,version) VALUES (gen_random_uuid(),a,'text_options','Label','text','[]',1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options,version) VALUES (gen_random_uuid(),a,'object_options','Label','select','{}',1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options,version) VALUES (gen_random_uuid(),a,'Bad-Key','Label','text',NULL,1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options,version) VALUES (gen_random_uuid(),a,'a','Label','text',NULL,1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options,version) VALUES (gen_random_uuid(),a,repeat('x',41),'Label','text',NULL,1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options,version) VALUES (gen_random_uuid(),a,'valid_key','Label','json',NULL,1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options,version) VALUES (gen_random_uuid(),a,'valid_key','','text',NULL,1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options,version) VALUES (gen_random_uuid(),a,'valid_key',repeat('x',61),'text',NULL,1);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type,options,version) VALUES (gen_random_uuid(),a,'valid_key','Label','text',NULL,0);
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_field_defs (id,tenant_id,key,label,type) VALUES (gen_random_uuid(),a,'nickname','Duplicate','text');
  RAISE EXCEPTION 'expected 23505';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 BEGIN
  UPDATE customer_field_defs SET key = 'new_key' WHERE id = field;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  UPDATE customer_field_defs SET type = 'number' WHERE id = field;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 UPDATE customer_field_defs SET label = 'Changed' WHERE id = field;
 BEGIN
  INSERT INTO customer_notes (id,tenant_id,customer_id,author_user_id,body) VALUES (gen_random_uuid(),a,cust,ua,'');
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_notes (id,tenant_id,customer_id,author_user_id,body) VALUES (gen_random_uuid(),a,cust,ua,repeat('x',4001));
  RAISE EXCEPTION 'expected 23514';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_notes (id,tenant_id,customer_id,author_user_id,body) VALUES (gen_random_uuid(),a,custb,ua,'Note');
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO customer_notes (id,tenant_id,customer_id,author_user_id,body) VALUES (gen_random_uuid(),a,cust,ub,'Note');
  RAISE EXCEPTION 'expected 23503';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  UPDATE customer_notes SET body = 'Changed' WHERE id = note;
  RAISE EXCEPTION 'expected 42501';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 UPDATE customer_notes SET deleted_at = now() WHERE id = note RETURNING deleted_at INTO first_deleted;
 UPDATE customer_notes SET deleted_at = now() + interval '1 day' WHERE id = note;
 IF (SELECT deleted_at FROM customer_notes WHERE id = note) IS DISTINCT FROM first_deleted THEN RAISE EXCEPTION 'keep_once_set lost first value'; END IF;
 FOREACH tbl IN ARRAY tables LOOP
  BEGIN
   IF tbl = 'public.customer_tag_defs'::regclass THEN TRUNCATE customer_tag_defs, customer_tags;
   ELSE EXECUTE format('TRUNCATE %s', tbl); END IF;
   RAISE EXCEPTION 'expected 42501';
  EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 END LOOP;
 PERFORM set_config('app.tenant_id', b::text, true);
 FOREACH tbl IN ARRAY tables LOOP
  EXECUTE format('SELECT count(*) FROM %s', tbl) INTO n;
  IF n <> 1 THEN RAISE EXCEPTION '%: FORCE RLS row count %', tbl,n; END IF;
 END LOOP;
END
$suite$;
ROLLBACK;
