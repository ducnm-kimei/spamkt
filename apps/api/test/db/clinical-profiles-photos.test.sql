-- S3-04b, migration 0047: exact catalog and owner-side data contract; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 c1 uuid := gen_random_uuid(); c2 uuid := gen_random_uuid();
 cb1 uuid := gen_random_uuid(); cb2 uuid := gen_random_uuid();
 p1 uuid := gen_random_uuid(); p2 uuid := gen_random_uuid();
 photo uuid := gen_random_uuid();
 env constant bytea := decode(repeat('ab', 40), 'hex');
 short_env constant bytea := decode(repeat('ab', 32), 'hex');
 long_env constant bytea := decode(repeat('ab', 16417), 'hex');
 key_a text; dup_key text; prefix text; col text;
 tbl regclass; got text; expected text; n int; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.customer_clinical_profiles'::regclass,'public.customer_clinical_photos'::regclass];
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
  expected := CASE tbl WHEN 'public.customer_clinical_profiles'::regclass THEN 'spa_app:SELECT' ELSE 'spa_app:DELETE,spa_app:SELECT' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;
  IF has_table_privilege('spa_app', tbl, 'TRUNCATE') OR has_table_privilege('spa_app', tbl, 'UPDATE')
   THEN RAISE EXCEPTION '%: spa_app has table TRUNCATE or UPDATE', tbl; END IF;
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
  expected := CASE tbl WHEN 'public.customer_clinical_profiles'::regclass THEN 'consent_guard:clinical_consent_guard(),no_truncate:refuse_truncate()' ELSE 'appointment_guard:clinical_appointment_guard(),consent_guard:clinical_consent_guard(),no_truncate:refuse_truncate()' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: triggers are %', tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
  expected := CASE tbl WHEN 'public.customer_clinical_profiles'::regclass THEN 'id,tenant_id,customer_id,skin_condition_enc,allergies_enc,contraindications_enc,key_version,version,updated_by,created_at,updated_at' ELSE 'id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,taken_on,uploaded_by,created_at,appointment_id' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: columns are %', tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
  expected := CASE tbl WHEN 'public.customer_clinical_profiles'::regclass THEN 'customer_clinical_profiles_allergies_envelope,customer_clinical_profiles_contraindications_envelope,customer_clinical_profiles_customer_fk,customer_clinical_profiles_customer_key,customer_clinical_profiles_key_version_positive,customer_clinical_profiles_pkey,customer_clinical_profiles_skin_condition_envelope,customer_clinical_profiles_tenant_id_id_key,customer_clinical_profiles_updated_by_fk,customer_clinical_profiles_version_positive' ELSE 'customer_clinical_photos_appointment_fk,customer_clinical_photos_customer_fk,customer_clinical_photos_kind,customer_clinical_photos_mime_type,customer_clinical_photos_pkey,customer_clinical_photos_size,customer_clinical_photos_storage_key,customer_clinical_photos_storage_key_prefix,customer_clinical_photos_tenant_id_id_key,customer_clinical_photos_uploaded_by_fk' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: constraints are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END
     || ':' || acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
     FROM pg_attribute col, aclexplode(col.attacl) acl WHERE col.attrelid = tbl) grants;
  expected := CASE tbl WHEN 'public.customer_clinical_profiles'::regclass THEN 'allergies_enc:spa_app:INSERT,allergies_enc:spa_app:UPDATE,contraindications_enc:spa_app:INSERT,contraindications_enc:spa_app:UPDATE,customer_id:spa_app:INSERT,id:spa_app:INSERT,key_version:spa_app:INSERT,key_version:spa_app:UPDATE,skin_condition_enc:spa_app:INSERT,skin_condition_enc:spa_app:UPDATE,tenant_id:spa_app:INSERT,updated_at:spa_app:UPDATE,updated_by:spa_app:INSERT,updated_by:spa_app:UPDATE,version:spa_app:UPDATE' ELSE 'appointment_id:spa_app:INSERT,customer_id:spa_app:INSERT,id:spa_app:INSERT,kind:spa_app:INSERT,mime_type:spa_app:INSERT,size_bytes:spa_app:INSERT,storage_key:spa_app:INSERT,taken_on:spa_app:INSERT,tenant_id:spa_app:INSERT,uploaded_by:spa_app:INSERT' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: column ACL is %', tbl, got; END IF;
 END LOOP;
 IF has_table_privilege('spa_app', 'public.customer_clinical_profiles', 'DELETE')
  OR has_any_column_privilege('spa_app', 'public.customer_clinical_photos', 'UPDATE')
 THEN RAISE EXCEPTION 'spa_app can DELETE profiles or UPDATE photos'; END IF;

 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
 FROM (SELECT c.relname || '.' || a.attname || ':' ||
   CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END || ':' ||
   acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid,
   aclexplode(a.attacl) acl WHERE c.oid = ANY(tables)) grants;
 IF got IS DISTINCT FROM 'customer_clinical_photos.appointment_id:spa_app:INSERT,customer_clinical_photos.customer_id:spa_app:INSERT,customer_clinical_photos.id:spa_app:INSERT,customer_clinical_photos.kind:spa_app:INSERT,customer_clinical_photos.mime_type:spa_app:INSERT,customer_clinical_photos.size_bytes:spa_app:INSERT,customer_clinical_photos.storage_key:spa_app:INSERT,customer_clinical_photos.taken_on:spa_app:INSERT,customer_clinical_photos.tenant_id:spa_app:INSERT,customer_clinical_photos.uploaded_by:spa_app:INSERT,customer_clinical_profiles.allergies_enc:spa_app:INSERT,customer_clinical_profiles.allergies_enc:spa_app:UPDATE,customer_clinical_profiles.contraindications_enc:spa_app:INSERT,customer_clinical_profiles.contraindications_enc:spa_app:UPDATE,customer_clinical_profiles.customer_id:spa_app:INSERT,customer_clinical_profiles.id:spa_app:INSERT,customer_clinical_profiles.key_version:spa_app:INSERT,customer_clinical_profiles.key_version:spa_app:UPDATE,customer_clinical_profiles.skin_condition_enc:spa_app:INSERT,customer_clinical_profiles.skin_condition_enc:spa_app:UPDATE,customer_clinical_profiles.tenant_id:spa_app:INSERT,customer_clinical_profiles.updated_at:spa_app:UPDATE,customer_clinical_profiles.updated_by:spa_app:INSERT,customer_clinical_profiles.updated_by:spa_app:UPDATE,customer_clinical_profiles.version:spa_app:UPDATE'
 THEN RAISE EXCEPTION 'combined column ACL differs: %', got; END IF;

 FOREACH col IN ARRAY ARRAY['skin_condition_enc', 'allergies_enc', 'contraindications_enc'] LOOP
  IF (SELECT atttypid FROM pg_attribute WHERE attrelid = 'customer_clinical_profiles'::regclass AND attname = col) <> 'bytea'::regtype
  THEN RAISE EXCEPTION '%: type is not bytea', col; END IF;
 END LOOP;
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = ANY(tables) AND attname LIKE '%url%')
 THEN RAISE EXCEPTION 'clinical tables must not store URLs'; END IF;
 got := pg_get_indexdef('public.customer_clinical_profiles_updated_by_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX customer_clinical_profiles_updated_by_idx ON public.customer_clinical_profiles USING btree (tenant_id, updated_by)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.customer_clinical_photos_customer_recent_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX customer_clinical_photos_customer_recent_idx ON public.customer_clinical_photos USING btree (tenant_id, customer_id, created_at DESC, id DESC)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.customer_clinical_photos_uploaded_by_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX customer_clinical_photos_uploaded_by_idx ON public.customer_clinical_photos USING btree (tenant_id, uploaded_by)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;

 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,source) VALUES (cb1,b,'manual'), (cb2,b,'manual');
 -- S3-12a (0051): clinical rows need a granted clinical_data consent first.
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
 VALUES (gen_random_uuid(),b,cb1,bb,'clinical_data','granted','v1','staff_attested',ub);
 INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,skin_condition_enc,allergies_enc,contraindications_enc,key_version,updated_by)
 VALUES (gen_random_uuid(),b,cb1,env,env,env,1,ub);
 INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,taken_on,uploaded_by)
 VALUES (gen_random_uuid(),b,cb1,'before','tenants/' || b || '/clinical/' || cb1 || '/' || gen_random_uuid() || '.jpg','image/jpeg',1,NULL,ub);

 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,source) VALUES (c1,a,'manual'), (c2,a,'manual');
 -- S3-12a (0051): granted consents, so the CHECK/FK/unique errors below are not masked.
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
 VALUES (gen_random_uuid(),a,c1,ba,'clinical_data','granted','v1','staff_attested',ua),
  (gen_random_uuid(),a,c2,ba,'clinical_data','granted','v1','staff_attested',ua);

 -- customer_clinical_profiles: column INSERT, server-set version and timestamps.
 INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,skin_condition_enc,allergies_enc,contraindications_enc,key_version,updated_by)
 VALUES (p1,a,c1,NULL,NULL,NULL,1,ua);
 SELECT count(*) INTO n FROM customer_clinical_profiles
  WHERE id = p1 AND version = 1 AND created_at IS NOT NULL AND updated_at IS NOT NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'profile defaults differ'; END IF;
 -- Rejections use c2 (no row yet) so the unique key never masks the expected error.
 FOREACH col IN ARRAY ARRAY['skin_condition_enc', 'allergies_enc', 'contraindications_enc'] LOOP
  BEGIN
   EXECUTE format('INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,%I,key_version,updated_by) VALUES ($1,$2,$3,$4,1,$5)', col)
    USING gen_random_uuid(), a, c2, short_env, ua;
   RAISE EXCEPTION 'expected 23514: % of 32 bytes', col;
  EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
  BEGIN
   EXECUTE format('INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,%I,key_version,updated_by) VALUES ($1,$2,$3,$4,1,$5)', col)
    USING gen_random_uuid(), a, c2, long_env, ua;
   RAISE EXCEPTION 'expected 23514: % of 16417 bytes', col;
  EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
  -- Envelope bounds 33 and 16416 are accepted.
  EXECUTE format('UPDATE customer_clinical_profiles SET %I = $1 WHERE id = $2', col)
   USING decode(repeat('ab', 33), 'hex'), p1;
  EXECUTE format('UPDATE customer_clinical_profiles SET %I = $1 WHERE id = $2', col)
   USING decode(repeat('ab', 16416), 'hex'), p1;
 END LOOP;
 BEGIN
  INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,key_version,updated_by) VALUES (gen_random_uuid(),a,c2,0,ua);
  RAISE EXCEPTION 'expected 23514: key_version 0';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,key_version,updated_by) VALUES (gen_random_uuid(),a,cb1,1,ua);
  RAISE EXCEPTION 'expected 23503: customer of B';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,key_version,updated_by) VALUES (gen_random_uuid(),a,c2,1,ub);
  RAISE EXCEPTION 'expected 23503: updater of B';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,skin_condition_enc,allergies_enc,contraindications_enc,key_version,updated_by)
 VALUES (p2,a,c2,env,env,env,1,ua);
 BEGIN
  INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,key_version,updated_by) VALUES (gen_random_uuid(),a,c1,1,ua);
  RAISE EXCEPTION 'expected 23505: second profile for one customer';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 BEGIN
  UPDATE customer_clinical_profiles SET version = 0 WHERE id = p1;
  RAISE EXCEPTION 'expected 23514: version 0';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 UPDATE customer_clinical_profiles SET allergies_enc = env, version = version + 1 WHERE id = p1;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'profile UPDATE row count %', n; END IF;
 -- Optimistic lock: the second writer holding version 1 updates nothing.
 UPDATE customer_clinical_profiles SET version = version + 1 WHERE id = p2 AND version = 1;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'first optimistic UPDATE row count %', n; END IF;
 UPDATE customer_clinical_profiles SET version = version + 1 WHERE id = p2 AND version = 1;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 0 THEN RAISE EXCEPTION 'stale optimistic UPDATE row count %', n; END IF;

 -- customer_clinical_photos: metadata and object key only.
 prefix := 'tenants/' || a || '/clinical/' || c1 || '/';
 key_a := prefix || gen_random_uuid() || '.jpg';
 INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,taken_on,uploaded_by)
 VALUES (photo,a,c1,'before',key_a,'image/jpeg',1,NULL,ua);
 INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,taken_on,uploaded_by)
 VALUES (gen_random_uuid(),a,c1,'after',prefix || gen_random_uuid() || '.png','image/png',15728640,'2026-11-01',ua);
 INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,taken_on,uploaded_by)
 VALUES (gen_random_uuid(),a,c1,'after',prefix || gen_random_uuid() || '.heic','image/heic',2048,NULL,ua);
 dup_key := prefix || 'dup.jpg';
 INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,taken_on,uploaded_by)
 VALUES (gen_random_uuid(),a,c1,'before',dup_key,'image/jpeg',10,NULL,ua);
 INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,taken_on,uploaded_by)
 VALUES (gen_random_uuid(),a,c1,'before',prefix || repeat('x', 1024 - char_length(prefix)),'image/jpeg',10,NULL,ua);
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'during',prefix || 'k1.jpg','image/jpeg',10,ua);
  RAISE EXCEPTION 'expected 23514: kind during';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'before',prefix || 'k2.gif','image/gif',10,ua);
  RAISE EXCEPTION 'expected 23514: image/gif';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'before',prefix || 'k3.jpg','image/jpeg',0,ua);
  RAISE EXCEPTION 'expected 23514: size 0';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'before',prefix || 'k4.jpg','image/jpeg',15728641,ua);
  RAISE EXCEPTION 'expected 23514: size 15728641';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'before',c1 || '/k5.jpg','image/jpeg',10,ua);
  RAISE EXCEPTION 'expected 23514: key without prefix';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'before','tenants/' || b || '/clinical/' || c1 || '/k6.jpg','image/jpeg',10,ua);
  RAISE EXCEPTION 'expected 23514: key of tenant B';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'before','tenants/' || a || '/clinical/' || c2 || '/k7.jpg','image/jpeg',10,ua);
  RAISE EXCEPTION 'expected 23514: key of another customer';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'before',prefix || '../' || c2 || '/k8.jpg','image/jpeg',10,ua);
  RAISE EXCEPTION 'expected 23514: key with ..';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'before',prefix || repeat('x', 1025 - char_length(prefix)),'image/jpeg',10,ua);
  RAISE EXCEPTION 'expected 23514: key of 1025 characters';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'after',dup_key,'image/jpeg',10,ua);
  RAISE EXCEPTION 'expected 23505: duplicate storage_key';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,cb1,'before','tenants/' || a || '/clinical/' || cb1 || '/k9.jpg','image/jpeg',10,ua);
  RAISE EXCEPTION 'expected 23503: customer of B';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),a,c1,'before',prefix || 'k10.jpg','image/jpeg',10,ub);
  RAISE EXCEPTION 'expected 23503: uploader of B';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 DELETE FROM customer_clinical_photos WHERE id = photo;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'photo DELETE row count %', n; END IF;

 BEGIN
  TRUNCATE customer_clinical_profiles;
  RAISE EXCEPTION 'expected 42501: TRUNCATE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  TRUNCATE customer_clinical_photos;
  RAISE EXCEPTION 'expected 42501: TRUNCATE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;

 PERFORM set_config('app.tenant_id', b::text, true);
 FOREACH tbl IN ARRAY tables LOOP
  EXECUTE format('SELECT count(*) FROM %s', tbl) INTO n;
  IF n <> 1 THEN RAISE EXCEPTION '%: FORCE RLS row count %', tbl, n; END IF;
  EXECUTE format('SELECT count(*) FROM %s WHERE tenant_id <> $1', tbl) INTO n USING b;
  IF n <> 0 THEN RAISE EXCEPTION '%: rows of another tenant visible', tbl; END IF;
 END LOOP;
 RAISE NOTICE 'S3-04b: exact catalog, column grants, constraints, envelope and storage key boundaries, composite FKs, optimistic version, photo DELETE, TRUNCATE guards and FORCE RLS verified';
END
$suite$;
ROLLBACK;
