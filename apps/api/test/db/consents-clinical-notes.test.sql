-- S3-04a, migration 0046: exact catalog and owner-side data contract; always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 cust uuid := gen_random_uuid(); custb uuid := gen_random_uuid();
 tbl regclass; got text; expected text; n int; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.consents'::regclass,'public.customer_clinical_notes'::regclass];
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
  expected := 'spa_app:SELECT';
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;
  IF has_table_privilege('spa_app', tbl, 'UPDATE') OR has_table_privilege('spa_app', tbl, 'DELETE')
   OR has_table_privilege('spa_app', tbl, 'TRUNCATE') OR has_any_column_privilege('spa_app', tbl, 'UPDATE')
   THEN RAISE EXCEPTION '%: spa_app can mutate history', tbl; END IF;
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
  expected := CASE tbl WHEN 'public.consents'::regclass THEN 'append_only:refuse_update_delete(),no_truncate:refuse_truncate()' ELSE 'append_only:refuse_update_delete(),consent_guard:clinical_consent_guard(),no_truncate:refuse_truncate()' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: triggers are %', tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
  expected := CASE tbl WHEN 'public.consents'::regclass THEN 'id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by,created_at' ELSE 'id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id,created_at' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: columns are %', tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = tbl;
  expected := CASE tbl WHEN 'public.consents'::regclass THEN 'consents_branch_fk,consents_customer_app_recorder,consents_customer_fk,consents_kind,consents_method,consents_pkey,consents_portal_view_method,consents_recorded_by_fk,consents_status,consents_tenant_id_id_key,consents_text_version_length' ELSE 'customer_clinical_notes_appointment_fk,customer_clinical_notes_author_fk,customer_clinical_notes_body_envelope,customer_clinical_notes_branch_fk,customer_clinical_notes_customer_fk,customer_clinical_notes_key_version_positive,customer_clinical_notes_kind,customer_clinical_notes_pkey,customer_clinical_notes_tenant_id_id_key' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: constraints are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END
     || ':' || acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
     FROM pg_attribute col, aclexplode(col.attacl) acl WHERE col.attrelid = tbl) grants;
  expected := CASE tbl WHEN 'public.consents'::regclass THEN 'branch_id:spa_app:INSERT,customer_id:spa_app:INSERT,id:spa_app:INSERT,kind:spa_app:INSERT,method:spa_app:INSERT,recorded_by:spa_app:INSERT,status:spa_app:INSERT,tenant_id:spa_app:INSERT,text_version:spa_app:INSERT' ELSE 'appointment_id:spa_app:INSERT,author_user_id:spa_app:INSERT,body_enc:spa_app:INSERT,branch_id:spa_app:INSERT,customer_id:spa_app:INSERT,id:spa_app:INSERT,key_version:spa_app:INSERT,kind:spa_app:INSERT,tenant_id:spa_app:INSERT' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: column ACL is %', tbl, got; END IF;
 END LOOP;

 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
 FROM (SELECT c.relname || '.' || a.attname || ':' ||
   CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END || ':' ||
   acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid,
   aclexplode(a.attacl) acl WHERE c.oid = ANY(tables)) grants;
 IF got IS DISTINCT FROM 'consents.branch_id:spa_app:INSERT,consents.customer_id:spa_app:INSERT,consents.id:spa_app:INSERT,consents.kind:spa_app:INSERT,consents.method:spa_app:INSERT,consents.recorded_by:spa_app:INSERT,consents.status:spa_app:INSERT,consents.tenant_id:spa_app:INSERT,consents.text_version:spa_app:INSERT,customer_clinical_notes.appointment_id:spa_app:INSERT,customer_clinical_notes.author_user_id:spa_app:INSERT,customer_clinical_notes.body_enc:spa_app:INSERT,customer_clinical_notes.branch_id:spa_app:INSERT,customer_clinical_notes.customer_id:spa_app:INSERT,customer_clinical_notes.id:spa_app:INSERT,customer_clinical_notes.key_version:spa_app:INSERT,customer_clinical_notes.kind:spa_app:INSERT,customer_clinical_notes.tenant_id:spa_app:INSERT'
 THEN RAISE EXCEPTION 'combined column ACL differs: %', got; END IF;

 IF (SELECT atttypid FROM pg_attribute WHERE attrelid = 'customer_clinical_notes'::regclass AND attname = 'body_enc') <> 'bytea'::regtype
  OR (SELECT atttypid FROM pg_attribute WHERE attrelid = 'customer_clinical_notes'::regclass AND attname = 'key_version') <> 'integer'::regtype
  OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = ANY(tables) AND attname LIKE '%body%' AND atttypid = 'text'::regtype)
 THEN RAISE EXCEPTION 'clinical column types differ'; END IF;
 got := pg_get_indexdef('public.consents_latest_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX consents_latest_idx ON public.consents USING btree (tenant_id, customer_id, kind, created_at DESC, id DESC)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.consents_recorded_by_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX consents_recorded_by_idx ON public.consents USING btree (tenant_id, recorded_by)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.consents_branch_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX consents_branch_idx ON public.consents USING btree (tenant_id, branch_id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 -- S4-03c (0057): appointment_id FK to appointments with its partial index.
 got := pg_get_indexdef('public.customer_clinical_notes_appointment_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX customer_clinical_notes_appointment_idx ON public.customer_clinical_notes USING btree (tenant_id, appointment_id) WHERE (appointment_id IS NOT NULL)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.customer_clinical_notes_customer_recent_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX customer_clinical_notes_customer_recent_idx ON public.customer_clinical_notes USING btree (tenant_id, customer_id, created_at DESC, id DESC)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.customer_clinical_notes_author_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX customer_clinical_notes_author_idx ON public.customer_clinical_notes USING btree (tenant_id, author_user_id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.customer_clinical_notes_branch_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX customer_clinical_notes_branch_idx ON public.customer_clinical_notes USING btree (tenant_id, branch_id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,source) VALUES (custb,b,'manual');
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),b,custb,bb,'clinical_data','granted','v1','staff_attested',ub);
 INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),b,custb,bb,'doctor_note',decode(repeat('ab',40),'hex'),1,ub,NULL);
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,source) VALUES (cust,a,'manual');
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,cust,ba,'clinical_data','granted','v1','staff_attested',ua);
 INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,cust,ba,'doctor_note',decode(repeat('ab',40),'hex'),1,ua,NULL);
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,cust,ba,'clinical_data','granted','v1','customer_link',ua);
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,cust,ba,'clinical_data','granted','v1','paper',ua);
 INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,cust,ba,'session_note',decode(repeat('ab',40),'hex'),1,ua,NULL);
 INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,cust,ba,'doctor_note',decode(repeat('ab',33),'hex'),1,ua,NULL);
 INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,cust,ba,'doctor_note',decode(repeat('ab',16416),'hex'),1,ua,NULL);
 BEGIN
  INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,cust,ba,'marketing','granted','v1','staff_attested',ua);
  RAISE EXCEPTION 'expected 23514: INSERT';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,cust,ba,'clinical_data','revoked','v1','staff_attested',ua);
  RAISE EXCEPTION 'expected 23514: INSERT';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,cust,ba,'clinical_data','granted','v1','sms',ua);
  RAISE EXCEPTION 'expected 23514: INSERT';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,cust,ba,'clinical_data','granted','','staff_attested',ua);
  RAISE EXCEPTION 'expected 23514: INSERT';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,cust,ba,'clinical_data','granted',repeat('x',41),'staff_attested',ua);
  RAISE EXCEPTION 'expected 23514: INSERT';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,cust,ba,'other',decode(repeat('ab',40),'hex'),1,ua,NULL);
  RAISE EXCEPTION 'expected 23514: INSERT';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,cust,ba,'doctor_note',decode(repeat('ab',32),'hex'),1,ua,NULL);
  RAISE EXCEPTION 'expected 23514: INSERT';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,cust,ba,'doctor_note',decode(repeat('ab',16417),'hex'),1,ua,NULL);
  RAISE EXCEPTION 'expected 23514: INSERT';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,cust,ba,'doctor_note',decode(repeat('ab',40),'hex'),0,ua,NULL);
  RAISE EXCEPTION 'expected 23514: INSERT';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,custb,ba,'clinical_data','granted','v1','staff_attested',ua);
  RAISE EXCEPTION 'expected 23503: INSERT';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,cust,bb,'clinical_data','granted','v1','staff_attested',ua);
  RAISE EXCEPTION 'expected 23503: INSERT';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by) VALUES (gen_random_uuid(),a,cust,ba,'clinical_data','granted','v1','staff_attested',ub);
  RAISE EXCEPTION 'expected 23503: INSERT';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,custb,ba,'doctor_note',decode(repeat('ab',40),'hex'),1,ua,NULL);
  RAISE EXCEPTION 'expected 23503: INSERT';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,cust,bb,'doctor_note',decode(repeat('ab',40),'hex'),1,ua,NULL);
  RAISE EXCEPTION 'expected 23503: INSERT';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id) VALUES (gen_random_uuid(),a,cust,ba,'doctor_note',decode(repeat('ab',40),'hex'),1,ub,NULL);
  RAISE EXCEPTION 'expected 23503: INSERT';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 -- Same transaction, default timestamps only. The later row deliberately has a lower UUID:
 -- now() ties both timestamps and makes the granted row win instead of the withdrawal.
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
 VALUES ('ffffffff-ffff-7fff-bfff-ffffffffffff',a,cust,ba,'clinical_data','granted','v1','staff_attested',ua);
 PERFORM pg_sleep(0.001); -- Separate wall-clock timestamps even on a coarse clock.
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
 VALUES ('00000000-0000-7000-8000-000000000001',a,cust,ba,'clinical_data','withdrawn','v1','staff_attested',ua);
 SELECT status INTO got FROM consents WHERE customer_id = cust AND kind = 'clinical_data'
 ORDER BY created_at DESC, id DESC LIMIT 1;
 IF got IS DISTINCT FROM 'withdrawn' THEN RAISE EXCEPTION 'latest consent is %', got; END IF;
 FOREACH tbl IN ARRAY tables LOOP
  SELECT pg_get_expr(d.adbin, d.adrelid) INTO got
  FROM pg_attrdef d JOIN pg_attribute c ON c.attrelid = d.adrelid AND c.attnum = d.adnum
  WHERE d.adrelid = tbl AND c.attname = 'created_at';
  IF got IS DISTINCT FROM 'clock_timestamp()' THEN RAISE EXCEPTION '%: created_at default is %', tbl,got; END IF;
 END LOOP;
 BEGIN
  UPDATE consents SET status = 'withdrawn';
  RAISE EXCEPTION 'expected 42501: UPDATE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  DELETE FROM consents;
  RAISE EXCEPTION 'expected 42501: DELETE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  UPDATE customer_clinical_notes SET kind = 'session_note';
  RAISE EXCEPTION 'expected 42501: UPDATE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  DELETE FROM customer_clinical_notes;
  RAISE EXCEPTION 'expected 42501: DELETE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  TRUNCATE consents;
  RAISE EXCEPTION 'expected 42501: TRUNCATE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 BEGIN
  TRUNCATE customer_clinical_notes;
  RAISE EXCEPTION 'expected 42501: TRUNCATE';
 EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 PERFORM set_config('app.tenant_id', b::text, true);
 FOREACH tbl IN ARRAY tables LOOP
  EXECUTE format('SELECT count(*) FROM %s', tbl) INTO n;
  IF n <> 1 THEN RAISE EXCEPTION '%: FORCE RLS row count %', tbl,n; END IF;
 END LOOP;
 RAISE NOTICE 'S3-04a: exact catalog, column grants, constraints, envelope boundaries, composite FKs, latest consent, owner append-only/TRUNCATE guards and FORCE RLS verified';
END
$suite$;
ROLLBACK;
