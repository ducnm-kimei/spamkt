-- S1-06a owner-side suite (migration 0017; docs/plan/erd.md §2 and §4; CLAUDE.md invariants 1, 3
-- and 7), run as spa_migrator in the Compose migrate service, in one transaction that is always
-- rolled back (ROLLBACK at the end, or psql stopping on the first failure). Tenant rows only under
-- their own app.tenant_id (FORCE RLS applies to the owner too). spa_app's view is in
-- test/isolation/session-storage.test.ts.
--   1. Catalog, per table: ENABLE + FORCE RLS, exactly the tenant_isolation policy; table ACL
--      spa_app SELECT, INSERT, DELETE and the exact column UPDATE grants; nothing for spa_platform,
--      spa_relay or PUBLIC. Keys (tenant-scoped digest uniqueness), tenant-leading FKs (cascade
--      from the session only), the partial active-session index, the expiry and cascade indexes,
--      the FK and expiry indexes, the keep_once_set and delete_guard triggers (plain SECURITY
--      INVOKER, fixed search_path).
--   2. user_sessions constraints: revoke reasons, revoked_at exactly with a reason, idle expiry
--      within the absolute one, device_label 1..80 characters; a revocation is final (later writes
--      keep the first values).
--   3. refresh_tokens constraints: 32-byte digest, expiry after issue, digest unique per tenant
--      (the same digest is fine in another tenant); used_at keeps its first value. keep_once_set
--      fails closed on a missing argument (22023) or an unknown column (42703).
--   4. FKs refuse another tenant's user and session; a user with sessions cannot be deleted.
--      Delete guards (42501): a live session and an unexpired token of a live session stay; an
--      expired token, a token of a revoked session, an expired session go. A bulk revoke over a
--      mix keeps the first reason; deleting a revoked session cascades to its tokens only.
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
	sa uuid := gen_random_uuid();
	sa2 uuid := gen_random_uuid();
	sb uuid := gen_random_uuid();
	h1 constant bytea := sha256('token-1'::bytea);
	h2 constant bytea := sha256('token-2'::bytea);
	h3 constant bytea := sha256('token-3'::bytea);
	expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
	got text;
	n int;
	state text;
	stmt text;
	priv text;
	role text;
	cases text[];
	expected text[];
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'session-storage suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	FOREACH tbl IN ARRAY ARRAY['public.user_sessions'::regclass, 'public.refresh_tokens'::regclass] LOOP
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
	         WHERE c.oid IN ('public.user_sessions'::regclass, 'public.refresh_tokens'::regclass)) AS acl;
	IF got IS DISTINCT FROM
		'refresh_tokens.updated_at:spa_app:UPDATE,refresh_tokens.used_at:spa_app:UPDATE,'
		'user_sessions.idle_expires_at:spa_app:UPDATE,user_sessions.last_ip:spa_app:UPDATE,'
		'user_sessions.last_seen_at:spa_app:UPDATE,user_sessions.revoke_reason:spa_app:UPDATE,'
		'user_sessions.revoked_at:spa_app:UPDATE,user_sessions.updated_at:spa_app:UPDATE' THEN
		RAISE EXCEPTION 'user_sessions / refresh_tokens: column ACL is %', got;
	END IF;
	SELECT string_agg(conname || ' ' || pg_get_constraintdef(oid), ';' ORDER BY conname COLLATE "C") INTO got
	  FROM pg_constraint
	 WHERE conrelid IN ('public.user_sessions'::regclass, 'public.refresh_tokens'::regclass) AND contype IN ('f', 'p', 'u');
	IF got IS DISTINCT FROM
		'refresh_tokens_pkey PRIMARY KEY (id);'
		'refresh_tokens_session_fk FOREIGN KEY (tenant_id, session_id) REFERENCES user_sessions(tenant_id, id) ON DELETE CASCADE;'
		'refresh_tokens_tenant_id_id_key UNIQUE (tenant_id, id);'
		'refresh_tokens_tenant_id_token_hash_key UNIQUE (tenant_id, token_hash);'
		'user_sessions_pkey PRIMARY KEY (id);'
		'user_sessions_tenant_id_id_key UNIQUE (tenant_id, id);'
		-- S3-05a, migration 0048: target of the push_subscriptions (session, user) FK.
		'user_sessions_tenant_id_id_user_id_key UNIQUE (tenant_id, id, user_id);'
		'user_sessions_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)' THEN
		RAISE EXCEPTION 'user_sessions / refresh_tokens: keys are %', got;
	END IF;
	SELECT string_agg(pg_get_indexdef(indexrelid), ';' ORDER BY indexrelid::regclass::text COLLATE "C") INTO got
	  FROM pg_index WHERE indrelid IN ('public.user_sessions'::regclass, 'public.refresh_tokens'::regclass)
	   AND NOT indisunique;
	IF got IS DISTINCT FROM
		'CREATE INDEX refresh_tokens_expires_idx ON public.refresh_tokens USING btree (tenant_id, expires_at);'
		'CREATE INDEX refresh_tokens_session_idx ON public.refresh_tokens USING btree (tenant_id, session_id);'
		'CREATE INDEX user_sessions_active_idx ON public.user_sessions USING btree (tenant_id, user_id) WHERE (revoked_at IS NULL);'
		'CREATE INDEX user_sessions_expires_idx ON public.user_sessions USING btree (tenant_id, expires_at);'
		'CREATE INDEX user_sessions_user_idx ON public.user_sessions USING btree (tenant_id, user_id)' THEN
		RAISE EXCEPTION 'user_sessions / refresh_tokens: indexes are %', got;
	END IF;
	SELECT string_agg(t.tgrelid::regclass::text || '.' || t.tgname || ':' || p.oid::regprocedure::text || ':' ||
	                  p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '') || ':' ||
	                  pg_get_userbyid(p.proowner), ';' ORDER BY t.tgname COLLATE "C", t.tgrelid::regclass::text COLLATE "C")
	  INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
	 WHERE t.tgrelid IN ('public.user_sessions'::regclass, 'public.refresh_tokens'::regclass) AND NOT t.tgisinternal;
	IF got IS DISTINCT FROM
		'refresh_tokens.delete_guard:refresh_tokens_delete_guard():false:search_path=pg_catalog:spa_migrator;'
		'user_sessions.delete_guard:user_sessions_delete_guard():false:search_path=pg_catalog:spa_migrator;'
		'user_sessions.revocation_final:keep_once_set():false:search_path=pg_catalog:spa_migrator;'
		'refresh_tokens.used_final:keep_once_set():false:search_path=pg_catalog:spa_migrator' THEN
		RAISE EXCEPTION 'user_sessions / refresh_tokens: triggers are %', got;
	END IF;

	-- Two tenants with one user each; B gets a session and a token with A's digest.
	PERFORM set_config('app.tenant_id', b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'S106a B', 's-' || replace(b::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ub, b, 'Chủ B', 'owner@spa.vn');
	INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at)
		VALUES (sb, b, ub, now() + interval '30 days', now() + interval '90 days');
	INSERT INTO refresh_tokens (tenant_id, id, session_id, token_hash, expires_at)
		VALUES (b, gen_random_uuid(), sb, h1, now() + interval '30 days');
	PERFORM set_config('app.tenant_id', a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'S106a A', 's-' || replace(a::text, '-', ''));
	INSERT INTO users (id, tenant_id, full_name, email) VALUES (ua, a, 'Chủ A', 'owner@spa.vn');

	-- 2. user_sessions constraints.
	INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at, device_label, last_ip)
		VALUES (sa, a, ua, now() + interval '30 days', now() + interval '90 days', 'iPhone · Safari', '203.0.113.7');
	SELECT count(*) INTO n FROM user_sessions
	 WHERE id = sa AND last_seen_at = now() AND revoked_at IS NULL AND revoke_reason IS NULL AND otp_verified_at IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'user_sessions: defaults differ'; END IF;
	INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at, device_label)
		VALUES (sa2, a, ua, now() + interval '1 day', now() + interval '1 day', repeat('x', 80));
	cases := ARRAY[
		format('UPDATE user_sessions SET revoked_at = now(), revoke_reason = ''logout'' WHERE id = %L', sa),
		format('UPDATE user_sessions SET revoked_at = now() WHERE id = %L', sa),
		format('UPDATE user_sessions SET revoke_reason = ''self'' WHERE id = %L', sa),
		format('UPDATE user_sessions SET idle_expires_at = expires_at + interval ''1 second'' WHERE id = %L', sa),
		format('UPDATE user_sessions SET device_label = repeat(''x'', 81) WHERE id = %L', sa),
		format('UPDATE user_sessions SET device_label = '''' WHERE id = %L', sa),
		format('INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at) VALUES (gen_random_uuid(), %L, %L, NULL, now())', a, ua),
		format('INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at) VALUES (gen_random_uuid(), %L, %L, now(), NULL)', a, ua)];
	expected := ARRAY['23514', '23514', '23514', '23514', '23514', '23514', '23502', '23502'];
	FOR i IN 1 .. array_length(cases, 1) LOOP
		state := NULL;
		BEGIN EXECUTE cases[i]; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM expected[i] THEN
			RAISE EXCEPTION 'user_sessions: [%] expected %, got %', cases[i], expected[i], coalesce(state, 'success');
		END IF;
	END LOOP;
	-- A revocation is final: activity may still be written; undoing or rewording it is ignored.
	UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'self' WHERE id = sa2;
	UPDATE user_sessions SET last_seen_at = now() - interval '1 hour', revoked_at = NULL, revoke_reason = NULL WHERE id = sa2;
	UPDATE user_sessions SET revoke_reason = 'manager' WHERE id = sa2;
	UPDATE user_sessions SET revoked_at = now() - interval '1 day', revoke_reason = 'manager' WHERE id = sa2;
	SELECT count(*) INTO n FROM user_sessions
	 WHERE id = sa2 AND revoked_at = now() AND revoke_reason = 'self' AND last_seen_at = now() - interval '1 hour';
	IF n <> 1 THEN RAISE EXCEPTION 'user_sessions: a revocation was undone or reworded'; END IF;

	-- 3. refresh_tokens constraints. A's first token reuses B's digest: unique per tenant only.
	INSERT INTO refresh_tokens (tenant_id, id, session_id, token_hash, expires_at)
		VALUES (a, gen_random_uuid(), sa, h1, now() + interval '30 days'),
		       (a, gen_random_uuid(), sa, h2, now() + interval '30 days'),
		       (a, gen_random_uuid(), sa2, h3, now() + interval '1 day');
	SELECT count(*) INTO n FROM refresh_tokens WHERE token_hash = h1 AND issued_at = now() AND used_at IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'refresh_tokens: defaults differ'; END IF;
	cases := ARRAY[
		format('INSERT INTO refresh_tokens (tenant_id, id, session_id, token_hash, expires_at) VALUES (%L, gen_random_uuid(), %L, %L, now() + interval ''1 day'')', a, sa, substring(h3 from 2)),
		format('INSERT INTO refresh_tokens (tenant_id, id, session_id, token_hash, expires_at) VALUES (%L, gen_random_uuid(), %L, %L, now() + interval ''1 day'')', a, sa, h3 || '\x00'::bytea),
		format('INSERT INTO refresh_tokens (tenant_id, id, session_id, token_hash, expires_at) VALUES (%L, gen_random_uuid(), %L, %L, now())', a, sa, sha256('t4'::bytea)),
		format('INSERT INTO refresh_tokens (tenant_id, id, session_id, token_hash, expires_at) VALUES (%L, gen_random_uuid(), %L, NULL, now() + interval ''1 day'')', a, sa),
		format('INSERT INTO refresh_tokens (tenant_id, id, session_id, token_hash, expires_at) VALUES (%L, gen_random_uuid(), %L, %L, now() + interval ''1 day'')', a, sa, h2),
		format('INSERT INTO refresh_tokens (tenant_id, id, session_id, token_hash, expires_at) VALUES (%L, gen_random_uuid(), %L, %L, now() + interval ''1 day'')', a, sb, sha256('t5'::bytea))];
	expected := ARRAY['23514', '23514', '23514', '23502', '23505', '23503'];
	FOR i IN 1 .. array_length(cases, 1) LOOP
		state := NULL;
		BEGIN EXECUTE cases[i]; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM expected[i] THEN
			RAISE EXCEPTION 'refresh_tokens: [%] expected %, got %', cases[i], expected[i], coalesce(state, 'success');
		END IF;
	END LOOP;
	-- used_at keeps its first value; clearing or moving it is ignored.
	UPDATE refresh_tokens SET used_at = now() WHERE token_hash = h2;
	UPDATE refresh_tokens SET used_at = NULL WHERE token_hash = h2;
	UPDATE refresh_tokens SET used_at = now() - interval '1 day' WHERE token_hash = h2;
	SELECT count(*) INTO n FROM refresh_tokens WHERE token_hash = h2 AND used_at = now();
	IF n <> 1 THEN RAISE EXCEPTION 'refresh_tokens: used_at was cleared or moved'; END IF;
	-- keep_once_set fails closed on a misconfigured trigger (dropped again; all rolled back).
	CREATE TRIGGER "bad_column" BEFORE UPDATE ON refresh_tokens FOR EACH ROW EXECUTE FUNCTION keep_once_set('usedat');
	state := NULL;
	BEGIN UPDATE refresh_tokens SET used_at = used_at; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
	IF state IS DISTINCT FROM '42703' THEN
		RAISE EXCEPTION 'keep_once_set: unknown column expected 42703, got %', coalesce(state, 'success');
	END IF;
	DROP TRIGGER "bad_column" ON refresh_tokens;
	CREATE TRIGGER "no_argument" BEFORE UPDATE ON refresh_tokens FOR EACH ROW EXECUTE FUNCTION keep_once_set();
	state := NULL;
	BEGIN UPDATE refresh_tokens SET used_at = used_at; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
	IF state IS DISTINCT FROM '22023' THEN
		RAISE EXCEPTION 'keep_once_set: no argument expected 22023, got %', coalesce(state, 'success');
	END IF;
	DROP TRIGGER "no_argument" ON refresh_tokens;

	-- 4. Cross-tenant user (23503), user with sessions not deletable (23503), cascade by session.
	FOREACH stmt IN ARRAY ARRAY[
		format('INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at) VALUES (gen_random_uuid(), %L, %L, now(), now())', a, ub),
		format('DELETE FROM users WHERE id = %L', ua)] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23503' THEN
			RAISE EXCEPTION 'user_sessions: [%] expected 23503, got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;
	-- Delete guards: sa is live (h1, h2 unexpired), sa2 is revoked (h3).
	FOREACH stmt IN ARRAY ARRAY[
		format('DELETE FROM user_sessions WHERE id = %L', sa),
		format('DELETE FROM refresh_tokens WHERE token_hash = %L', h1)] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '42501' THEN
			RAISE EXCEPTION 'delete guard: [%] expected 42501, got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;
	INSERT INTO refresh_tokens (tenant_id, id, session_id, token_hash, issued_at, expires_at)
		VALUES (a, gen_random_uuid(), sa, sha256('expired'::bytea), now() - interval '2 days', now() - interval '1 day');
	DELETE FROM refresh_tokens WHERE token_hash IN (sha256('expired'::bytea), h3);
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 2 THEN RAISE EXCEPTION 'delete guard: expired / revoked-session tokens deleted %', n; END IF;
	INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at, created_at)
		VALUES (gen_random_uuid(), a, ua, now() - interval '1 day', now() - interval '1 day', now() - interval '91 days');
	DELETE FROM user_sessions WHERE expires_at < now();
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 1 THEN RAISE EXCEPTION 'delete guard: expired session deleted %', n; END IF;
	-- A bulk revoke over a revoked (sa2) and a live (sa) session succeeds and keeps sa2's reason.
	UPDATE user_sessions SET revoked_at = now() - interval '1 minute', revoke_reason = 'user_disabled' WHERE user_id = ua;
	SELECT string_agg(revoke_reason, ',' ORDER BY (id = sa)) INTO got FROM user_sessions;
	IF got IS DISTINCT FROM 'self,user_disabled' THEN RAISE EXCEPTION 'bulk revoke: reasons are %', got; END IF;
	DELETE FROM user_sessions WHERE id = sa;
	SELECT count(*) INTO n FROM refresh_tokens;
	IF n <> 0 THEN RAISE EXCEPTION 'refresh_tokens: deleting a revoked session kept % tokens', n; END IF;
	PERFORM set_config('app.tenant_id', b::text, true);
	SELECT count(*) INTO n FROM refresh_tokens WHERE session_id = sb AND token_hash = h1;
	IF n <> 1 THEN RAISE EXCEPTION 'refresh_tokens: deleting an A session touched B'; END IF;
	PERFORM set_config('app.tenant_id', '', true);

	RAISE NOTICE 'session-storage: FORCE RLS + tenant policy, exact ACL, keys, indexes, triggers; revoke reasons, expiry order, device label, final revocation; 32-byte digest unique per tenant, final used_at, fail-closed arguments; delete guards, bulk revoke; cross-tenant FKs, cascade by session only';
END
$suite$;

ROLLBACK;
