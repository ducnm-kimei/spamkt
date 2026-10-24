-- S1-06b owner-side suite (migration 0018; docs/plan/erd.md §2 and §4; US-TEN-04, 05; CLAUDE.md
-- invariants 1, 3 and 7), run as spa_migrator in the Compose migrate service, in one transaction
-- that is always rolled back (ROLLBACK at the end, or psql stopping on the first failure). Tenant
-- rows only under their own app.tenant_id (FORCE RLS applies to the owner too). spa_app's view is
-- in test/isolation/credential-token-storage.test.ts.
--   1. Catalog, per table: ENABLE + FORCE RLS, exactly the tenant_isolation policy; table ACL
--      spa_app SELECT, INSERT, DELETE and the exact column UPDATE grants; nothing for spa_platform,
--      spa_relay or PUBLIC. Keys, tenant-leading FKs, the live-link partial unique index, FK and
--      expiry indexes, the triggers (plain SECURITY INVOKER, fixed search_path).
--   2. user_credential_tokens: purpose, 32-byte digest unique per tenant (fine in another tenant),
--      expiry after creation, one live link per user and purpose (a new one after consuming the
--      old), consumed_at kept once, cross-tenant user and creator refused, delete guard.
--   3. otp_challenges (dormant): 32-byte digest, channel key format, attempts 0..5, resends 0..3,
--      counters never go down, one challenge per draft, cross-tenant user refused, consumed_at kept
--      once, delete guard.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	tbl regclass;
	a uuid := gen_random_uuid();
	b uuid := gen_random_uuid();
	ua uuid := gen_random_uuid();
	ua2 uuid := gen_random_uuid();
	ub uuid := gen_random_uuid();
	draft uuid := gen_random_uuid();
	h1 constant bytea := sha256('link-1'::bytea);
	h2 constant bytea := sha256('link-2'::bytea);
	h3 constant bytea := sha256('link-3'::bytea);
	code constant bytea := sha256('code'::bytea);
	expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
	tables constant regclass[] := ARRAY['public.user_credential_tokens'::regclass, 'public.otp_challenges'::regclass];
	got text;
	n int;
	state text;
	priv text;
	role text;
	cases text[];
	expected text[];
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'credential-token-storage suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	FOREACH tbl IN ARRAY tables LOOP
		SELECT count(*) INTO n FROM pg_class
		 WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
		   AND pg_get_userbyid(relowner) = 'spa_migrator';
		IF n <> 1 THEN RAISE EXCEPTION '%: owner spa_migrator with ENABLE + FORCE RLS missing', tbl; END IF;
		SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
		                  polroles::regrole[]::text || ':' ||
		                  pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
		  INTO got FROM pg_policy WHERE polrelid = tbl;
		IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
		SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
		  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
		               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
		          FROM pg_class c, aclexplode(c.relacl) a
		         WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
		IF got IS DISTINCT FROM 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT' THEN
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
	SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
	  FROM (SELECT c.relname || '.' || col.attname || ':' || pg_get_userbyid(a.grantee) || ':' ||
	               a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_class c JOIN pg_attribute col ON col.attrelid = c.oid, aclexplode(col.attacl) a
	         WHERE c.oid = ANY (tables)) AS acl;
	IF got IS DISTINCT FROM
		'otp_challenges.attempts:spa_app:UPDATE,otp_challenges.code_hash:spa_app:UPDATE,'
		'otp_challenges.consumed_at:spa_app:UPDATE,otp_challenges.expires_at:spa_app:UPDATE,'
		'otp_challenges.resend_count:spa_app:UPDATE,otp_challenges.updated_at:spa_app:UPDATE,'
		'user_credential_tokens.consumed_at:spa_app:UPDATE,user_credential_tokens.updated_at:spa_app:UPDATE' THEN
		RAISE EXCEPTION 'user_credential_tokens / otp_challenges: column ACL is %', got;
	END IF;
	SELECT string_agg(conname || ' ' || pg_get_constraintdef(oid), ';' ORDER BY conname COLLATE "C") INTO got
	  FROM pg_constraint WHERE conrelid = ANY (tables) AND contype IN ('f', 'p', 'u');
	IF got IS DISTINCT FROM
		'otp_challenges_pkey PRIMARY KEY (id);'
		'otp_challenges_session_draft_key UNIQUE (tenant_id, session_draft_id);'
		'otp_challenges_tenant_id_id_key UNIQUE (tenant_id, id);'
		'otp_challenges_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id);'
		'user_credential_tokens_created_by_fk FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id);'
		'user_credential_tokens_pkey PRIMARY KEY (id);'
		'user_credential_tokens_tenant_id_id_key UNIQUE (tenant_id, id);'
		'user_credential_tokens_tenant_id_token_hash_key UNIQUE (tenant_id, token_hash);'
		'user_credential_tokens_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)' THEN
		RAISE EXCEPTION 'user_credential_tokens / otp_challenges: keys are %', got;
	END IF;
	-- Indexes that back no constraint.
	SELECT string_agg(pg_get_indexdef(i.indexrelid), ';' ORDER BY i.indexrelid::regclass::text COLLATE "C") INTO got
	  FROM pg_index i WHERE i.indrelid = ANY (tables)
	   AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid);
	IF got IS DISTINCT FROM
		'CREATE INDEX otp_challenges_expires_idx ON public.otp_challenges USING btree (tenant_id, expires_at);'
		'CREATE INDEX otp_challenges_user_idx ON public.otp_challenges USING btree (tenant_id, user_id);'
		'CREATE INDEX user_credential_tokens_created_by_idx ON public.user_credential_tokens USING btree (tenant_id, created_by);'
		'CREATE INDEX user_credential_tokens_expires_idx ON public.user_credential_tokens USING btree (tenant_id, expires_at);'
		'CREATE UNIQUE INDEX user_credential_tokens_live_key ON public.user_credential_tokens USING btree (tenant_id, user_id, purpose) WHERE (consumed_at IS NULL);'
		'CREATE INDEX user_credential_tokens_user_idx ON public.user_credential_tokens USING btree (tenant_id, user_id)' THEN
		RAISE EXCEPTION 'user_credential_tokens / otp_challenges: indexes are %', got;
	END IF;
	SELECT string_agg(t.tgrelid::regclass::text || '.' || t.tgname || ':' || p.oid::regprocedure::text || ':' ||
	                  p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '') || ':' ||
	                  pg_get_userbyid(p.proowner), ';' ORDER BY t.tgname COLLATE "C", t.tgrelid::regclass::text COLLATE "C")
	  INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
	 WHERE t.tgrelid = ANY (tables) AND NOT t.tgisinternal;
	IF got IS DISTINCT FROM
		'otp_challenges.consumed_final:keep_once_set():false:search_path=pg_catalog:spa_migrator;'
		'user_credential_tokens.consumed_final:keep_once_set():false:search_path=pg_catalog:spa_migrator;'
		'otp_challenges.counters_monotonic:otp_challenges_counters_monotonic():false:search_path=pg_catalog:spa_migrator;'
		'otp_challenges.delete_guard:refuse_live_delete():false:search_path=pg_catalog:spa_migrator;'
		'user_credential_tokens.delete_guard:refuse_live_delete():false:search_path=pg_catalog:spa_migrator' THEN
		RAISE EXCEPTION 'user_credential_tokens / otp_challenges: triggers are %', got;
	END IF;

	-- Two tenants; B holds a link with A's first digest.
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'S106b B', 's-' || replace(b::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ub, b, 'Chủ B', 'owner@spa.vn');
	INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at)
		VALUES (gen_random_uuid(), b, ub, 'activation', h1, now() + interval '72 hours');
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'S106b A', 's-' || replace(a::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ua, a, 'Chủ A', 'owner@spa.vn'),
		(ua2, a, 'Sale A', 'sale@spa.vn');

	-- 2. user_credential_tokens.
	INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at)
		VALUES (gen_random_uuid(), a, ua2, 'activation', h1, now() + interval '72 hours');
	INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at, created_by)
		VALUES (gen_random_uuid(), a, ua2, 'password_reset', h2, now() + interval '1 hour', ua);
	SELECT count(*) INTO n FROM user_credential_tokens WHERE consumed_at IS NULL AND created_at = now();
	IF n <> 2 THEN RAISE EXCEPTION 'user_credential_tokens: defaults differ'; END IF;
	cases := ARRAY[
		format('INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at) VALUES (gen_random_uuid(), %L, %L, ''login'', %L, now() + interval ''1 hour'')', a, ua, h3),
		format('INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at) VALUES (gen_random_uuid(), %L, %L, ''activation'', %L, now() + interval ''1 hour'')', a, ua, substring(h3 from 2)),
		format('INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at) VALUES (gen_random_uuid(), %L, %L, ''activation'', %L, now())', a, ua, h3),
		format('INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at) VALUES (gen_random_uuid(), %L, %L, ''activation'', NULL, now() + interval ''1 hour'')', a, ua),
		format('INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at) VALUES (gen_random_uuid(), %L, %L, ''activation'', %L, now() + interval ''1 hour'')', a, ua2, h3),
		format('INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at) VALUES (gen_random_uuid(), %L, %L, ''activation'', %L, now() + interval ''1 hour'')', a, ua, h2),
		format('INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at) VALUES (gen_random_uuid(), %L, %L, ''activation'', %L, now() + interval ''1 hour'')', a, ub, h3),
		format('INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at, created_by) VALUES (gen_random_uuid(), %L, %L, ''activation'', %L, now() + interval ''1 hour'', %L)', a, ua, h3, ub),
		format('DELETE FROM user_credential_tokens WHERE token_hash = %L', h1)];
	expected := ARRAY['23514', '23514', '23514', '23502', '23505', '23505', '23503', '23503', '42501'];
	FOR i IN 1 .. array_length(cases, 1) LOOP
		state := NULL;
		BEGIN EXECUTE cases[i]; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM expected[i] THEN
			RAISE EXCEPTION 'user_credential_tokens: [%] expected %, got %', cases[i], expected[i], coalesce(state, 'success');
		END IF;
	END LOOP;
	-- Supersede: consume the live activation link, then issue a new one; the old one stays consumed.
	UPDATE user_credential_tokens SET consumed_at = now() WHERE user_id = ua2 AND purpose = 'activation' AND consumed_at IS NULL;
	INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at, created_by)
		VALUES (gen_random_uuid(), a, ua2, 'activation', h3, now() + interval '72 hours', ua);
	UPDATE user_credential_tokens SET consumed_at = NULL WHERE token_hash = h1;
	UPDATE user_credential_tokens SET consumed_at = now() - interval '1 day' WHERE token_hash = h1;
	SELECT count(*) INTO n FROM user_credential_tokens WHERE token_hash = h1 AND consumed_at = now();
	IF n <> 1 THEN RAISE EXCEPTION 'user_credential_tokens: consumed_at was cleared or moved'; END IF;
	-- Delete guard: the consumed link and an expired one go; the live ones stay.
	INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at, created_at)
		VALUES (gen_random_uuid(), a, ua, 'password_reset', sha256('old'::bytea), now() - interval '1 day', now() - interval '2 days');
	DELETE FROM user_credential_tokens WHERE token_hash IN (h1, sha256('old'::bytea));
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 2 THEN RAISE EXCEPTION 'user_credential_tokens: consumed / expired rows deleted %', n; END IF;
	SELECT string_agg(encode(token_hash, 'hex'), ',' ORDER BY token_hash) INTO got FROM user_credential_tokens;
	IF got IS DISTINCT FROM (SELECT string_agg(encode(h, 'hex'), ',' ORDER BY h) FROM unnest(ARRAY[h2, h3]) AS h) THEN
		RAISE EXCEPTION 'user_credential_tokens: A keeps %', got;
	END IF;

	-- 3. otp_challenges (dormant).
	INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at)
		VALUES (gen_random_uuid(), a, ua, draft, code, 'fake', now() + interval '5 minutes');
	SELECT count(*) INTO n FROM otp_challenges WHERE attempts = 0 AND resend_count = 0 AND consumed_at IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'otp_challenges: defaults differ'; END IF;
	cases := ARRAY[
		format('INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at) VALUES (gen_random_uuid(), %L, %L, gen_random_uuid(), %L, ''fake'', now() + interval ''5 minutes'')', a, ua, substring(code from 2)),
		format('INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at) VALUES (gen_random_uuid(), %L, %L, gen_random_uuid(), %L, ''SMS'', now() + interval ''5 minutes'')', a, ua, code),
		format('INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at) VALUES (gen_random_uuid(), %L, %L, gen_random_uuid(), %L, '''', now() + interval ''5 minutes'')', a, ua, code),
		format('INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at, attempts) VALUES (gen_random_uuid(), %L, %L, gen_random_uuid(), %L, ''fake'', now() + interval ''5 minutes'', -1)', a, ua, code),
		format('INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at) VALUES (gen_random_uuid(), %L, %L, gen_random_uuid(), %L, ''fake'', now())', a, ua, code),
		'UPDATE otp_challenges SET attempts = 6',
		'UPDATE otp_challenges SET resend_count = 4',
		format('INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at) VALUES (gen_random_uuid(), %L, %L, gen_random_uuid(), NULL, ''fake'', now() + interval ''5 minutes'')', a, ua),
		format('INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at) VALUES (gen_random_uuid(), %L, %L, %L, %L, ''fake'', now() + interval ''5 minutes'')', a, ua, draft, code),
		format('INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at) VALUES (gen_random_uuid(), %L, %L, gen_random_uuid(), %L, ''fake'', now() + interval ''5 minutes'')', a, ub, code),
		'DELETE FROM otp_challenges'];
	expected := ARRAY['23514', '23514', '23514', '23514', '23514', '23514', '23514', '23502', '23505', '23503', '42501'];
	FOR i IN 1 .. array_length(cases, 1) LOOP
		state := NULL;
		BEGIN EXECUTE cases[i]; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM expected[i] THEN
			RAISE EXCEPTION 'otp_challenges: [%] expected %, got %', cases[i], expected[i], coalesce(state, 'success');
		END IF;
	END LOOP;
	-- Counters go up to their caps, never down; a resend replaces the code and expiry.
	UPDATE otp_challenges SET attempts = 5, resend_count = 3, code_hash = sha256('code-2'::bytea), expires_at = now() + interval '10 minutes';
	cases := ARRAY['UPDATE otp_challenges SET attempts = 4', 'UPDATE otp_challenges SET resend_count = 0',
		'UPDATE otp_challenges SET attempts = 0, resend_count = 0'];
	FOR i IN 1 .. array_length(cases, 1) LOOP
		state := NULL;
		BEGIN EXECUTE cases[i]; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '42501' THEN
			RAISE EXCEPTION 'otp_challenges: [%] expected 42501, got %', cases[i], coalesce(state, 'success');
		END IF;
	END LOOP;
	-- consumed_at kept once; a consumed challenge can be deleted.
	UPDATE otp_challenges SET consumed_at = now();
	UPDATE otp_challenges SET consumed_at = NULL;
	SELECT count(*) INTO n FROM otp_challenges WHERE consumed_at = now() AND attempts = 5 AND resend_count = 3;
	IF n <> 1 THEN RAISE EXCEPTION 'otp_challenges: consumed_at was cleared or counters changed'; END IF;
	DELETE FROM otp_challenges;
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 1 THEN RAISE EXCEPTION 'otp_challenges: consumed challenge deleted %', n; END IF;

	-- B is unchanged.
	PERFORM set_config('app.tenant_id', b::text, true);
	SELECT count(*) INTO n FROM user_credential_tokens WHERE token_hash = h1 AND consumed_at IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'user_credential_tokens: A touched B'; END IF;
	PERFORM set_config('app.tenant_id', '', true);

	RAISE NOTICE 'credential-token-storage: FORCE RLS + tenant policy, exact ACL, keys, indexes, triggers; purpose, digest per tenant, expiry, one live link per purpose with supersede, consumed_at kept once, cross-tenant FKs, delete guards; OTP digest, channel key, capped monotonic counters, one per draft';
END
$suite$;

ROLLBACK;
