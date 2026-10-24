-- S1-15a owner-side suite (migration 0020; docs/plan/erd.md §2 and §5; CLAUDE.md invariants 1
-- (exception 3), 7 and 8), run as spa_migrator in the Compose migrate service, in one transaction
-- that is always rolled back (ROLLBACK at the end, or psql stopping on the first failure).
--   1. Catalog, per table: no tenant_id and no RLS, owner spa_migrator; ACL exactly spa_platform's
--      table and column grants (no grant option); nothing for spa_app, spa_relay or PUBLIC, also
--      effectively (has_table_privilege / has_any_column_privilege); the expected triggers.
--   2. platform_admins: lower-case unique email, argon2id hash, TOTP envelope length, status,
--      lockout range; last_totp_step below 2^40 and only moves forward (23514 back or to NULL),
--      unless the same UPDATE replaces totp_secret_enc with other bytes (re-enrolment / reset).
--   3. platform_audit_logs: nullable actor, action format, object before/after, admin FK; UPDATE,
--      DELETE and TRUNCATE fail for the owner too (42501); an audited admin cannot be deleted.
--   4. Sessions and refresh tokens: revoke reasons, revocation with a reason, idle within absolute,
--      revocation and used_at final; 32-byte digest unique across the table, expiry after issue;
--      delete guards and TRUNCATE (42501, owner too), the cascade from an allowed session delete.
-- The runtime roles' side (spa_app denied everything, spa_platform's rights) is
-- test/db/platform-storage.test.ts.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	tbl regclass;
	adm uuid := gen_random_uuid();
	adm2 uuid := gen_random_uuid();
	s_live uuid := gen_random_uuid();
	s_old uuid := gen_random_uuid();
	hash constant text := '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
	enc constant bytea := decode('00000001' || repeat('ab', 48), 'hex');
	h1 constant bytea := sha256('t1'::bytea);
	h2 constant bytea := sha256('t2'::bytea);
	h3 constant bytea := sha256('t3'::bytea);
	got text;
	n int;
	state text;
	stmt text;
	priv text;
	role text;
	expected constant jsonb := jsonb_build_object(
		'platform_admins', jsonb_build_array('spa_platform:INSERT,spa_platform:SELECT',
			'failed_count,full_name,last_login_at,last_totp_step,locked_until,lockout_level,password_hash,status,totp_secret_enc,updated_at:UPDATE',
			'totp_step_forward'),
		'platform_audit_logs', jsonb_build_array('spa_platform:SELECT',
			'action,admin_id,after,before,id,ip,request_id,target_tenant_id:INSERT',
			'append_only,no_truncate'),
		'platform_sessions', jsonb_build_array('spa_platform:DELETE,spa_platform:INSERT,spa_platform:SELECT',
			'idle_expires_at,last_ip,last_seen_at,revoke_reason,revoked_at,updated_at:UPDATE',
			'delete_guard,no_truncate,revocation_final'),
		'platform_refresh_tokens', jsonb_build_array('spa_platform:DELETE,spa_platform:INSERT,spa_platform:SELECT',
			'updated_at,used_at:UPDATE',
			'delete_guard,no_truncate,used_final'));
	t text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'platform-storage suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	FOR t IN SELECT jsonb_object_keys(expected) LOOP
		tbl := ('public.' || t)::regclass;
		SELECT count(*) INTO n FROM pg_class
		 WHERE oid = tbl AND NOT relrowsecurity AND NOT relforcerowsecurity AND relkind = 'r'
		   AND pg_get_userbyid(relowner) = 'spa_migrator';
		IF n <> 1 THEN RAISE EXCEPTION '%: expected a plain table owned by spa_migrator, no RLS', t; END IF;
		SELECT count(*) INTO n FROM pg_attribute WHERE attrelid = tbl AND attname = 'tenant_id';
		IF n <> 0 THEN RAISE EXCEPTION '%: must not have tenant_id', t; END IF;
		SELECT string_agg(e, ',' ORDER BY e) INTO got
		  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
		               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
		          FROM pg_class c, aclexplode(c.relacl) a
		         WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
		IF got IS DISTINCT FROM (expected -> t ->> 0) THEN RAISE EXCEPTION '%: table ACL is %', t, got; END IF;
		SELECT string_agg(DISTINCT pg_get_userbyid(a.grantee), ',') || '/' ||
		       string_agg(at.attname, ',' ORDER BY at.attname) || ':' || string_agg(DISTINCT a.privilege_type, ',')
		  INTO got
		  FROM pg_attribute at, aclexplode(at.attacl) a
		 WHERE at.attrelid = tbl AND a.grantee <> 'spa_migrator'::regrole AND NOT a.is_grantable;
		IF got IS DISTINCT FROM 'spa_platform/' || ((expected -> t ->> 1)) THEN
			RAISE EXCEPTION '%: column ACL is %', t, got;
		END IF;
		SELECT count(*) INTO n FROM pg_attribute at, aclexplode(at.attacl) a
		 WHERE at.attrelid = tbl AND a.is_grantable;
		IF n <> 0 THEN RAISE EXCEPTION '%: column grant option', t; END IF;
		FOREACH role IN ARRAY ARRAY['spa_app', 'spa_relay'] LOOP
			FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
				IF has_table_privilege(role, tbl, priv) THEN RAISE EXCEPTION '%: % has %', t, role, priv; END IF;
			END LOOP;
			FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
				IF has_any_column_privilege(role, tbl, priv) THEN
					RAISE EXCEPTION '%: % has column %', t, role, priv;
				END IF;
			END LOOP;
		END LOOP;
		SELECT string_agg(tgname, ',' ORDER BY tgname) INTO got FROM pg_trigger
		 WHERE tgrelid = tbl AND NOT tgisinternal AND tgenabled = 'O';
		IF got IS DISTINCT FROM (expected -> t ->> 2) THEN RAISE EXCEPTION '%: triggers are %', t, got; END IF;
	END LOOP;
	SELECT count(*) INTO n FROM pg_proc
	 WHERE proname IN ('platform_admins_totp_step_forward', 'platform_audit_logs_append_only',
	                   'platform_sessions_delete_guard', 'platform_refresh_tokens_delete_guard')
	   AND pronamespace = 'public'::regnamespace AND NOT prosecdef
	   AND proconfig = ARRAY['search_path=pg_catalog'];
	IF n <> 4 THEN RAISE EXCEPTION 'platform trigger functions: expected 4 invoker, fixed search_path'; END IF;

	-- 2. platform_admins.
	INSERT INTO platform_admins (id, email, full_name, password_hash, totp_secret_enc)
		VALUES (adm, 'root@example.vn', 'Quản trị', hash, enc),
		       (adm2, 'ops@example.vn', 'Vận hành', hash, enc);
	SELECT count(*) INTO n FROM platform_admins
	 WHERE id = adm AND status = 'active' AND failed_count = 0 AND lockout_level = 0
	   AND last_totp_step IS NULL AND locked_until IS NULL AND last_login_at IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'platform_admins: defaults differ'; END IF;
	FOREACH stmt IN ARRAY ARRAY[
		format('INSERT INTO platform_admins (id, email, full_name, password_hash, totp_secret_enc) VALUES (gen_random_uuid(), %L, %L, %L, %L)',
		       'root@example.vn', 'X', hash, enc)
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23505' THEN RAISE EXCEPTION '[%] expected 23505, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	FOREACH stmt IN ARRAY ARRAY[
		format('UPDATE platform_admins SET email = %L WHERE id = %L', 'Root@example.vn', adm),
		format('UPDATE platform_admins SET email = %L WHERE id = %L', 'root', adm),
		format('UPDATE platform_admins SET email = %L WHERE id = %L', repeat('a', 250) || '@x.vn', adm),
		format('UPDATE platform_admins SET full_name = %L WHERE id = %L', '  ', adm),
		format('UPDATE platform_admins SET password_hash = %L WHERE id = %L', '$2b$10$bcrypt', adm),
		format('UPDATE platform_admins SET totp_secret_enc = %L WHERE id = %L', decode(repeat('ab', 32), 'hex'), adm),
		format('UPDATE platform_admins SET status = %L WHERE id = %L', 'invited', adm),
		format('UPDATE platform_admins SET failed_count = -1 WHERE id = %L', adm),
		format('UPDATE platform_admins SET lockout_level = 21 WHERE id = %L', adm),
		format('UPDATE platform_admins SET last_totp_step = -1 WHERE id = %L', adm),
		format('UPDATE platform_admins SET last_totp_step = %s WHERE id = %L', 1::bigint << 40, adm),
		format('UPDATE platform_admins SET last_totp_step = %s WHERE id = %L', 9223372036854775807, adm)
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN RAISE EXCEPTION '[%] expected 23514, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	FOREACH stmt IN ARRAY ARRAY[
		format('INSERT INTO platform_admins (id, email, full_name, password_hash) VALUES (gen_random_uuid(), %L, %L, %L)', 'n@x.vn', 'N', hash),
		format('UPDATE platform_admins SET status = NULL WHERE id = %L', adm)
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23502' THEN RAISE EXCEPTION '[%] expected 23502, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	-- Atomic step consumption: forward and equal pass, back and NULL fail.
	UPDATE platform_admins SET last_totp_step = 1000 WHERE id = adm AND (last_totp_step IS NULL OR last_totp_step < 1000);
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 1 THEN RAISE EXCEPTION 'totp step: first consumption failed'; END IF;
	UPDATE platform_admins SET last_totp_step = 1000 WHERE id = adm AND (last_totp_step IS NULL OR last_totp_step < 1000);
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 0 THEN RAISE EXCEPTION 'totp step: a step was consumed twice'; END IF;
	UPDATE platform_admins SET last_totp_step = 1000, failed_count = 1 WHERE id = adm;
	UPDATE platform_admins SET last_totp_step = 1001 WHERE id = adm;
	FOREACH stmt IN ARRAY ARRAY[
		format('UPDATE platform_admins SET last_totp_step = 999 WHERE id = %L', adm),
		format('UPDATE platform_admins SET last_totp_step = NULL WHERE id = %L', adm),
		format('UPDATE platform_admins SET last_totp_step = 0, totp_secret_enc = %L WHERE id = %L', enc, adm)
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN RAISE EXCEPTION '[%] expected 23514, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	SELECT last_totp_step INTO n FROM platform_admins WHERE id = adm;
	IF n <> 1001 THEN RAISE EXCEPTION 'totp step: expected 1001, got %', n; END IF;
	-- Re-enrolment / reset: a new secret in the same UPDATE may restart the step (NULL or lower);
	-- afterwards the forward-only rule holds again for the new secret.
	UPDATE platform_admins SET totp_secret_enc = enc || '\x01'::bytea, last_totp_step = NULL WHERE id = adm;
	UPDATE platform_admins SET last_totp_step = 500 WHERE id = adm;
	UPDATE platform_admins SET totp_secret_enc = enc, last_totp_step = 20 WHERE id = adm;
	FOREACH stmt IN ARRAY ARRAY[
		format('UPDATE platform_admins SET last_totp_step = 19 WHERE id = %L', adm),
		format('UPDATE platform_admins SET last_totp_step = NULL, failed_count = 0 WHERE id = %L', adm)
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN RAISE EXCEPTION '[%] expected 23514, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	SELECT last_totp_step INTO n FROM platform_admins WHERE id = adm;
	IF n <> 20 THEN RAISE EXCEPTION 'totp step after reset: expected 20, got %', n; END IF;

	-- 3. platform_audit_logs.
	INSERT INTO platform_audit_logs (id, action) VALUES (gen_random_uuid(), 'platform.auth.login_failed');
	INSERT INTO platform_audit_logs (id, admin_id, action, target_tenant_id, before, after, ip, request_id)
		VALUES (gen_random_uuid(), adm, 'platform.auth.login', NULL, NULL, '{"via":"password_totp"}', '10.0.0.1', gen_random_uuid());
	SELECT count(*) INTO n FROM platform_audit_logs WHERE created_at = now();
	IF n <> 2 THEN RAISE EXCEPTION 'platform_audit_logs: created_at default'; END IF;
	FOREACH stmt IN ARRAY ARRAY[
		'INSERT INTO platform_audit_logs (id, action) VALUES (gen_random_uuid(), ''login'')',
		'INSERT INTO platform_audit_logs (id, action) VALUES (gen_random_uuid(), ''Platform.Login'')',
		'INSERT INTO platform_audit_logs (id, action, before) VALUES (gen_random_uuid(), ''platform.x'', ''[]'')',
		'INSERT INTO platform_audit_logs (id, action, after) VALUES (gen_random_uuid(), ''platform.x'', ''"s"'')'
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN RAISE EXCEPTION '[%] expected 23514, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	FOREACH stmt IN ARRAY ARRAY[
		'INSERT INTO platform_audit_logs (id, admin_id, action) VALUES (gen_random_uuid(), gen_random_uuid(), ''platform.x'')',
		format('DELETE FROM platform_admins WHERE id = %L', adm)
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23503' THEN RAISE EXCEPTION '[%] expected 23503, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	FOREACH stmt IN ARRAY ARRAY[
		'UPDATE platform_audit_logs SET action = ''platform.tampered''',
		'UPDATE platform_audit_logs SET action = action',
		'DELETE FROM platform_audit_logs',
		'TRUNCATE platform_audit_logs',
		'TRUNCATE platform_audit_logs CASCADE'
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '42501' THEN RAISE EXCEPTION '[%] expected 42501, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	SELECT count(*) INTO n FROM platform_audit_logs WHERE action LIKE 'platform.auth.%';
	IF n < 2 THEN RAISE EXCEPTION 'platform_audit_logs: rows changed'; END IF;

	-- 4. Sessions and refresh tokens.
	INSERT INTO platform_sessions (id, admin_id, idle_expires_at, expires_at)
		VALUES (s_live, adm, now() + interval '1 hour', now() + interval '8 hours'),
		       (s_old, adm2, now() - interval '2 hours', now() - interval '1 hour');
	INSERT INTO platform_refresh_tokens (id, session_id, token_hash, expires_at)
		VALUES (gen_random_uuid(), s_live, h1, now() + interval '1 hour');
	INSERT INTO platform_refresh_tokens (id, session_id, token_hash, issued_at, expires_at)
		VALUES (gen_random_uuid(), s_live, h2, now() - interval '2 hours', now() - interval '1 hour'),
		       (gen_random_uuid(), s_old, h3, now() - interval '3 hours', now() + interval '1 hour');
	FOREACH stmt IN ARRAY ARRAY[
		format('UPDATE platform_sessions SET revoked_at = now(), revoke_reason = %L WHERE id = %L', 'manager', s_live),
		format('UPDATE platform_sessions SET revoked_at = now() WHERE id = %L', s_live),
		format('UPDATE platform_sessions SET revoke_reason = %L WHERE id = %L', 'self', s_live),
		format('UPDATE platform_sessions SET idle_expires_at = expires_at + interval ''1 second'' WHERE id = %L', s_live),
		format('UPDATE platform_sessions SET device_label = %L WHERE id = %L', '', s_live),
		format('UPDATE platform_sessions SET device_label = %L WHERE id = %L', repeat('x', 81), s_live),
		format('INSERT INTO platform_refresh_tokens (id, session_id, token_hash, expires_at) VALUES (gen_random_uuid(), %L, %L, now() + interval ''1 hour'')', s_live, '\x00'::bytea),
		format('INSERT INTO platform_refresh_tokens (id, session_id, token_hash, expires_at) VALUES (gen_random_uuid(), %L, %L, now())', s_live, sha256('t4'::bytea))
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN RAISE EXCEPTION '[%] expected 23514, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	FOREACH stmt IN ARRAY ARRAY[
		format('INSERT INTO platform_refresh_tokens (id, session_id, token_hash, expires_at) VALUES (gen_random_uuid(), %L, %L, now() + interval ''1 hour'')', s_old, h1)
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23505' THEN RAISE EXCEPTION '[%] expected 23505, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	FOREACH stmt IN ARRAY ARRAY[
		format('INSERT INTO platform_sessions (id, admin_id, idle_expires_at, expires_at) VALUES (gen_random_uuid(), %L, now(), now())', gen_random_uuid()),
		format('DELETE FROM platform_admins WHERE id = %L', adm2)
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23503' THEN RAISE EXCEPTION '[%] expected 23503, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	-- Delete guards: a live session and its unexpired token stay; TRUNCATE is refused, owner too.
	FOREACH stmt IN ARRAY ARRAY[
		format('DELETE FROM platform_sessions WHERE id = %L', s_live),
		format('DELETE FROM platform_refresh_tokens WHERE token_hash = %L', h1),
		'TRUNCATE platform_refresh_tokens',
		'TRUNCATE platform_sessions CASCADE',
		'TRUNCATE platform_sessions, platform_refresh_tokens'
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '42501' THEN RAISE EXCEPTION '[%] expected 42501, got %', stmt, coalesce(state, 'success'); END IF;
	END LOOP;
	-- An expired token of a live session goes; the expired session goes with its token (cascade).
	DELETE FROM platform_refresh_tokens WHERE token_hash = h2;
	DELETE FROM platform_sessions WHERE id = s_old;
	SELECT count(*) INTO n FROM platform_refresh_tokens WHERE token_hash IN (h2, h3);
	IF n <> 0 THEN RAISE EXCEPTION 'delete: expired token or cascade did not happen'; END IF;
	-- used_at and the revocation are final; then the revoked session goes with its tokens.
	UPDATE platform_refresh_tokens SET used_at = '2026-01-01T00:00:00Z' WHERE token_hash = h1;
	UPDATE platform_refresh_tokens SET used_at = now() WHERE token_hash = h1;
	SELECT count(*) INTO n FROM platform_refresh_tokens WHERE token_hash = h1 AND used_at = '2026-01-01T00:00:00Z';
	IF n <> 1 THEN RAISE EXCEPTION 'used_at: not final'; END IF;
	UPDATE platform_sessions SET revoked_at = now(), revoke_reason = 'refresh_reuse' WHERE id = s_live;
	UPDATE platform_sessions SET revoked_at = now() + interval '1 day', revoke_reason = 'self' WHERE id = s_live;
	SELECT count(*) INTO n FROM platform_sessions WHERE id = s_live AND revoke_reason = 'refresh_reuse' AND revoked_at = now();
	IF n <> 1 THEN RAISE EXCEPTION 'revocation: not final'; END IF;
	DELETE FROM platform_sessions WHERE id = s_live;
	SELECT count(*) INTO n FROM platform_refresh_tokens WHERE session_id = s_live;
	IF n <> 0 THEN RAISE EXCEPTION 'cascade: % tokens left', n; END IF;

	RAISE NOTICE 'platform-storage: global tables, spa_platform-only ACL, admin constraints and forward-only TOTP step, append-only audit, session/token constraints, final markers, delete guards';
END
$suite$;

ROLLBACK;
