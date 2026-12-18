-- S11-02b: exact catalog, owner-side immutable bindings and retention boundaries. Synthetic data.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); cu uuid := gen_random_uuid(); u uuid := gen_random_uuid();
 c uuid; t uuid; r record; col record; got text; expected text; stmt text; state text;
 age interval; marker text; n integer;
 policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('customer_verification_codes',
   'id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,sender_channel_account_id,lookup_uid,lookup_global_id,customer_account_id,customer_id,code_digest,digest_key_version,expires_at,resend_after,failed_count,consumed_at,invalidated_at,created_at,updated_at,lookup_at,code_enc',
   'id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,sender_channel_account_id,lookup_uid,lookup_global_id,customer_account_id,customer_id,code_digest,digest_key_version,expires_at,resend_after,lookup_at,code_enc',
   'failed_count,consumed_at,invalidated_at,code_enc,updated_at',6,
   'account_fk,code_digest_length,code_enc_envelope,code_enc_shape,consumed_after_created,consumed_in_time,counter_shape,customer_fk,digest_key_version_positive,failed_count_invalidates,failed_count_range,invalidated_after_created,issued_by_fk,key_version_positive,lifetime,lookup_at_shape,lookup_global_id_length,lookup_uid_length,phone_bidx_length,phone_envelope,pkey,proof_key,purpose,remote_shape,resend_window,reset_account,sender_fk,single_outcome,source,tenant_id_id_key'),
  ('customer_verification_tickets',
   'id,tenant_id,verification_code_id,purpose,phone_bidx,token_digest,expires_at,consumed_at,invalidated_at,created_at,updated_at',
   'id,tenant_id,verification_code_id,purpose,phone_bidx,token_digest,expires_at',
   'consumed_at,invalidated_at,updated_at',4,
   'code_fk,code_key,consumed_after_created,consumed_in_time,invalidated_after_created,lifetime,pkey,single_outcome,tenant_id_id_key,token_digest_length,token_key')
 ) AS v(tbl,cols,ins,upd,indexes,cons) LOOP
  IF NOT EXISTS (SELECT FROM pg_class WHERE oid=('public.'||r.tbl)::regclass
   AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner)='spa_migrator') THEN
   RAISE EXCEPTION '% owner/RLS differs',r.tbl;
  END IF;
  SELECT string_agg(polname||':'||polcmd::text||':'||polpermissive::text||':'||polroles::regrole[]::text||':'||
   pg_get_expr(polqual,polrelid)||':'||pg_get_expr(polwithcheck,polrelid),';') INTO got
   FROM pg_policy WHERE polrelid=('public.'||r.tbl)::regclass;
  IF got IS DISTINCT FROM policy THEN RAISE EXCEPTION '% policy: %',r.tbl,got; END IF;
  SELECT string_agg(attname,',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid=('public.'||r.tbl)::regclass AND attnum>0 AND NOT attisdropped;
  IF got IS DISTINCT FROM r.cols THEN RAISE EXCEPTION '% columns: %',r.tbl,got; END IF;
  SELECT string_agg(pg_get_userbyid(x.grantee)||':'||x.privilege_type||CASE WHEN x.is_grantable THEN '+' ELSE '' END,',')
   INTO got FROM pg_class c,aclexplode(c.relacl) x WHERE c.oid=('public.'||r.tbl)::regclass AND x.grantee<>c.relowner;
  IF got IS DISTINCT FROM 'spa_app:DELETE' THEN RAISE EXCEPTION '% table ACL: %',r.tbl,got; END IF;
  SELECT string_agg(attname||':'||pg_get_userbyid(x.grantee)||':'||x.privilege_type||
   CASE WHEN x.is_grantable THEN '+' ELSE '' END,',' ORDER BY attname COLLATE "C",x.privilege_type COLLATE "C")
   INTO got FROM pg_attribute c,aclexplode(c.attacl) x WHERE c.attrelid=('public.'||r.tbl)::regclass;
  SELECT string_agg(cols.name||':spa_app:'||p,',' ORDER BY cols.name COLLATE "C",p COLLATE "C") INTO expected
   FROM unnest(string_to_array(r.cols,',')) AS cols(name) CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE']) p
   WHERE p='SELECT' OR (p='INSERT' AND cols.name=ANY(string_to_array(r.ins,','))) OR (p='UPDATE' AND cols.name=ANY(string_to_array(r.upd,',')));
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% column ACL: % expected %',r.tbl,got,expected; END IF;
  SELECT string_agg(conname,',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid=('public.'||r.tbl)::regclass;
  SELECT string_agg(r.tbl||'_'||s,',' ORDER BY s COLLATE "C") INTO expected FROM unnest(string_to_array(r.cons,',')) s;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% constraints: %',r.tbl,got; END IF;
  SELECT count(*) INTO n FROM pg_index WHERE indrelid=('public.'||r.tbl)::regclass;
  IF n<>r.indexes THEN RAISE EXCEPTION '% index count: %',r.tbl,n; END IF;
  IF EXISTS (SELECT FROM pg_constraint WHERE conrelid=('public.'||r.tbl)::regclass AND contype='f'
   AND (confdeltype<>'r' OR pg_get_constraintdef(oid) NOT LIKE 'FOREIGN KEY (tenant_id,%')) THEN
   RAISE EXCEPTION '% FK is not tenant-leading RESTRICT',r.tbl;
  END IF;
  SELECT string_agg(tgname,',' ORDER BY tgname COLLATE "C") INTO got FROM pg_trigger
   WHERE tgrelid=('public.'||r.tbl)::regclass AND NOT tgisinternal;
  expected := CASE r.tbl WHEN 'customer_verification_codes' THEN 'attempts,bindings_final,code_scrub,delete_guard,no_truncate,proof_final'
   ELSE 'bindings_final,delete_guard,no_truncate,proof_final' END;
  IF got IS DISTINCT FROM expected OR EXISTS (SELECT FROM pg_trigger WHERE tgrelid=('public.'||r.tbl)::regclass AND NOT tgisinternal AND tgenabled<>'O') THEN
   RAISE EXCEPTION '% triggers: %',r.tbl,got;
  END IF;
  SELECT string_agg(quote_literal(s),', ' ORDER BY ord) INTO expected
   FROM unnest(string_to_array(r.ins||',created_at',',')) WITH ORDINALITY AS args(s,ord) WHERE s<>'code_enc';
  FOR col IN SELECT * FROM (VALUES
   ('bindings_final',format('CREATE TRIGGER bindings_final BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION refuse_column_change(%s)',r.tbl,expected)),
   ('proof_final',format('CREATE TRIGGER proof_final BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION customer_proof_final()',r.tbl)),
   ('delete_guard',format('CREATE TRIGGER delete_guard BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION refuse_recent_delete(''consumed_at'', ''invalidated_at'', ''expires_at'')',r.tbl)),
   ('no_truncate',format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate()',r.tbl))
  ) AS v(name,def) LOOP
   SELECT pg_get_triggerdef(oid) INTO got FROM pg_trigger WHERE tgrelid=('public.'||r.tbl)::regclass AND tgname=col.name;
   IF got IS DISTINCT FROM col.def THEN RAISE EXCEPTION '% trigger differs: %',col.name,got; END IF;
  END LOOP;
  IF r.tbl='customer_verification_codes' THEN
   SELECT pg_get_triggerdef(oid) INTO got FROM pg_trigger WHERE tgrelid=('public.'||r.tbl)::regclass AND tgname='attempts';
   IF got IS DISTINCT FROM 'CREATE TRIGGER attempts BEFORE UPDATE ON public.customer_verification_codes FOR EACH ROW EXECUTE FUNCTION customer_verification_codes_attempts()' THEN
    RAISE EXCEPTION 'attempts trigger differs: %',got;
   END IF;
   SELECT pg_get_triggerdef(oid) INTO got FROM pg_trigger WHERE tgrelid=('public.'||r.tbl)::regclass AND tgname='code_scrub';
   IF got IS DISTINCT FROM 'CREATE TRIGGER code_scrub BEFORE UPDATE ON public.customer_verification_codes FOR EACH ROW EXECUTE FUNCTION customer_verification_codes_scrub()' THEN
    RAISE EXCEPTION 'code_scrub trigger differs: %',got;
   END IF;
  END IF;
  FOR col IN SELECT attname,pg_get_expr(adbin,adrelid) AS def FROM pg_attribute
   LEFT JOIN pg_attrdef ON adrelid=attrelid AND adnum=attnum
   WHERE attrelid=('public.'||r.tbl)::regclass AND attname IN ('created_at','updated_at','failed_count') LOOP
   IF col.def IS DISTINCT FROM (CASE col.attname WHEN 'failed_count' THEN '0' ELSE 'now()' END) THEN
    RAISE EXCEPTION '% default differs: %',col.attname,col.def;
   END IF;
  END LOOP;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('customer_verification_codes','proof_key','UNIQUE (tenant_id, id, purpose, phone_bidx)'),
  ('customer_verification_codes','tenant_id_id_key','UNIQUE (tenant_id, id)'),
  ('customer_verification_tickets','tenant_id_id_key','UNIQUE (tenant_id, id)'),
  ('customer_verification_tickets','code_key','UNIQUE (tenant_id, verification_code_id)'),
  ('customer_verification_tickets','token_key','UNIQUE (tenant_id, token_digest)'),
  ('customer_verification_codes','issued_by_fk','FOREIGN KEY (tenant_id, issued_by) REFERENCES users(tenant_id, id) ON DELETE RESTRICT'),
  ('customer_verification_codes','sender_fk','FOREIGN KEY (tenant_id, sender_channel_account_id) REFERENCES channel_accounts(tenant_id, id) ON DELETE RESTRICT'),
  ('customer_verification_codes','account_fk','FOREIGN KEY (tenant_id, customer_account_id) REFERENCES customer_accounts(tenant_id, id) ON DELETE RESTRICT'),
  ('customer_verification_codes','customer_fk','FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id) ON DELETE RESTRICT'),
  ('customer_verification_tickets','code_fk','FOREIGN KEY (tenant_id, verification_code_id, purpose, phone_bidx) REFERENCES customer_verification_codes(tenant_id, id, purpose, phone_bidx) ON DELETE RESTRICT')
 ) AS v(tbl,suffix,def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint WHERE conrelid=('public.'||r.tbl)::regclass AND conname=r.tbl||'_'||r.suffix;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: %',r.suffix,got; END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('customer_verification_codes_live_key','%UNIQUE INDEX%USING btree (tenant_id, phone_bidx, purpose, source) WHERE ((consumed_at IS NULL) AND (invalidated_at IS NULL))'),
  ('customer_verification_codes_phone_idx','%USING btree (tenant_id, phone_bidx, purpose, created_at DESC)'),
  ('customer_verification_codes_customer_idx','%USING btree (tenant_id, customer_id) WHERE (customer_id IS NOT NULL)')
 ) AS v(idx,def) LOOP
  SELECT pg_get_indexdef(('public.'||r.idx)::regclass) INTO got;
  IF got NOT LIKE r.def THEN RAISE EXCEPTION '% index: %',r.idx,got; END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES ('customer_proof_final'),('customer_verification_codes_attempts'),('customer_verification_codes_scrub'),('refuse_recent_delete')) AS v(fn) LOOP
  IF NOT EXISTS (SELECT FROM pg_proc WHERE oid=('public.'||r.fn||'()')::regprocedure
   AND pg_get_userbyid(proowner)='spa_migrator' AND NOT prosecdef AND proconfig=ARRAY['search_path=pg_catalog']
   AND prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')) OR
   EXISTS (SELECT FROM pg_proc p,aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x
    WHERE p.oid=('public.'||r.fn||'()')::regprocedure AND x.grantee<>p.proowner) THEN
   RAISE EXCEPTION '% function security differs',r.fn;
  END IF;
 END LOOP;
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Proofs','s-'||replace(a::text,'-',''));
 INSERT INTO customers (id,tenant_id,source) VALUES (cu,a,'manual');
 INSERT INTO users (id,tenant_id,full_name,email,status) VALUES (u,a,'Synthetic owner',u::text||'@example.test','active');
 c := gen_random_uuid(); t := gen_random_uuid();
 INSERT INTO customer_verification_codes (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,customer_id,code_digest,digest_key_version,expires_at,resend_after)
  VALUES (c,a,decode(repeat('01',33),'hex'),decode(repeat('02',32),'hex'),1,'register','counter',u,cu,decode(repeat('03',32),'hex'),1,now()+interval '15 minutes',now());
 INSERT INTO customer_verification_tickets (id,tenant_id,verification_code_id,purpose,phone_bidx,token_digest,expires_at)
  VALUES (t,a,c,'register',decode(repeat('02',32),'hex'),decode(repeat('04',32),'hex'),now()+interval '15 minutes');
 -- Owner cannot change ANY binding, including creation timestamps.
 FOR r IN SELECT unnest(ARRAY['customer_verification_codes','customer_verification_tickets']) AS tbl LOOP
  FOR col IN SELECT attname,atttypid FROM pg_attribute WHERE attrelid=('public.'||r.tbl)::regclass
   AND attnum>0 AND NOT attisdropped AND attname NOT IN ('failed_count','consumed_at','invalidated_at','updated_at','code_enc') LOOP
   stmt := format('UPDATE %I SET %I=%s',r.tbl,col.attname,CASE col.atttypid
    WHEN 'uuid'::regtype THEN 'gen_random_uuid()' WHEN 'bytea'::regtype THEN 'decode(repeat(''05'',32),''hex'')'
    WHEN 'integer'::regtype THEN '2' WHEN 'text'::regtype THEN '''changed'''
    ELSE format('coalesce(%I, now()) + interval ''1 second''',col.attname) END);
   BEGIN EXECUTE stmt; RAISE EXCEPTION 'expected binding refusal: %',stmt;
   EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  BEGIN EXECUTE format('TRUNCATE %I CASCADE',r.tbl); RAISE EXCEPTION 'expected truncate refusal';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN EXECUTE format('DELETE FROM %I',r.tbl); RAISE EXCEPTION 'expected live retention refusal';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 END LOOP;
 -- S24-03a1 (0113): code_enc is written at INSERT only and scrubbed on every terminal state.
 c := gen_random_uuid();
 INSERT INTO customer_verification_codes (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,customer_id,code_digest,digest_key_version,expires_at,resend_after,code_enc)
  VALUES (c,a,decode(repeat('01',33),'hex'),decode(repeat('06',32),'hex'),1,'register','counter',u,cu,decode(repeat('03',32),'hex'),1,now()+interval '15 minutes',now(),decode(repeat('07',40),'hex'));
 -- Setting a new non-NULL value by UPDATE is refused, even to the same value of another row's size.
 BEGIN UPDATE customer_verification_codes SET code_enc=decode(repeat('08',40),'hex') WHERE id=c; RAISE EXCEPTION 'expected code_enc update refusal';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 -- A non-terminal update keeps it; each terminal state nulls it in the same statement.
 UPDATE customer_verification_codes SET failed_count=1 WHERE id=c;
 IF (SELECT code_enc IS NULL FROM customer_verification_codes WHERE id=c) THEN RAISE EXCEPTION 'code_enc scrubbed too early'; END IF;
 FOREACH marker IN ARRAY ARRAY['consumed_at','invalidated_at','failed_count'] LOOP
  c := gen_random_uuid();
  INSERT INTO customer_verification_codes (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,customer_id,code_digest,digest_key_version,expires_at,resend_after,code_enc)
   VALUES (c,a,decode(repeat('01',33),'hex'),decode(replace(c::text,'-','')||replace(c::text,'-',''),'hex'),1,'register','counter',u,cu,decode(repeat('03',32),'hex'),1,now()+interval '15 minutes',now(),decode(repeat('07',40),'hex'));
  EXECUTE format('UPDATE customer_verification_codes SET %I=%s WHERE id=$1',marker,CASE marker WHEN 'failed_count' THEN '5' ELSE 'now()' END) USING c;
  IF (SELECT code_enc IS NOT NULL FROM customer_verification_codes WHERE id=c) THEN RAISE EXCEPTION 'code_enc kept after %',marker; END IF;
 END LOOP;
 -- Shape and envelope CHECKs.
 BEGIN
  INSERT INTO customer_verification_codes (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,customer_id,code_digest,digest_key_version,expires_at,resend_after,code_enc)
   VALUES (gen_random_uuid(),a,decode(repeat('01',33),'hex'),decode(repeat('09',32),'hex'),1,'register','counter',u,cu,decode(repeat('03',32),'hex'),1,now()+interval '15 minutes',now(),decode(repeat('07',32),'hex'));
  RAISE EXCEPTION 'expected envelope violation';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO customer_verification_codes (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,customer_id,code_digest,digest_key_version,expires_at,resend_after,consumed_at,code_enc)
   VALUES (gen_random_uuid(),a,decode(repeat('01',33),'hex'),decode(repeat('0a',32),'hex'),1,'register','counter',u,cu,decode(repeat('03',32),'hex'),1,now()+interval '15 minutes',now(),now(),decode(repeat('07',40),'hex'));
  RAISE EXCEPTION 'expected shape violation (consumed counter)';
 EXCEPTION WHEN check_violation THEN NULL; END;
 -- LEAST picks the earliest non-null terminal/expiry time; exact 30-day boundary is allowed.
 FOREACH age IN ARRAY ARRAY[interval '29 days',interval '31 days',interval '30 days',interval '30 days' - interval '1 second'] LOOP
  FOREACH marker IN ARRAY ARRAY['consumed_at','invalidated_at','expired'] LOOP
   c := gen_random_uuid(); t := gen_random_uuid();
   INSERT INTO customer_verification_codes (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,customer_id,code_digest,digest_key_version,created_at,expires_at,resend_after,consumed_at,invalidated_at)
    VALUES (c,a,decode(repeat('01',33),'hex'),decode(replace(c::text,'-','')||replace(c::text,'-',''),'hex'),1,'register','counter',u,cu,decode(repeat('03',32),'hex'),1,
     now()-age-interval '15 minutes',now()-age,now()-age-interval '15 minutes',
     CASE WHEN marker='consumed_at' THEN now()-age END,CASE WHEN marker='invalidated_at' THEN now()-age END);
   INSERT INTO customer_verification_tickets (id,tenant_id,verification_code_id,purpose,phone_bidx,token_digest,created_at,expires_at,consumed_at,invalidated_at)
    SELECT t,a,c,'register',phone_bidx,decode(replace(t::text,'-','')||replace(t::text,'-',''),'hex'),created_at,expires_at,consumed_at,invalidated_at
    FROM customer_verification_codes WHERE id=c;
   state := CASE WHEN age>=interval '30 days' THEN '23503' ELSE '42501' END;
   BEGIN DELETE FROM customer_verification_codes WHERE id=c; RAISE EXCEPTION 'expected %',state;
   EXCEPTION WHEN OTHERS THEN IF SQLSTATE<>state THEN RAISE; END IF; END;
   FOR r IN SELECT * FROM (VALUES ('customer_verification_tickets',t),('customer_verification_codes',c)) AS v(tbl,id) LOOP
    IF age>=interval '30 days' THEN EXECUTE format('DELETE FROM %I WHERE id=$1',r.tbl) USING r.id;
    ELSE
     BEGIN EXECUTE format('DELETE FROM %I WHERE id=$1',r.tbl) USING r.id; RAISE EXCEPTION 'expected retention refusal';
     EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    END IF;
   END LOOP;
  END LOOP;
 END LOOP;
END
$suite$;
-- Fail closed on misconfigured generic delete triggers.
CREATE TABLE proof_guard_probe (expires_at timestamptz);
INSERT INTO proof_guard_probe VALUES (now()-interval '31 days');
CREATE TRIGGER guard BEFORE DELETE ON proof_guard_probe FOR EACH ROW EXECUTE FUNCTION public.refuse_recent_delete();
DO $$ BEGIN
 BEGIN DELETE FROM proof_guard_probe; RAISE EXCEPTION 'expected missing arguments'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
END $$;
DROP TRIGGER guard ON proof_guard_probe;
CREATE TRIGGER guard BEFORE DELETE ON proof_guard_probe FOR EACH ROW EXECUTE FUNCTION public.refuse_recent_delete('missing');
DO $$ BEGIN
 BEGIN DELETE FROM proof_guard_probe; RAISE EXCEPTION 'expected unknown column'; EXCEPTION WHEN undefined_column THEN NULL; END;
END $$;
ROLLBACK;
