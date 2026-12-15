-- S11-02a: exact customer account/credential catalog and owner-side guards; spa_migrator, always
-- rollback. Synthetic data only.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); cu uuid := gen_random_uuid(); other uuid := gen_random_uuid();
 acc uuid := gen_random_uuid();
 r record; got text; expected text; n int; role text; priv text; stmt text; code text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('customer_accounts',
   'id,tenant_id,phone_enc,phone_bidx,key_version,phone_verified_at,customer_id,terms_accepted_at,terms_version,created_at,updated_at',
   'id,tenant_id,phone_enc,phone_bidx,key_version,phone_verified_at,customer_id,terms_accepted_at,terms_version',
   'customer_id,updated_at',
   'customer_accounts_customer_fk,customer_accounts_key_version_positive,customer_accounts_phone_bidx_length,customer_accounts_phone_envelope,customer_accounts_phone_key,customer_accounts_pkey,customer_accounts_tenant_id_id_key,customer_accounts_terms_version_length',
   4),
  ('customer_credentials',
   'tenant_id,customer_account_id,password_hash,password_changed_at,failed_count,locked_until,lockout_level,created_at,updated_at',
   'tenant_id,customer_account_id,password_hash',
   'password_hash,failed_count,locked_until,lockout_level,updated_at',
   'customer_credentials_account_fk,customer_credentials_failed_count_nonnegative,customer_credentials_lockout_level_range,customer_credentials_password_hash_argon2id,customer_credentials_pkey',
   1)
 ) AS v(tbl,cols,ins,upd,cons,indexes) LOOP
  IF NOT EXISTS (SELECT FROM pg_class WHERE oid = ('public.' || r.tbl)::regclass
   AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
   RAISE EXCEPTION '% owner/RLS differs', r.tbl;
  END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual,polrelid) || ':' || pg_get_expr(polwithcheck,polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = ('public.' || r.tbl)::regclass;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '% policy: %', r.tbl, got; END IF;
  SELECT string_agg(attname,',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = ('public.' || r.tbl)::regclass AND attnum > 0 AND NOT attisdropped;
  IF got IS DISTINCT FROM r.cols THEN RAISE EXCEPTION '% columns: %', r.tbl, got; END IF;
  IF EXISTS (SELECT FROM pg_class c, aclexplode(c.relacl) x
   WHERE c.oid = ('public.' || r.tbl)::regclass AND x.grantee <> c.relowner) THEN
   RAISE EXCEPTION '% has non-owner table grants', r.tbl;
  END IF;
  -- Exact column ACL, including absence of grant options and grants to any other role.
  SELECT string_agg(attname || ':' || pg_get_userbyid(x.grantee) || ':' || x.privilege_type ||
   CASE WHEN x.is_grantable THEN '+' ELSE '' END, ',' ORDER BY attname COLLATE "C", x.privilege_type COLLATE "C")
   INTO got FROM pg_attribute c, aclexplode(c.attacl) x WHERE c.attrelid = ('public.' || r.tbl)::regclass;
  SELECT string_agg(c || ':spa_app:' || p, ',' ORDER BY c COLLATE "C", p COLLATE "C") INTO expected
   FROM unnest(string_to_array(r.cols,',')) c CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE']) p
   WHERE p = 'SELECT' OR (p = 'INSERT' AND c = ANY (string_to_array(r.ins,',')))
    OR (p = 'UPDATE' AND c = ANY (string_to_array(r.upd,',')));
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '% column ACL: % expected %', r.tbl, got, expected; END IF;
  FOREACH role IN ARRAY ARRAY['spa_platform','spa_gateway','spa_relay'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege(role,('public.' || r.tbl)::regclass,priv) OR
     (priv IN ('SELECT','INSERT','UPDATE','REFERENCES') AND has_any_column_privilege(role,('public.' || r.tbl)::regclass,priv)) THEN
     RAISE EXCEPTION '% has % on %', role, priv, r.tbl;
    END IF;
   END LOOP;
  END LOOP;
  SELECT string_agg(conname,',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint
   WHERE conrelid = ('public.' || r.tbl)::regclass;
  IF got IS DISTINCT FROM r.cons THEN RAISE EXCEPTION '% constraints: %', r.tbl, got; END IF;
  SELECT count(*) INTO n FROM pg_index WHERE indrelid = ('public.' || r.tbl)::regclass;
  IF n <> r.indexes THEN RAISE EXCEPTION '% index count %', r.tbl, n; END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('customer_accounts','customer_accounts_pkey','PRIMARY KEY (id)'),
  ('customer_accounts','customer_accounts_tenant_id_id_key','UNIQUE (tenant_id, id)'),
  ('customer_accounts','customer_accounts_phone_key','UNIQUE (tenant_id, phone_bidx)'),
  ('customer_accounts','customer_accounts_customer_fk','FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id) ON DELETE RESTRICT'),
  ('customer_credentials','customer_credentials_pkey','PRIMARY KEY (tenant_id, customer_account_id)'),
  ('customer_credentials','customer_credentials_account_fk','FOREIGN KEY (tenant_id, customer_account_id) REFERENCES customer_accounts(tenant_id, id) ON DELETE RESTRICT')
 ) AS v(tbl,con,def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conrelid = ('public.' || r.tbl)::regclass AND conname = r.con;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: % expected %', r.con, got, r.def; END IF;
 END LOOP;
 SELECT pg_get_indexdef('public.customer_accounts_customer_idx'::regclass) INTO got;
 IF got NOT LIKE '%USING btree (tenant_id, customer_id)' THEN RAISE EXCEPTION 'customer index: %', got; END IF;
 FOR r IN SELECT * FROM (VALUES
  ('customer_accounts',
   'CREATE TRIGGER customer_follows_merge BEFORE UPDATE OF customer_id ON public.customer_accounts FOR EACH ROW EXECUTE FUNCTION customer_follows_merge();' ||
   'CREATE TRIGGER keys_final BEFORE UPDATE ON public.customer_accounts FOR EACH ROW EXECUTE FUNCTION refuse_column_change(''id'', ''tenant_id'', ''phone_enc'', ''phone_bidx'', ''key_version'', ''phone_verified_at'', ''terms_accepted_at'', ''terms_version'');' ||
   'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.customer_accounts FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate()'),
  ('customer_credentials',
   'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.customer_credentials FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate();' ||
   'CREATE TRIGGER password_changed_at BEFORE INSERT OR UPDATE ON public.customer_credentials FOR EACH ROW EXECUTE FUNCTION user_credentials_password_changed_at()')
 ) AS v(tbl,defs) LOOP
  SELECT string_agg(pg_get_triggerdef(oid), ';' ORDER BY tgname COLLATE "C") INTO got FROM pg_trigger
   WHERE tgrelid = ('public.' || r.tbl)::regclass AND NOT tgisinternal;
  IF got IS DISTINCT FROM r.defs OR EXISTS (SELECT FROM pg_trigger
    WHERE tgrelid = ('public.' || r.tbl)::regclass AND NOT tgisinternal AND tgenabled <> 'O') THEN
   RAISE EXCEPTION '% triggers: %', r.tbl, got;
  END IF;
 END LOOP;

 -- Guards that hold for the table owner too.
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Accounts','s-' || replace(a::text,'-',''));
 INSERT INTO customers (id,tenant_id,source) VALUES (cu,a,'manual'), (other,a,'manual');
 INSERT INTO customer_accounts (id,tenant_id,phone_enc,phone_bidx,key_version,phone_verified_at,customer_id,terms_accepted_at,terms_version)
  VALUES (acc,a,decode(repeat('01',33),'hex'),decode(repeat('02',32),'hex'),1,now(),cu,now(),'v1');
 INSERT INTO customer_credentials (tenant_id,customer_account_id,password_hash)
  VALUES (a,acc,'$argon2id$v=19$m=19456,t=2,p=1$c3ludGhldGlj$c3ludGhldGlj');
 -- Parameters: tenant A, a fresh uuid, the unrelated customer.
 FOR stmt,code IN SELECT * FROM (VALUES
  ('UPDATE customer_accounts SET id=$2 WHERE tenant_id=$1','42501'),
  ('UPDATE customer_accounts SET tenant_id=$2 WHERE tenant_id=$1','42501'),
  ('UPDATE customer_accounts SET phone_enc=decode(repeat(''03'',33),''hex'')','42501'),
  ('UPDATE customer_accounts SET phone_bidx=decode(repeat(''04'',32),''hex'')','42501'),
  ('UPDATE customer_accounts SET key_version=2','42501'),
  ('UPDATE customer_accounts SET phone_verified_at=phone_verified_at + interval ''1 second''','42501'),
  ('UPDATE customer_accounts SET terms_accepted_at=terms_accepted_at + interval ''1 second''','42501'),
  ('UPDATE customer_accounts SET terms_version=''v2''','42501'),
  ('UPDATE customer_accounts SET customer_id=$3 WHERE tenant_id=$1','23514'),
  ('TRUNCATE customer_accounts CASCADE','42501'),
  ('TRUNCATE customer_credentials','42501')
 ) AS v(s,c) LOOP
  BEGIN
   EXECUTE stmt USING a, gen_random_uuid(), other;
   RAISE EXCEPTION 'expected %: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, stmt; END IF;
  END;
 END LOOP;
END
$suite$;
ROLLBACK;
