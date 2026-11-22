-- S3-05a, migration 0048: exact catalog and owner-side data contract of push_subscriptions and
-- user_notification_settings; always rolled back. Envelopes and blind indexes are fake bytes.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ua2 uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 sa uuid := gen_random_uuid(); sa2 uuid := gen_random_uuid(); sb uuid := gen_random_uuid();
 ps uuid := gen_random_uuid();
 env constant bytea := decode(repeat('ab', 40), 'hex');
 short_env constant bytea := decode(repeat('ab', 32), 'hex');
 long_env constant bytea := decode(repeat('ab', 16417), 'hex');
 bidx1 constant bytea := decode(repeat('01', 32), 'hex');
 bidx2 constant bytea := decode(repeat('02', 32), 'hex');
 col text; tbl regclass; got text; expected text; n int; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.push_subscriptions'::regclass,'public.user_notification_settings'::regclass];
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
  expected := CASE tbl WHEN 'public.push_subscriptions'::regclass
   THEN 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT' ELSE 'spa_app:INSERT,spa_app:SELECT' END;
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
  IF got IS DISTINCT FROM 'no_truncate:refuse_truncate()' THEN RAISE EXCEPTION '%: triggers are %', tbl, got; END IF;
  SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod) || CASE WHEN attnotnull THEN '!' ELSE '' END, ',' ORDER BY attnum)
   INTO got FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
  expected := CASE tbl WHEN 'public.push_subscriptions'::regclass
   THEN 'id:uuid!,tenant_id:uuid!,user_id:uuid!,session_id:uuid!,platform:text!,device_label:text,endpoint_enc:bytea!,p256dh_enc:bytea!,auth_enc:bytea!,key_version:integer!,endpoint_bidx:bytea!,last_success_at:timestamp with time zone,last_failure_at:timestamp with time zone,failure_count:integer!,created_at:timestamp with time zone!,updated_at:timestamp with time zone!'
   ELSE 'tenant_id:uuid!,user_id:uuid!,push_enabled:boolean!,kinds_disabled:text[]!,quiet_enabled:boolean!,quiet_start:time without time zone,quiet_end:time without time zone,quiet_mode:text!,created_at:timestamp with time zone!,updated_at:timestamp with time zone!' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: columns are %', tbl, got; END IF;
  SELECT string_agg(conname || ' ' || pg_get_constraintdef(oid), ';' ORDER BY conname COLLATE "C") INTO got
   FROM pg_constraint WHERE conrelid = tbl AND contype IN ('f', 'p', 'u');
  expected := CASE tbl WHEN 'public.push_subscriptions'::regclass
   THEN 'push_subscriptions_endpoint_key UNIQUE (tenant_id, endpoint_bidx);'
    'push_subscriptions_pkey PRIMARY KEY (id);'
    'push_subscriptions_session_fk FOREIGN KEY (tenant_id, session_id, user_id) REFERENCES user_sessions(tenant_id, id, user_id) ON DELETE CASCADE;'
    'push_subscriptions_tenant_id_id_key UNIQUE (tenant_id, id);'
    'push_subscriptions_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)'
   ELSE 'user_notification_settings_pkey PRIMARY KEY (tenant_id, user_id);'
    'user_notification_settings_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: keys are %', tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got
   FROM pg_constraint WHERE conrelid = tbl AND contype = 'c';
  expected := CASE tbl WHEN 'public.push_subscriptions'::regclass
   THEN 'push_subscriptions_auth_envelope,push_subscriptions_device_label_length,push_subscriptions_endpoint_bidx_length,push_subscriptions_endpoint_envelope,push_subscriptions_failure_count_nonnegative,push_subscriptions_key_version_positive,push_subscriptions_p256dh_envelope,push_subscriptions_platform'
   ELSE 'user_notification_settings_kinds_disabled,user_notification_settings_quiet_mode,user_notification_settings_quiet_window' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: checks are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END
     || ':' || acl.privilege_type || CASE WHEN acl.is_grantable THEN '+' ELSE '' END AS e
     FROM pg_attribute col, aclexplode(col.attacl) acl WHERE col.attrelid = tbl) grants;
  expected := CASE tbl WHEN 'public.push_subscriptions'::regclass
   THEN 'auth_enc:spa_app:UPDATE,device_label:spa_app:UPDATE,endpoint_enc:spa_app:UPDATE,failure_count:spa_app:UPDATE,key_version:spa_app:UPDATE,last_failure_at:spa_app:UPDATE,last_success_at:spa_app:UPDATE,p256dh_enc:spa_app:UPDATE,platform:spa_app:UPDATE,session_id:spa_app:UPDATE,updated_at:spa_app:UPDATE,user_id:spa_app:UPDATE'
   ELSE 'kinds_disabled:spa_app:UPDATE,push_enabled:spa_app:UPDATE,quiet_enabled:spa_app:UPDATE,quiet_end:spa_app:UPDATE,quiet_mode:spa_app:UPDATE,quiet_start:spa_app:UPDATE,updated_at:spa_app:UPDATE' END;
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION '%: column ACL is %', tbl, got; END IF;
 END LOOP;
 IF has_table_privilege('spa_app', 'public.user_notification_settings', 'DELETE')
 THEN RAISE EXCEPTION 'spa_app can DELETE user_notification_settings'; END IF;
 IF has_column_privilege('spa_app', 'public.push_subscriptions', 'endpoint_bidx', 'UPDATE')
  OR has_column_privilege('spa_app', 'public.push_subscriptions', 'tenant_id', 'UPDATE')
  OR has_column_privilege('spa_app', 'public.push_subscriptions', 'created_at', 'UPDATE')
 THEN RAISE EXCEPTION 'spa_app can UPDATE endpoint_bidx, tenant_id or created_at'; END IF;
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.push_subscriptions'::regclass
   AND attnum > 0 AND (attname IN ('endpoint', 'p256dh', 'auth', 'user_agent') OR attname LIKE '%url%'))
 THEN RAISE EXCEPTION 'push_subscriptions must not store a plain endpoint, key, URL or User-Agent'; END IF;
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.user_notification_settings'::regclass
   AND attnum > 0 AND (attname LIKE '%zone%' OR attname LIKE '%tz%'))
 THEN RAISE EXCEPTION 'user_notification_settings: the time zone is fixed (Asia/Ho_Chi_Minh), no column'; END IF;
 got := pg_get_indexdef('public.push_subscriptions_user_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX push_subscriptions_user_idx ON public.push_subscriptions USING btree (tenant_id, user_id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 got := pg_get_indexdef('public.push_subscriptions_session_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX push_subscriptions_session_idx ON public.push_subscriptions USING btree (tenant_id, session_id)' THEN RAISE EXCEPTION 'index differs: %', got; END IF;
 SELECT count(*) INTO n FROM pg_index WHERE indrelid = ANY(tables) AND NOT indisunique;
 IF n <> 2 THEN RAISE EXCEPTION 'expected exactly two non-unique indexes, got %', n; END IF;
 -- The composite session FK needs (tenant_id, id, user_id) unique on user_sessions.
 SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
  WHERE conrelid = 'public.user_sessions'::regclass AND conname = 'user_sessions_tenant_id_id_user_id_key';
 IF got IS DISTINCT FROM 'UNIQUE (tenant_id, id, user_id)' THEN RAISE EXCEPTION 'user_sessions key differs: %', got; END IF;

 -- Tenant B first: the same blind index is fine in another tenant.
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'User','test@spa.vn');
 INSERT INTO user_sessions (id,tenant_id,user_id,idle_expires_at,expires_at) VALUES (sb,b,ub,now() + interval '1 hour',now() + interval '1 day');
 INSERT INTO push_subscriptions (id,tenant_id,user_id,session_id,platform,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
 VALUES (gen_random_uuid(),b,ub,sb,'android',env,env,env,1,bidx1);
 INSERT INTO user_notification_settings (tenant_id,user_id) VALUES (b,ub);

 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'User','a1@spa.vn'), (ua2,a,'User 2','a2@spa.vn');
 INSERT INTO user_sessions (id,tenant_id,user_id,idle_expires_at,expires_at)
 VALUES (sa,a,ua,now() + interval '1 hour',now() + interval '1 day'), (sa2,a,ua2,now() + interval '1 hour',now() + interval '1 day');

 -- push_subscriptions: defaults, envelope and blind index bounds, platform, label.
 INSERT INTO push_subscriptions (id,tenant_id,user_id,session_id,platform,device_label,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
 VALUES (ps,a,ua,sa,'ios','iPhone · Safari',env,env,env,1,bidx1);
 SELECT count(*) INTO n FROM push_subscriptions
  WHERE id = ps AND failure_count = 0 AND last_success_at IS NULL AND last_failure_at IS NULL
   AND created_at IS NOT NULL AND updated_at IS NOT NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'push_subscriptions defaults differ'; END IF;
 FOREACH col IN ARRAY ARRAY['endpoint_enc', 'p256dh_enc', 'auth_enc'] LOOP
  BEGIN
   EXECUTE format('UPDATE push_subscriptions SET %I = $1 WHERE id = $2', col) USING short_env, ps;
   RAISE EXCEPTION 'expected 23514: % of 32 bytes', col;
  EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
  BEGIN
   EXECUTE format('UPDATE push_subscriptions SET %I = $1 WHERE id = $2', col) USING long_env, ps;
   RAISE EXCEPTION 'expected 23514: % of 16417 bytes', col;
  EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
  BEGIN
   EXECUTE format('UPDATE push_subscriptions SET %I = NULL WHERE id = $1', col) USING ps;
   RAISE EXCEPTION 'expected 23502: % NULL', col;
  EXCEPTION WHEN sqlstate '23502' THEN NULL; END;
  EXECUTE format('UPDATE push_subscriptions SET %I = $1 WHERE id = $2', col) USING decode(repeat('ab', 33), 'hex'), ps;
  EXECUTE format('UPDATE push_subscriptions SET %I = $1 WHERE id = $2', col) USING decode(repeat('ab', 16416), 'hex'), ps;
 END LOOP;
 FOREACH got IN ARRAY ARRAY['01', '01010101010101010101010101010101010101010101010101010101010101', '0101010101010101010101010101010101010101010101010101010101010101ff'] LOOP
  BEGIN
   INSERT INTO push_subscriptions (id,tenant_id,user_id,session_id,platform,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
   VALUES (gen_random_uuid(),a,ua,sa,'android',env,env,env,1,decode(got, 'hex'));
   RAISE EXCEPTION 'expected 23514: blind index of % bytes', octet_length(decode(got, 'hex'));
  EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 END LOOP;
 FOREACH got IN ARRAY ARRAY['android', 'ios', 'desktop', 'other'] LOOP
  UPDATE push_subscriptions SET platform = got WHERE id = ps;
 END LOOP;
 BEGIN
  UPDATE push_subscriptions SET platform = 'windows' WHERE id = ps;
  RAISE EXCEPTION 'expected 23514: platform windows';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 UPDATE push_subscriptions SET device_label = repeat('x', 60) WHERE id = ps;
 UPDATE push_subscriptions SET device_label = NULL WHERE id = ps;
 BEGIN
  UPDATE push_subscriptions SET device_label = repeat('x', 61) WHERE id = ps;
  RAISE EXCEPTION 'expected 23514: label of 61 characters';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE push_subscriptions SET device_label = '' WHERE id = ps;
  RAISE EXCEPTION 'expected 23514: empty label';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE push_subscriptions SET key_version = 0 WHERE id = ps;
  RAISE EXCEPTION 'expected 23514: key_version 0';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE push_subscriptions SET failure_count = -1 WHERE id = ps;
  RAISE EXCEPTION 'expected 23514: failure_count -1';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 UPDATE push_subscriptions SET failure_count = 3, last_failure_at = now(), last_success_at = now() WHERE id = ps;

 -- One endpoint per tenant; a second device with another endpoint is fine.
 BEGIN
  INSERT INTO push_subscriptions (id,tenant_id,user_id,session_id,platform,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
  VALUES (gen_random_uuid(),a,ua2,sa2,'android',env,env,env,1,bidx1);
  RAISE EXCEPTION 'expected 23505: duplicate endpoint_bidx';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 INSERT INTO push_subscriptions (id,tenant_id,user_id,session_id,platform,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
 VALUES (gen_random_uuid(),a,ua,sa,'desktop',env,env,env,1,bidx2);
 -- Re-registration of the same device by another user is an upsert on the blind index.
 INSERT INTO push_subscriptions AS s (id,tenant_id,user_id,session_id,platform,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
 VALUES (gen_random_uuid(),a,ua2,sa2,'android',env,env,env,1,bidx1)
 ON CONFLICT (tenant_id, endpoint_bidx) DO UPDATE
  SET user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id, failure_count = 0, updated_at = now();
 SELECT count(*) INTO n FROM push_subscriptions WHERE id = ps AND user_id = ua2 AND session_id = sa2;
 IF n <> 1 THEN RAISE EXCEPTION 'upsert did not move the subscription to the second user'; END IF;

 -- Composite FKs: the session must belong to the same user and tenant.
 BEGIN
  UPDATE push_subscriptions SET session_id = sa WHERE id = ps;
  RAISE EXCEPTION 'expected 23503: session of another user';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  UPDATE push_subscriptions SET user_id = ua WHERE id = ps;
  RAISE EXCEPTION 'expected 23503: user without that session';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO push_subscriptions (id,tenant_id,user_id,session_id,platform,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
  VALUES (gen_random_uuid(),a,ua,sb,'android',env,env,env,1,decode(repeat('03', 32), 'hex'));
  RAISE EXCEPTION 'expected 23503: session of B';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO push_subscriptions (id,tenant_id,user_id,session_id,platform,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
  VALUES (gen_random_uuid(),a,ub,sb,'android',env,env,env,1,decode(repeat('04', 32), 'hex'));
  RAISE EXCEPTION 'expected 23503: user and session of B';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;

 -- Deleting a (revoked) session removes its subscriptions; the other session keeps its own.
 UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'self' WHERE id = sa2;
 DELETE FROM user_sessions WHERE id = sa2;
 SELECT count(*) INTO n FROM push_subscriptions WHERE id = ps;
 IF n <> 0 THEN RAISE EXCEPTION 'session DELETE did not cascade to its subscription'; END IF;
 SELECT count(*) INTO n FROM push_subscriptions WHERE session_id = sa;
 IF n <> 1 THEN RAISE EXCEPTION 'cascade removed another session''s subscription'; END IF;

 -- user_notification_settings: no row = defaults; quiet window; kinds; mode.
 INSERT INTO user_notification_settings (tenant_id,user_id) VALUES (a,ua);
 SELECT count(*) INTO n FROM user_notification_settings
  WHERE user_id = ua AND push_enabled AND kinds_disabled = '{}'::text[] AND NOT quiet_enabled
   AND quiet_start IS NULL AND quiet_end IS NULL AND quiet_mode = 'custom'
   AND created_at IS NOT NULL AND updated_at IS NOT NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'user_notification_settings defaults differ'; END IF;
 BEGIN
  INSERT INTO user_notification_settings (tenant_id,user_id) VALUES (a,ua);
  RAISE EXCEPTION 'expected 23505: second settings row for one user';
 EXCEPTION WHEN sqlstate '23505' THEN NULL; END;
 BEGIN
  INSERT INTO user_notification_settings (tenant_id,user_id) VALUES (a,ub);
  RAISE EXCEPTION 'expected 23503: user of B';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  UPDATE user_notification_settings SET quiet_enabled = true WHERE user_id = ua;
  RAISE EXCEPTION 'expected 23514: quiet hours without a window';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE user_notification_settings SET quiet_enabled = true, quiet_start = '22:00', quiet_end = NULL WHERE user_id = ua;
  RAISE EXCEPTION 'expected 23514: quiet hours without an end';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE user_notification_settings SET quiet_enabled = true, quiet_start = '22:00', quiet_end = '22:00' WHERE user_id = ua;
  RAISE EXCEPTION 'expected 23514: empty quiet window';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 -- Across midnight is allowed; a disabled window may keep (or lack) its times.
 UPDATE user_notification_settings SET quiet_enabled = true, quiet_start = '22:00', quiet_end = '07:00' WHERE user_id = ua;
 UPDATE user_notification_settings SET quiet_enabled = true, quiet_start = '12:00', quiet_end = '13:30' WHERE user_id = ua;
 UPDATE user_notification_settings SET quiet_enabled = false WHERE user_id = ua;
 UPDATE user_notification_settings SET quiet_start = NULL, quiet_end = NULL WHERE user_id = ua;
 UPDATE user_notification_settings SET kinds_disabled = ARRAY['message','queue','mention','assigned','sla'] WHERE user_id = ua;
 UPDATE user_notification_settings SET kinds_disabled = ARRAY['shift_changed'] WHERE user_id = ua;
 BEGIN
  UPDATE user_notification_settings SET kinds_disabled = ARRAY['bogus'] WHERE user_id = ua;
  RAISE EXCEPTION 'expected 23514: bogus kind';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE user_notification_settings SET kinds_disabled = ARRAY['message','campaign'] WHERE user_id = ua;
  RAISE EXCEPTION 'expected 23514: unknown kind';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE user_notification_settings SET kinds_disabled = ARRAY['message', NULL] WHERE user_id = ua;
  RAISE EXCEPTION 'expected 23514: NULL kind';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 BEGIN
  UPDATE user_notification_settings SET kinds_disabled = NULL WHERE user_id = ua;
  RAISE EXCEPTION 'expected 23502: NULL kinds';
 EXCEPTION WHEN sqlstate '23502' THEN NULL; END;
 UPDATE user_notification_settings SET quiet_mode = 'shift' WHERE user_id = ua;
 BEGIN
  UPDATE user_notification_settings SET quiet_mode = 'night' WHERE user_id = ua;
  RAISE EXCEPTION 'expected 23514: quiet_mode night';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;

 FOREACH tbl IN ARRAY tables LOOP
  BEGIN
   EXECUTE format('TRUNCATE %s', tbl);
   RAISE EXCEPTION 'expected 42501: TRUNCATE %', tbl;
  EXCEPTION WHEN sqlstate '42501' THEN NULL; END;
 END LOOP;

 PERFORM set_config('app.tenant_id', b::text, true);
 FOREACH tbl IN ARRAY tables LOOP
  EXECUTE format('SELECT count(*) FROM %s', tbl) INTO n;
  IF n <> 1 THEN RAISE EXCEPTION '%: FORCE RLS row count %', tbl, n; END IF;
  EXECUTE format('SELECT count(*) FROM %s WHERE tenant_id <> $1', tbl) INTO n USING b;
  IF n <> 0 THEN RAISE EXCEPTION '%: rows of another tenant visible', tbl; END IF;
 END LOOP;
 RAISE NOTICE 'S3-05a: exact catalog, column grants, envelope and blind index bounds, endpoint uniqueness per tenant, upsert, composite session FK and cascade, quiet window, kinds, TRUNCATE guards and FORCE RLS verified';
END
$suite$;
ROLLBACK;
