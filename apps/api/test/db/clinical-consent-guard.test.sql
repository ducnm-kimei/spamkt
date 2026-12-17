-- S3-12a, migration 0051: clinical_consent_guard() catalog and behaviour; always rolled back.
-- Q-28 (1a)+(3a): no clinical INSERT (nor profile content UPDATE) without a granted
-- clinical_data consent as the latest row on the customer's merge lineage, and none for a merged
-- customer. DELETE is never refused. Envelopes are fake bytes, never real health text.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 tn uuid := gen_random_uuid(); br uuid := gen_random_uuid(); u uuid := gen_random_uuid();
 c uuid := gen_random_uuid(); k uuid := gen_random_uuid(); m uuid := gen_random_uuid();
 x uuid := gen_random_uuid(); y uuid := gen_random_uuid();
 tie_w uuid := gen_random_uuid(); tie_g uuid := gen_random_uuid();
 profile uuid := gen_random_uuid(); photo uuid := gen_random_uuid();
 env constant bytea := decode(repeat('ab', 40), 'hex');
 fn constant regprocedure := 'public.clinical_consent_guard()'::regprocedure;
 tab text; got text; n int; role text;
 needs constant text := '% needs a granted clinical_data consent';
 merged constant text := '% may not be written for a merged customer';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Catalog: INVOKER plpgsql, fixed search_path, owner spa_migrator, EXECUTE for nobody else,
 -- reads the row's tenant_id (never the session setting).
 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = fn AND NOT prosecdef
   AND pg_get_userbyid(proowner) = 'spa_migrator' AND prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
   AND proconfig = '{search_path=pg_catalog}'::text[] AND prorettype = 'trigger'::regtype
   AND prosrc NOT LIKE '%current_setting%')
 THEN RAISE EXCEPTION 'clinical_consent_guard(): owner, INVOKER, language or search_path differs'; END IF;
 IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
   WHERE p.oid = fn AND acl.grantee <> p.proowner)
 THEN RAISE EXCEPTION 'clinical_consent_guard(): EXECUTE granted beyond the owner'; END IF;
 FOREACH role IN ARRAY ARRAY['spa_app', 'spa_platform', 'spa_relay', 'spa_gateway'] LOOP
  IF has_function_privilege(role, fn, 'EXECUTE') THEN RAISE EXCEPTION '% may EXECUTE the guard', role; END IF;
 END LOOP;
 -- Exactly four consent_guard triggers: BEFORE ROW; notes/photos INSERT only (tgtype 7);
 -- profiles INSERT OR UPDATE OF the three envelope columns and session metrics INSERT OR UPDATE OF
 -- metrics_enc (tgtype 23; S13-03a, migration 0109).
 SELECT string_agg(rel.relname || ':' || t.tgfoid::regprocedure::text || ':' || t.tgtype::text
   || ':' || t.tgenabled::text || ':' || COALESCE((SELECT string_agg(a.attname, '+' ORDER BY a.attname COLLATE "C")
     FROM unnest(t.tgattr::int2[]) AS col(num) JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = col.num), '-'),
   ',' ORDER BY rel.relname COLLATE "C")
  INTO got FROM pg_trigger t JOIN pg_class rel ON rel.oid = t.tgrelid
  WHERE t.tgname = 'consent_guard' AND NOT t.tgisinternal AND rel.relnamespace = 'public'::regnamespace;
 IF got IS DISTINCT FROM 'customer_clinical_notes:clinical_consent_guard():7:O:-,'
   'customer_clinical_photos:clinical_consent_guard():7:O:-,'
   'customer_clinical_profiles:clinical_consent_guard():23:O:allergies_enc+contraindications_enc+skin_condition_enc,'
   'customer_clinical_session_metrics:clinical_consent_guard():23:O:metrics_enc'
 THEN RAISE EXCEPTION 'consent_guard triggers are %', got; END IF;
 SELECT count(*) INTO n FROM pg_trigger WHERE tgfoid = fn;
 IF n <> 4 THEN RAISE EXCEPTION 'clinical_consent_guard() fires from % triggers', n; END IF;

 PERFORM set_config('app.tenant_id', tn::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (tn,tn,'Test','s-' || replace(tn::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (br,tn,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (u,tn,'User','test@spa.vn');
 INSERT INTO customers (id,tenant_id,source)
 VALUES (c,tn,'manual'), (k,tn,'manual'), (m,tn,'manual'), (x,tn,'manual'), (y,tn,'manual'),
  (tie_w,tn,'manual'), (tie_g,tn,'manual');

 -- No consent: note, photo and profile INSERTs are refused.
 FOREACH tab IN ARRAY ARRAY['customer_clinical_notes', 'customer_clinical_photos', 'customer_clinical_profiles'] LOOP
  BEGIN
   IF tab = 'customer_clinical_notes' THEN
    INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id)
    VALUES (gen_random_uuid(),tn,c,br,'doctor_note',env,1,u);
   ELSIF tab = 'customer_clinical_photos' THEN
    INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
    VALUES (gen_random_uuid(),tn,c,'before','tenants/' || tn || '/clinical/' || c || '/a.jpg','image/jpeg',10,u);
   ELSE
    INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,skin_condition_enc,key_version,updated_by)
    VALUES (gen_random_uuid(),tn,c,env,1,u);
   END IF;
   RAISE EXCEPTION 'expected 23514: % without consent', tab;
  EXCEPTION WHEN sqlstate '23514' THEN
   IF SQLERRM <> replace(needs, '%', tab) THEN RAISE EXCEPTION 'wrong refusal: %', SQLERRM; END IF;
  END;
 END LOOP;

 -- Granted: all three INSERTs pass.
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
 VALUES (gen_random_uuid(),tn,c,br,'clinical_data','granted','v1','staff_attested',u);
 INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id)
 VALUES (gen_random_uuid(),tn,c,br,'doctor_note',env,1,u);
 INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
 VALUES (photo,tn,c,'before','tenants/' || tn || '/clinical/' || c || '/b.jpg','image/jpeg',10,u);
 INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,skin_condition_enc,key_version,updated_by)
 VALUES (profile,tn,c,env,1,u);
 UPDATE customer_clinical_profiles SET allergies_enc = env WHERE id = profile;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'granted profile UPDATE row count %', n; END IF;

 -- Withdrawn later (clock_timestamp() default): new rows and content UPDATEs are refused,
 -- a non-content UPDATE and a photo DELETE still pass.
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
 VALUES (gen_random_uuid(),tn,c,br,'clinical_data','withdrawn','v1','staff_attested',u);
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id)
  VALUES (gen_random_uuid(),tn,c,br,'doctor_note',env,1,u);
  RAISE EXCEPTION 'expected 23514: note after withdrawal';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
  VALUES (gen_random_uuid(),tn,c,'after','tenants/' || tn || '/clinical/' || c || '/c.jpg','image/jpeg',10,u);
  RAISE EXCEPTION 'expected 23514: photo after withdrawal';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 FOREACH got IN ARRAY ARRAY['skin_condition_enc', 'allergies_enc', 'contraindications_enc'] LOOP
  BEGIN
   EXECUTE format('UPDATE customer_clinical_profiles SET %I = $1 WHERE id = $2', got) USING env, profile;
   RAISE EXCEPTION 'expected 23514: profile % UPDATE after withdrawal', got;
  EXCEPTION WHEN sqlstate '23514' THEN
   IF SQLERRM <> 'customer_clinical_profiles needs a granted clinical_data consent' THEN RAISE EXCEPTION 'wrong refusal: %', SQLERRM; END IF;
  END;
 END LOOP;
 UPDATE customer_clinical_profiles SET updated_at = now() WHERE id = profile;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'profile updated_at UPDATE row count %', n; END IF;
 DELETE FROM customer_clinical_photos WHERE id = photo;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'photo DELETE after withdrawal row count %', n; END IF;
 -- Granted again: writes resume.
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
 VALUES (gen_random_uuid(),tn,c,br,'clinical_data','granted','v2','staff_attested',u);
 UPDATE customer_clinical_profiles SET contraindications_enc = env WHERE id = profile;

 -- Merge lineage: m granted, then m merged into k (k unmerged, as merge_guard requires).
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
 VALUES (gen_random_uuid(),tn,m,br,'clinical_data','granted','v1','staff_attested',u);
 UPDATE customers SET merged_into_id = k, merged_at = now() WHERE id = m;
 INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id)
 VALUES (gen_random_uuid(),tn,k,br,'session_note',env,1,u);
 FOREACH tab IN ARRAY ARRAY['customer_clinical_notes', 'customer_clinical_photos', 'customer_clinical_profiles'] LOOP
  BEGIN
   IF tab = 'customer_clinical_notes' THEN
    INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id)
    VALUES (gen_random_uuid(),tn,m,br,'doctor_note',env,1,u);
   ELSIF tab = 'customer_clinical_photos' THEN
    INSERT INTO customer_clinical_photos (id,tenant_id,customer_id,kind,storage_key,mime_type,size_bytes,uploaded_by)
    VALUES (gen_random_uuid(),tn,m,'before','tenants/' || tn || '/clinical/' || m || '/a.jpg','image/jpeg',10,u);
   ELSE
    INSERT INTO customer_clinical_profiles (id,tenant_id,customer_id,skin_condition_enc,key_version,updated_by)
    VALUES (gen_random_uuid(),tn,m,env,1,u);
   END IF;
   RAISE EXCEPTION 'expected 23514: % for a merged customer', tab;
  EXCEPTION WHEN sqlstate '23514' THEN
   IF SQLERRM <> replace(merged, '%', tab) THEN RAISE EXCEPTION 'wrong refusal: %', SQLERRM; END IF;
  END;
 END LOOP;
 -- A later withdrawal on k wins over m's grant.
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
 VALUES (gen_random_uuid(),tn,k,br,'clinical_data','withdrawn','v1','staff_attested',u);
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id)
  VALUES (gen_random_uuid(),tn,k,br,'doctor_note',env,1,u);
  RAISE EXCEPTION 'expected 23514: kept customer after withdrawal';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;

 -- Another customer's grant of the same tenant does not count.
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
 VALUES (gen_random_uuid(),tn,x,br,'clinical_data','granted','v1','staff_attested',u);
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id)
  VALUES (gen_random_uuid(),tn,y,br,'doctor_note',env,1,u);
  RAISE EXCEPTION 'expected 23514: another customer''s consent';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;

 -- Tie on created_at: spa_app cannot set created_at (not granted), so this suite, running as the
 -- table owner spa_migrator, writes both rows of a pair with one explicit instant. The higher id
 -- wins: on tie_w the withdrawal has the higher id (refused), on tie_g the grant does (accepted).
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by,created_at)
 VALUES ('00000000-0000-7000-8000-0000000000a1',tn,tie_w,br,'clinical_data','granted','v1','staff_attested',u,'2026-11-12T00:00:00Z'),
  ('ffffffff-ffff-7fff-bfff-ffffffffffa1',tn,tie_w,br,'clinical_data','withdrawn','v1','staff_attested',u,'2026-11-12T00:00:00Z'),
  ('00000000-0000-7000-8000-0000000000a2',tn,tie_g,br,'clinical_data','withdrawn','v1','staff_attested',u,'2026-11-12T00:00:00Z'),
  ('ffffffff-ffff-7fff-bfff-ffffffffffa2',tn,tie_g,br,'clinical_data','granted','v1','staff_attested',u,'2026-11-12T00:00:00Z');
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id)
  VALUES (gen_random_uuid(),tn,tie_w,br,'doctor_note',env,1,u);
  RAISE EXCEPTION 'expected 23514: tie won by the withdrawal';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id)
 VALUES (gen_random_uuid(),tn,tie_g,br,'doctor_note',env,1,u);

 -- An unknown customer is left to the FK (23503), never reported as a consent problem.
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id)
  VALUES (gen_random_uuid(),tn,gen_random_uuid(),br,'doctor_note',env,1,u);
  RAISE EXCEPTION 'expected 23503: unknown customer';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 RAISE NOTICE 'S3-12a: consent guard catalog, no/granted/withdrawn consent, content-only profile UPDATE, DELETE allowed, merge lineage, merged customer, other customer, created_at tie and FK fallthrough verified';
END
$suite$;
ROLLBACK;
