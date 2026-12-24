-- S26-01a, migration 0118: Zalo avatar source URL + fetch state, narrow column rights, reset trigger.
-- Owner-side contract, as s15_channel_contacts.test.sql: spa_migrator cannot SET ROLE, so has_*_privilege
-- checks the runtime-role denials and the writes exercise constraints under FORCE RLS.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 aa uuid := gen_random_uuid(); ab uuid := gen_random_uuid();
 av_id uuid := gen_random_uuid(); bare_id uuid := gen_random_uuid();
 r record; tbl regclass := 'public.channel_avatars'::regclass; got text; state text; cname text;
 actor text; priv text; col text; allowed boolean; n int;
 key_a text; key_prefix text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'channel avatars suite must run as spa_migrator'; END IF;
 SELECT count(*) INTO n FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator';
 IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', tbl; END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' || polroles::regrole[]::text
  || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';') INTO got
  FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
 SELECT string_agg(attname, ',' ORDER BY attnum) INTO got
  FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'id,tenant_id,channel_account_id,kind,external_id,source_url,storage_key,mime_type,status,attempts,last_error,next_attempt_at,fetched_at,created_at,updated_at' THEN
  RAISE EXCEPTION '%: columns are %', tbl, got;
 END IF;

 -- Exact effective rights: spa_app SELECT (+ column INSERT/UPDATE), spa_gateway columns only, nobody DELETE.
 FOREACH actor IN ARRAY ARRAY['spa_app','spa_gateway','spa_platform','spa_relay'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   allowed := actor = 'spa_app' AND priv = 'SELECT';
   IF has_table_privilege(actor, tbl, priv) IS DISTINCT FROM allowed THEN
    RAISE EXCEPTION '%: unexpected table privilege % on %', actor, priv, tbl;
   END IF;
  END LOOP;
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
   FOR col IN SELECT attname::text FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped LOOP
    allowed := CASE WHEN actor = 'spa_app' THEN priv = 'SELECT' OR
      (priv = 'INSERT' AND col = ANY (ARRAY['tenant_id','id','channel_account_id','kind','external_id','source_url'])) OR
      (priv = 'UPDATE' AND col = ANY (ARRAY['source_url','storage_key','mime_type','status','attempts','last_error','next_attempt_at','fetched_at','updated_at']))
     WHEN actor = 'spa_gateway' THEN CASE priv
      WHEN 'SELECT' THEN col = ANY (ARRAY['tenant_id','id','channel_account_id','kind','external_id','source_url'])
      WHEN 'INSERT' THEN col = ANY (ARRAY['tenant_id','id','channel_account_id','kind','external_id','source_url'])
      WHEN 'UPDATE' THEN col = ANY (ARRAY['source_url','updated_at'])
      ELSE false END
     ELSE false END;
    IF has_column_privilege(actor, tbl, col, priv) IS DISTINCT FROM allowed THEN
     RAISE EXCEPTION '%: unexpected column privilege % on %.%', actor, priv, tbl, col;
    END IF;
   END LOOP;
  END LOOP;
 END LOOP;
 IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee = 0)
  OR EXISTS (SELECT 1 FROM pg_attribute c, aclexplode(c.attacl) x WHERE c.attrelid = tbl AND x.grantee = 0) THEN
  RAISE EXCEPTION 'PUBLIC must have no channel_avatars grants';
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('channel_avatars_source_change', 'public.channel_avatars_source_change()'), ('no_truncate', 'public.refuse_truncate()')
 ) AS cases(name, function_name) LOOP
  SELECT count(*) INTO n FROM pg_trigger WHERE tgrelid = tbl AND tgname = r.name AND NOT tgisinternal
   AND tgfoid = r.function_name::regprocedure;
  IF n <> 1 THEN RAISE EXCEPTION '%: trigger % missing', tbl, r.name; END IF;
 END LOOP;
 SELECT count(*) INTO n FROM pg_proc WHERE oid = 'public.channel_avatars_source_change()'::regprocedure
  AND NOT prosecdef AND proowner = 'spa_migrator'::regrole AND proconfig = ARRAY['search_path=pg_catalog'];
 IF n <> 1 THEN RAISE EXCEPTION 'channel_avatars_source_change hardening differs'; END IF;
 FOREACH actor IN ARRAY ARRAY['spa_app','spa_gateway','spa_platform','spa_relay'] LOOP
  IF has_function_privilege(actor, 'public.channel_avatars_source_change()'::regprocedure, 'EXECUTE') THEN
   RAISE EXCEPTION '%: may execute channel_avatars_source_change', actor;
  END IF;
 END LOOP;
 SELECT pg_get_indexdef(indexrelid) INTO got FROM pg_index
  WHERE indexrelid = 'public.channel_avatars_due_idx'::regclass AND NOT indisunique
   AND pg_get_expr(indpred, indrelid) = '((source_url IS NOT NULL) AND (status <> ''stored''::text))';
 IF got IS NULL OR got NOT LIKE '%USING btree (tenant_id, next_attempt_at)%' THEN
  RAISE EXCEPTION 'channel_avatars_due_idx is %', got;
 END IF;

 FOR r IN SELECT * FROM (VALUES (a, ba, aa), (b, bb, ab)) AS fixtures(tenant, branch, account) LOOP
  PERFORM set_config('app.tenant_id', r.tenant::text, true);
  INSERT INTO tenants (id, tenant_id, name, slug) VALUES (r.tenant, r.tenant, 'Avatars', 'av-' || replace(r.tenant::text, '-', ''));
  INSERT INTO branches (id, tenant_id, name) VALUES (r.branch, r.tenant, 'Branch');
  INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES (r.account, r.tenant, r.branch, 'zalo_personal');
 END LOOP;
 PERFORM set_config('app.tenant_id', a::text, true);
 key_prefix := 'tenants/' || a::text || '/avatars/' || aa::text || '/user/u1/';
 key_a := key_prefix || 'v1';
 -- The gateway's INSERT projection: identity + source URL only.
 INSERT INTO channel_avatars (tenant_id, id, channel_account_id, kind, external_id, source_url)
  VALUES (a, av_id, aa, 'user', 'u1', 'https://s120-ava-talk.zadn.vn/a/b.jpg'),
   (a, bare_id, aa, 'group', 'g1', NULL);
 SELECT count(*) INTO n FROM channel_avatars WHERE id = av_id AND status = 'pending' AND attempts = 0;
 IF n <> 1 THEN RAISE EXCEPTION 'new avatar row is not pending/0'; END IF;

 FOR r IN SELECT * FROM (VALUES
  (format('INSERT INTO channel_avatars (id, tenant_id, channel_account_id, kind, external_id) VALUES (gen_random_uuid(), %L, %L, ''user'', ''u1'')', a, aa), '23505', 'channel_avatars_account_key'),
  (format('INSERT INTO channel_avatars (id, tenant_id, channel_account_id, kind, external_id) VALUES (gen_random_uuid(), %L, %L, ''user'', ''foreign_account'')', a, ab), '23503', 'channel_avatars_account_fk'),
  (format('UPDATE channel_avatars SET kind = ''other'' WHERE id = %L', av_id), '23514', 'channel_avatars_kind'),
  (format('UPDATE channel_avatars SET external_id = ''has space'' WHERE id = %L', av_id), '23514', 'channel_avatars_external_id'),
  (format('UPDATE channel_avatars SET external_id = repeat(''x'', 65) WHERE id = %L', av_id), '23514', 'channel_avatars_external_id'),
  (format('UPDATE channel_avatars SET source_url = ''http://s1.zadn.vn/a.jpg'' WHERE id = %L', av_id), '23514', 'channel_avatars_source_url'),
  (format('UPDATE channel_avatars SET source_url = ''https://zdn.vn/'' || repeat(''x'', 2000) WHERE id = %L', av_id), '23514', 'channel_avatars_source_url'),
  (format('UPDATE channel_avatars SET storage_key = %L WHERE id = %L', 'tenants/' || b::text || '/avatars/x', av_id), '23514', 'channel_avatars_storage_key'),
  (format('UPDATE channel_avatars SET storage_key = %L WHERE id = %L', key_prefix || repeat('x', 512), av_id), '23514', 'channel_avatars_storage_key'),
  (format('UPDATE channel_avatars SET mime_type = ''image/svg+xml'' WHERE id = %L', av_id), '23514', 'channel_avatars_mime_type'),
  (format('UPDATE channel_avatars SET status = ''done'' WHERE id = %L', av_id), '23514', 'channel_avatars_status'),
  (format('UPDATE channel_avatars SET attempts = -1 WHERE id = %L', av_id), '23514', 'channel_avatars_attempts'),
  (format('UPDATE channel_avatars SET last_error = %L WHERE id = %L', 'failed https://s1.zadn.vn/a.jpg?token=x', av_id), '23514', 'channel_avatars_last_error'),
  (format('UPDATE channel_avatars SET status = ''stored'' WHERE id = %L', av_id), '23514', 'channel_avatars_stored_shape'),
  (format('UPDATE channel_avatars SET status = ''stored'', storage_key = %L, mime_type = ''image/jpeg'' WHERE id = %L', key_a, av_id), '23514', 'channel_avatars_stored_shape'),
  (format('UPDATE channel_avatars SET attempts = 1 WHERE id = %L', bare_id), '23514', 'channel_avatars_no_source_shape'),
  (format('UPDATE channel_avatars SET status = ''failed'' WHERE id = %L', bare_id), '23514', 'channel_avatars_no_source_shape'),
  (format('UPDATE channel_avatars SET storage_key = %L WHERE id = %L', key_a, bare_id), '23514', 'channel_avatars_no_source_shape'),
  ('TRUNCATE channel_avatars', '42501', '')
 ) AS cases(statement, expected_state, expected_constraint) LOOP
  BEGIN
   EXECUTE r.statement;
   RAISE EXCEPTION 'expected % from %', r.expected_state, r.statement;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, cname = CONSTRAINT_NAME;
   IF state <> r.expected_state OR coalesce(cname, '') <> r.expected_constraint THEN
    RAISE EXCEPTION 'expected %/%, got %/% from %', r.expected_state, r.expected_constraint, state, cname, r.statement;
   END IF;
  END;
 END LOOP;

 -- Trigger: an update that keeps the same URL leaves a stored copy untouched.
 UPDATE channel_avatars SET status = 'stored', storage_key = key_a, mime_type = 'image/jpeg', fetched_at = now(), attempts = 2
  WHERE id = av_id;
 UPDATE channel_avatars SET source_url = 'https://s120-ava-talk.zadn.vn/a/b.jpg', updated_at = now() WHERE id = av_id;
 SELECT count(*) INTO n FROM channel_avatars WHERE id = av_id AND status = 'stored' AND storage_key = key_a
  AND mime_type = 'image/jpeg' AND fetched_at IS NOT NULL AND attempts = 2;
 IF n <> 1 THEN RAISE EXCEPTION 'same-URL update reset the stored state'; END IF;
 -- A new URL resets the fetch state but keeps the old picture until S26-02 replaces it.
 UPDATE channel_avatars SET last_error = 'http_error', next_attempt_at = now() WHERE id = av_id;
 UPDATE channel_avatars SET source_url = 'https://s120-ava-talk.zadn.vn/a/c.jpg', updated_at = now() WHERE id = av_id;
 SELECT count(*) INTO n FROM channel_avatars WHERE id = av_id AND status = 'pending' AND attempts = 0
  AND last_error IS NULL AND next_attempt_at IS NULL AND storage_key = key_a AND mime_type = 'image/jpeg'
  AND fetched_at IS NOT NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'new URL did not reset to pending/0 while keeping the key'; END IF;
 -- No URL any more clears the stored copy as well.
 UPDATE channel_avatars SET source_url = NULL, updated_at = now() WHERE id = av_id;
 SELECT count(*) INTO n FROM channel_avatars WHERE id = av_id AND source_url IS NULL AND status = 'pending'
  AND attempts = 0 AND storage_key IS NULL AND mime_type IS NULL AND fetched_at IS NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'NULL URL did not clear the stored copy'; END IF;

 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO n FROM channel_avatars;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B reads tenant A avatars'; END IF;
 BEGIN
  INSERT INTO channel_avatars (id, tenant_id, channel_account_id, kind, external_id)
   VALUES (gen_random_uuid(), a, aa, 'user', 'cross_tenant');
  RAISE EXCEPTION 'expected tenant WITH CHECK denial';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 PERFORM set_config('app.tenant_id', '', true);
 BEGIN
  PERFORM count(*) FROM channel_avatars;
  RAISE EXCEPTION 'expected missing tenant id';
 EXCEPTION WHEN invalid_text_representation OR undefined_object THEN NULL;
 END;
END $suite$;
ROLLBACK;
