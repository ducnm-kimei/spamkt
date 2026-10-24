-- S1-05a owner-side suite (migration 0014; docs/plan/erd.md §2 and §4; CLAUDE.md invariants 1, 7),
-- run as spa_migrator in the Compose migrate service, in one transaction that is always rolled back
-- (ROLLBACK at the end, or psql stopping on the first failure). Tenant rows only under their own
-- app.tenant_id (FORCE RLS applies to the owner too).
--   1. Catalog, per table: ENABLE + FORCE RLS, exactly the tenant_isolation policy (FOR ALL, USING
--      and WITH CHECK on app.tenant_id, no missing_ok); the tenant-leading foreign keys; table ACL
--      spa_app SELECT, INSERT and the exact column UPDATE grants; nothing for spa_platform,
--      spa_relay or PUBLIC. users has no password_hash column.
--   2. users constraints: an identifier is required, email lower-case, E.164 phone, valid status,
--      disabled_at exactly when disabled, email / phone unique per tenant only.
--   3. user_credentials constraints: argon2id hash required, non-negative counters, one row per
--      user, the composite FK rejects another tenant's user; an invited user may have no row.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	tbl regclass;
	a uuid := gen_random_uuid();
	b uuid := gen_random_uuid();
	ua uuid := gen_random_uuid();
	ub uuid := gen_random_uuid();
	hash constant text := '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo';
	expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
	got text;
	n int;
	state text;
	stmt text;
	priv text;
	role text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'users-credentials suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	FOREACH tbl IN ARRAY ARRAY['public.users'::regclass, 'public.user_credentials'::regclass] LOOP
		SELECT count(*) INTO n FROM pg_class
		 WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
		   AND pg_get_userbyid(relowner) = 'spa_migrator';
		IF n <> 1 THEN RAISE EXCEPTION '%: owner spa_migrator with ENABLE + FORCE RLS missing', tbl; END IF;
		SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
		                  polroles::regrole[]::text || ':' ||
		                  pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
		  INTO got FROM pg_policy WHERE polrelid = tbl;
		IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
		SELECT string_agg(e, ',' ORDER BY e) INTO got
		  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
		               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
		          FROM pg_class c, aclexplode(c.relacl) a
		         WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
		IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN
			RAISE EXCEPTION '%: table ACL is %', tbl, got;
		END IF;
		FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_relay'] LOOP
			FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
				IF has_table_privilege(role, tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
						AND has_any_column_privilege(role, tbl, priv)) THEN
					RAISE EXCEPTION '%: % has %', tbl, role, priv;
				END IF;
			END LOOP;
		END LOOP;
	END LOOP;
	SELECT string_agg(e, ',' ORDER BY e) INTO got
	  FROM (SELECT c.relname || '.' || col.attname || ':' || pg_get_userbyid(a.grantee) || ':' ||
	               a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_class c JOIN pg_attribute col ON col.attrelid = c.oid, aclexplode(col.attacl) a
	         WHERE c.oid IN ('public.users'::regclass, 'public.user_credentials'::regclass)) AS acl;
	IF got IS DISTINCT FROM
		'user_credentials.failed_count:spa_app:UPDATE,user_credentials.locked_until:spa_app:UPDATE,'
		'user_credentials.lockout_level:spa_app:UPDATE,user_credentials.password_changed_at:spa_app:UPDATE,'
		'user_credentials.password_hash:spa_app:UPDATE,user_credentials.updated_at:spa_app:UPDATE,'
		'users.disabled_at:spa_app:UPDATE,users.email:spa_app:UPDATE,users.full_name:spa_app:UPDATE,'
		'users.last_login_at:spa_app:UPDATE,users.phone_e164:spa_app:UPDATE,users.status:spa_app:UPDATE,'
		'users.updated_at:spa_app:UPDATE' THEN
		RAISE EXCEPTION 'users / user_credentials: column ACL is %', got;
	END IF;
	SELECT string_agg(conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid), ';' ORDER BY conname) INTO got
	  FROM pg_constraint WHERE conrelid IN ('public.users'::regclass, 'public.user_credentials'::regclass) AND contype IN ('f', 'p', 'u');
	IF got IS DISTINCT FROM
		'user_credentials user_credentials_pkey PRIMARY KEY (tenant_id, user_id);'
		'user_credentials user_credentials_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id);'
		'users users_pkey PRIMARY KEY (id);'
		'users users_tenant_fk FOREIGN KEY (tenant_id, tenant_id) REFERENCES tenants(tenant_id, id);'
		'users users_tenant_id_email_key UNIQUE (tenant_id, email);'
		'users users_tenant_id_id_key UNIQUE (tenant_id, id);'
		'users users_tenant_id_phone_e164_key UNIQUE (tenant_id, phone_e164)' THEN
		RAISE EXCEPTION 'users / user_credentials: keys are %', got;
	END IF;
	-- The hash is in user_credentials only: no credential-like column on users.
	SELECT string_agg(attname, ',') INTO got FROM pg_attribute
	 WHERE attrelid = 'public.users'::regclass AND attnum > 0 AND NOT attisdropped
	   AND (attname LIKE '%password%' OR attname LIKE '%hash%' OR attname LIKE '%secret%');
	IF got IS NOT NULL THEN RAISE EXCEPTION 'users: credential columns %', got; END IF;

	-- 2. users constraints, in two fresh tenants.
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'S105a A', 's-' || replace(a::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ua, a, 'Chủ A', 'owner@spa.vn');
	SELECT count(*) INTO n FROM users WHERE id = ua AND status = 'invited' AND disabled_at IS NULL
	   AND last_login_at IS NULL AND phone_e164 IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'users: defaults differ'; END IF;
	INSERT INTO users (id, tenant_id, full_name, phone_e164, status) VALUES (gen_random_uuid(), a, 'Sale A', '+84901234567', 'active');
	UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = ua;
	FOREACH stmt IN ARRAY ARRAY[
		format('INSERT INTO users (id, tenant_id, full_name) VALUES (gen_random_uuid(), %L, ''No id'')', a),
		format('INSERT INTO users (id, tenant_id, full_name, email) VALUES (gen_random_uuid(), %L, ''Up'', ''Up@spa.vn'')', a),
		format('INSERT INTO users (id, tenant_id, full_name, email) VALUES (gen_random_uuid(), %L, ''No at'', ''nobody'')', a),
		format('INSERT INTO users (id, tenant_id, full_name, phone_e164) VALUES (gen_random_uuid(), %L, ''Local'', ''0901234567'')', a),
		format('INSERT INTO users (id, tenant_id, full_name, email) VALUES (gen_random_uuid(), %L, ''  '', ''blank@spa.vn'')', a),
		format('INSERT INTO users (id, tenant_id, full_name, email, status) VALUES (gen_random_uuid(), %L, ''X'', ''x@spa.vn'', ''owner'')', a),
		format('INSERT INTO users (id, tenant_id, full_name, email, status) VALUES (gen_random_uuid(), %L, ''X'', ''y@spa.vn'', ''disabled'')', a),
		format('UPDATE users SET disabled_at = NULL WHERE id = %L', ua),
		format('UPDATE users SET status = ''active'' WHERE id = %L', ua)] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN
			RAISE EXCEPTION 'users: [%] expected 23514, got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;
	FOREACH stmt IN ARRAY ARRAY[
		format('INSERT INTO users (id, tenant_id, full_name, email) VALUES (gen_random_uuid(), %L, ''Dup'', ''owner@spa.vn'')', a),
		format('INSERT INTO users (id, tenant_id, full_name, phone_e164) VALUES (gen_random_uuid(), %L, ''Dup'', ''+84901234567'')', a)] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23505' THEN
			RAISE EXCEPTION 'users: [%] expected 23505, got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;
	-- The same email and phone are valid in another tenant (no global user, erd.md §7 decision 1).
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'S105a B', 's-' || replace(b::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email, phone_e164) VALUES (ub, b, 'Chủ B', 'owner@spa.vn', '+84901234567');

	-- 3. user_credentials constraints. B's user, invited, has no credential row yet: valid.
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO user_credentials (tenant_id, user_id, password_hash) VALUES (a, ua, hash);
	SELECT count(*) INTO n FROM user_credentials
	 WHERE user_id = ua AND failed_count = 0 AND lockout_level = 0 AND locked_until IS NULL
	   AND password_changed_at IS NOT NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'user_credentials: defaults differ'; END IF;
	FOREACH stmt IN ARRAY ARRAY[
		'UPDATE user_credentials SET password_hash = ''plaintext''',
		'UPDATE user_credentials SET password_hash = ''$2b$12$bcrypt''',
		'UPDATE user_credentials SET failed_count = -1',
		'UPDATE user_credentials SET lockout_level = -1'] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN
			RAISE EXCEPTION 'user_credentials: [%] expected 23514, got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;
	FOREACH stmt IN ARRAY ARRAY[
		format('INSERT INTO user_credentials (tenant_id, user_id, password_hash) VALUES (%L, %L, NULL)', a, ua),
		format('INSERT INTO user_credentials (tenant_id, user_id, password_hash, failed_count) VALUES (%L, %L, %L, NULL)', a, ua, hash)] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23502' THEN
			RAISE EXCEPTION 'user_credentials: [%] expected 23502, got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;
	state := NULL;
	BEGIN INSERT INTO user_credentials (tenant_id, user_id, password_hash) VALUES (a, ua, hash);
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23505' THEN
		RAISE EXCEPTION 'user_credentials: second row expected 23505, got %', coalesce(state, 'success');
	END IF;
	-- Tenant A's row pointing at tenant B's user: the composite FK refuses it (23503).
	state := NULL;
	BEGIN INSERT INTO user_credentials (tenant_id, user_id, password_hash) VALUES (a, ub, hash);
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23503' THEN
		RAISE EXCEPTION 'user_credentials: cross-tenant user expected 23503, got %', coalesce(state, 'success');
	END IF;
	-- A user with a credential cannot be deleted from under it (no cascade).
	state := NULL;
	BEGIN DELETE FROM users WHERE id = ua;
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23503' THEN
		RAISE EXCEPTION 'users: deleting a user with a credential expected 23503, got %', coalesce(state, 'success');
	END IF;
	PERFORM set_config('app.tenant_id', '', true);

	RAISE NOTICE 'users-credentials: FORCE RLS + tenant policy, keys, exact ACL, no hash on users; identifier, email, phone, status, disabled_at, per-tenant uniqueness; argon2id hash, counters, one row per user, cross-tenant FK';
END
$suite$;

ROLLBACK;
