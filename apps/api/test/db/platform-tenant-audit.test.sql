-- S1-16c owner-side suite (CLAUDE.md invariants 1 (exception 3) and 8, Q-17 (a)), run as spa_migrator,
-- the owner of public.platform_record_tenant_audit(...) (migration 0024):
--   1. Catalog: SECURITY DEFINER, owner spa_migrator (not superuser, NOBYPASSRLS), search_path
--      pg_catalog, pg_temp, EXECUTE for spa_platform and the owner only (not PUBLIC, spa_app,
--      spa_relay); the helper and the trigger function are not executable by any runtime role.
--   2. Success: exactly one outbox event, one audit_logs row (actor 'platform') and one
--      platform_audit_logs row, same id, in the right partition; the caller's app.tenant_id is
--      restored; append-only still stops UPDATE/DELETE for the owner.
--   3. Closed catalogue: unknown action, extra/missing/mistyped/oversize/text/JSON-null fields,
--      wrong object id rules, NULLs, unknown tenant, unknown or disabled admin all fail with a fixed
--      message and write nothing.
--   4. Abuse: a shadow table, shadow always-true operators and a shadow function in the caller's
--      search_path change neither the definer nor the shape helper; a forged tenant context cannot
--      redirect the rows; the platform actor requires an actor id (CHECK).
--   5. Guards: both triggers exist (audit_logs one cloned to the partitions), take the allowed
--      identity from the owner of audit_logs (no role name hard-coded), and the owner itself passes.
-- The function checks SHAPE and closed values, not that the described change happened (the platform
-- role is a trusted caller of its own actions). The runtime roles' side (spa_app and spa_relay cannot
-- write the platform actor to audit_logs or outbox_events, spa_platform, atomic rollback) and the
-- action list consistency with the TS constant are platform-tenant-audit.test.ts; a partition lacking
-- the audit_logs_platform_actor trigger failing the gate is audit-partitions.test.sql.
-- One transaction, always rolled back (ROLLBACK, or psql stopping on the first failed assertion).
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	fn regprocedure := 'public.platform_record_tenant_audit(uuid, uuid, text, uuid, jsonb, jsonb, inet, uuid)'::regprocedure;
	ta uuid := gen_random_uuid();
	tb uuid := gen_random_uuid();
	adm uuid := gen_random_uuid();
	off uuid := gen_random_uuid();
	obj uuid := gen_random_uuid();
	plan uuid := gen_random_uuid();
	hash text := '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
	shape text := '{"planId":"' || plan || '","branchQuota":3,"userQuota":10}';
	evt uuid;
	n int;
	got text;
	who text;
	bad record;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'platform-tenant-audit suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	SELECT count(*) INTO n FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
	 WHERE p.oid = fn AND p.prosecdef AND o.rolname = 'spa_migrator' AND NOT o.rolsuper AND NOT o.rolbypassrls
	   AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'];
	IF n <> 1 THEN RAISE EXCEPTION 'definer: expected SECURITY DEFINER, owner spa_migrator, fixed search_path'; END IF;
	FOREACH who IN ARRAY ARRAY['spa_app', 'spa_relay'] LOOP
		IF has_function_privilege(who, fn, 'EXECUTE') THEN RAISE EXCEPTION 'definer: % can EXECUTE', who; END IF;
		IF has_function_privilege(who, 'public.platform_audit_shape_ok(jsonb, jsonb)'::regprocedure, 'EXECUTE')
		   OR has_function_privilege(who, 'public.audit_logs_platform_actor()'::regprocedure, 'EXECUTE') THEN
			RAISE EXCEPTION 'helpers: % can EXECUTE', who;
		END IF;
	END LOOP;
	IF NOT has_function_privilege('spa_platform', fn, 'EXECUTE') THEN RAISE EXCEPTION 'definer: spa_platform cannot EXECUTE'; END IF;
	SELECT count(*) INTO n FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = fn AND a.grantee = 0;
	IF n <> 0 THEN RAISE EXCEPTION 'definer: PUBLIC holds EXECUTE'; END IF;
	SELECT count(*) INTO n FROM pg_proc p, aclexplode(p.proacl) a
	 WHERE p.oid = fn AND a.grantee NOT IN (p.proowner, 'spa_platform'::regrole);
	IF n <> 0 THEN RAISE EXCEPTION 'definer: % unexpected ACL entries', n; END IF;
	SELECT count(*) INTO n FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
	   AND p.proname IN ('platform_audit_shape_ok', 'audit_logs_platform_actor') AND p.prosecdef;
	IF n <> 0 THEN RAISE EXCEPTION 'helpers must not be SECURITY DEFINER'; END IF;

	-- Fixtures: two tenants and two admins (one disabled).
	INSERT INTO platform_admins (id, email, full_name, password_hash, totp_secret_enc)
		VALUES (adm, 'audit-a@example.vn', 'Quản trị', hash, decode(repeat('ab', 52), 'hex'));
	INSERT INTO platform_admins (id, email, full_name, password_hash, totp_secret_enc, status)
		VALUES (off, 'audit-off@example.vn', 'Đã khóa', hash, decode(repeat('ab', 52), 'hex'), 'disabled');
	PERFORM set_config('app.tenant_id', ta::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (ta, ta, 'Audit A', 's-' || replace(ta::text, '-', ''));
	PERFORM set_config('app.tenant_id', tb::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (tb, tb, 'Audit B', 's-' || replace(tb::text, '-', ''));

	-- 2. Success: the context is the target tenant (as withPlatformTenant sets it) and stays untouched.
	PERFORM set_config('app.tenant_id', ta::text, true);
	evt := public.platform_record_tenant_audit(ta, adm, 'platform.tenant.created', NULL, NULL, shape::jsonb,
		'203.0.113.7', gen_random_uuid());
	IF current_setting('app.tenant_id') <> ta::text THEN RAISE EXCEPTION 'caller tenant context changed'; END IF;
	SELECT count(*) INTO n FROM audit_logs WHERE tenant_id = ta AND id = evt AND outbox_event_id = evt
	   AND actor_kind = 'platform' AND actor_id = adm AND action = 'platform.tenant.created'
	   AND object_type = 'tenant' AND object_id = ta AND before IS NULL AND after = shape::jsonb
	   AND tableoid::regclass::text = 'audit_logs_' || to_char(now() AT TIME ZONE 'UTC', '"y"YYYY"m"MM');
	IF n <> 1 THEN RAISE EXCEPTION 'success: audit row missing or wrong'; END IF;
	SELECT count(*) INTO n FROM outbox_events WHERE tenant_id = ta AND id = evt AND published_at IS NULL
	   AND event_type = 'audit.platform.tenant.created' AND payload_version = 1
	   AND payload #>> '{actor,kind}' = 'platform' AND payload #>> '{actor,id}' = adm::text;
	IF n <> 1 THEN RAISE EXCEPTION 'success: outbox event missing or wrong'; END IF;
	SELECT count(*) INTO n FROM platform_audit_logs WHERE id = evt AND admin_id = adm AND target_tenant_id = ta
	   AND action = 'platform.tenant.created';
	IF n <> 1 THEN RAISE EXCEPTION 'success: platform audit row missing'; END IF;
	PERFORM set_config('app.tenant_id', tb::text, true);
	SELECT count(*) INTO n FROM audit_logs WHERE tenant_id = tb OR id = evt;
	IF n <> 0 THEN RAISE EXCEPTION 'success: tenant B sees or got a row'; END IF;
	-- Object-bound actions and status shapes.
	PERFORM public.platform_record_tenant_audit(tb, adm, 'platform.tenant.domain_added', obj, NULL, NULL, NULL, NULL);
	PERFORM public.platform_record_tenant_audit(tb, adm, 'platform.tenant.suspended', NULL,
		'{"status":"active"}', '{"status":"suspended"}', NULL, NULL);
	PERFORM public.platform_record_tenant_audit(tb, adm, 'platform.tenant.subscription_changed', obj,
		shape::jsonb, ('{"planId":"' || plan || '","branchQuota":0,"userQuota":999999999}')::jsonb, NULL, NULL);
	SELECT count(*) INTO n FROM audit_logs WHERE tenant_id = tb AND actor_kind = 'platform';
	IF n <> 3 THEN RAISE EXCEPTION 'success: expected 3 rows for tenant B, got %', n; END IF;

	-- Append-only still holds for the owner on the new rows.
	FOREACH got IN ARRAY ARRAY['UPDATE audit_logs SET action = ''x.y'' WHERE tenant_id = ''' || tb || '''',
	                           'DELETE FROM audit_logs WHERE tenant_id = ''' || tb || ''''] LOOP
		BEGIN EXECUTE got; RAISE EXCEPTION 'append-only: % was allowed', got;
		EXCEPTION WHEN insufficient_privilege THEN NULL; END;
	END LOOP;

	-- Forged or missing context: the call for tenant A fails 42501 under B's context, an empty one
	-- or none, and nothing is written for either tenant.
	SELECT count(*) INTO n FROM platform_audit_logs;
	FOREACH got IN ARRAY ARRAY[tb::text, '', 'not-a-uuid'] LOOP
		PERFORM set_config('app.tenant_id', got, true);
		BEGIN
			PERFORM public.platform_record_tenant_audit(ta, adm, 'platform.tenant.created', NULL, NULL, shape::jsonb, NULL, NULL);
			RAISE EXCEPTION 'forged context "%" was accepted', got;
		EXCEPTION WHEN insufficient_privilege THEN NULL; END;
	END LOOP;
	IF (SELECT count(*) FROM platform_audit_logs) <> n THEN RAISE EXCEPTION 'forged context wrote a row'; END IF;
	PERFORM set_config('app.tenant_id', ta::text, true);

	-- 3. Everything outside the closed catalogue fails with a fixed message and writes nothing.
	FOR bad IN SELECT * FROM (VALUES
		('unknown action', ta, adm, 'platform.tenant.deleted', NULL::uuid, NULL::jsonb, NULL::jsonb, '22023'),
		('tenant action with object id', ta, adm, 'platform.tenant.created', obj, NULL, shape::jsonb, '22023'),
		('domain action without object id', ta, adm, 'platform.tenant.domain_added', NULL, NULL, NULL, '22023'),
		('frame action without object id', ta, adm, 'platform.tenant.booking_defaults_applied', NULL, NULL, NULL, '22023'),
		('frame action with after', ta, adm, 'platform.tenant.booking_defaults_applied', obj, NULL, '{"status":"active"}', '22023'),
		('frame action with before', ta, adm, 'platform.tenant.booking_defaults_applied', obj, '{"status":"active"}', NULL, '22023'),
		('extra field', ta, adm, 'platform.tenant.created', NULL, NULL, ('{"planId":"' || plan || '","branchQuota":1,"userQuota":1,"note":"x"}')::jsonb, '22023'),
		('missing field', ta, adm, 'platform.tenant.created', NULL, NULL, ('{"planId":"' || plan || '","branchQuota":1}')::jsonb, '22023'),
		('free text instead of id', ta, adm, 'platform.tenant.created', NULL, NULL, '{"planId":"Bearer abc.def.ghi","branchQuota":1,"userQuota":1}'::jsonb, '22023'),
		('count as string', ta, adm, 'platform.tenant.created', NULL, NULL, ('{"planId":"' || plan || '","branchQuota":"1","userQuota":1}')::jsonb, '22023'),
		('count oversize', ta, adm, 'platform.tenant.created', NULL, NULL, ('{"planId":"' || plan || '","branchQuota":1000000000,"userQuota":1}')::jsonb, '22023'),
		('count fractional', ta, adm, 'platform.tenant.created', NULL, NULL, ('{"planId":"' || plan || '","branchQuota":1.5,"userQuota":1}')::jsonb, '22023'),
		('count negative', ta, adm, 'platform.tenant.created', NULL, NULL, ('{"planId":"' || plan || '","branchQuota":-1,"userQuota":1}')::jsonb, '22023'),
		('status outside the set', ta, adm, 'platform.tenant.suspended', NULL, '{"status":"active"}', '{"status":"deleted"}', '22023'),
		('uppercase uuid', ta, adm, 'platform.tenant.created', NULL, NULL, ('{"planId":"' || upper(plan::text) || '","branchQuota":1,"userQuota":1}')::jsonb, '22023'),
		('JSON null instead of absent', ta, adm, 'platform.tenant.domain_added', obj, 'null'::jsonb, NULL, '22023'),
		('array instead of object', ta, adm, 'platform.tenant.suspended', NULL, '[]'::jsonb, '{"status":"suspended"}', '22023'),
		('before given where none allowed', ta, adm, 'platform.tenant.created', NULL, '{"status":"active"}', shape::jsonb, '22023'),
		('NULL tenant', NULL, adm, 'platform.tenant.created', NULL, NULL, shape::jsonb, '22004'),
		('NULL admin', ta, NULL, 'platform.tenant.created', NULL, NULL, shape::jsonb, '22004'),
		('NULL action', ta, adm, NULL, NULL, NULL, shape::jsonb, '22004'),
		('unknown admin', ta, gen_random_uuid(), 'platform.tenant.created', NULL, NULL, shape::jsonb, 'P0002'),
		('disabled admin', ta, off, 'platform.tenant.created', NULL, NULL, shape::jsonb, 'P0002')
	) AS v(label, t, a, act, o, b, af, code) LOOP
		SELECT count(*) INTO n FROM platform_audit_logs;
		BEGIN
			PERFORM public.platform_record_tenant_audit(bad.t, bad.a, bad.act, bad.o, bad.b, bad.af, NULL, NULL);
			RAISE EXCEPTION 'closed catalogue: "%" was accepted', bad.label;
		EXCEPTION WHEN OTHERS THEN
			IF SQLSTATE <> bad.code OR SQLERRM LIKE '%Bearer%' OR SQLERRM LIKE '%' || plan::text || '%' THEN
				RAISE EXCEPTION 'closed catalogue: "%" failed with % %', bad.label, SQLSTATE, SQLERRM;
			END IF;
		END;
		IF (SELECT count(*) FROM platform_audit_logs) <> n THEN RAISE EXCEPTION '"%" wrote a platform audit row', bad.label; END IF;
	END LOOP;
	-- S16-11b: the frame copy action is in the catalogue: object branch (the given id), no before/after.
	evt := public.platform_record_tenant_audit(ta, adm, 'platform.tenant.booking_defaults_applied', obj, NULL, NULL, NULL, NULL);
	IF NOT EXISTS (SELECT 1 FROM audit_logs WHERE id = evt AND action = 'platform.tenant.booking_defaults_applied'
	   AND object_type = 'branch' AND object_id = obj AND before IS NULL AND after IS NULL) THEN
		RAISE EXCEPTION 'frame action: audit row wrong';
	END IF;

	-- An unknown tenant fails P0002 even under its own (matching) context.
	evt := gen_random_uuid();
	PERFORM set_config('app.tenant_id', evt::text, true);
	BEGIN
		PERFORM public.platform_record_tenant_audit(evt, adm, 'platform.tenant.created', NULL, NULL, shape::jsonb, NULL, NULL);
		RAISE EXCEPTION 'unknown tenant accepted';
	EXCEPTION WHEN no_data_found THEN NULL; END;
	PERFORM set_config('app.tenant_id', ta::text, true);

	-- 4. Abuse (context is tenant A for the rest): a shadow table and an always-true operator in the caller's search_path are ignored.
	CREATE SCHEMA shadow;
	CREATE TABLE shadow.platform_admins (id uuid, status text);
	INSERT INTO shadow.platform_admins VALUES (gen_random_uuid(), 'active');
	PERFORM set_config('search_path', 'shadow, public, pg_catalog', true);
	BEGIN
		PERFORM public.platform_record_tenant_audit(ta, (SELECT id FROM shadow.platform_admins), 'platform.tenant.created',
			NULL, NULL, shape::jsonb, NULL, NULL);
		RAISE EXCEPTION 'shadow platform_admins accepted';
	EXCEPTION WHEN no_data_found THEN NULL; END;
	PERFORM set_config('search_path', 'public, pg_catalog', true);
	DROP SCHEMA shadow CASCADE;

	-- Always-true operators (text, uuid, jsonb equality and a regex match) and a lying jsonb_typeof in
	-- a schema FIRST in the caller's search_path: the definer and the helper resolve everything in
	-- pg_catalog, so unknown actions, unknown admins and malformed shapes are still refused.
	CREATE SCHEMA shadow;
	CREATE FUNCTION shadow.yes(a anyelement, b anyelement) RETURNS boolean LANGUAGE sql AS 'SELECT true';
	CREATE FUNCTION shadow.yes_tt(a text, b text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
	CREATE FUNCTION shadow.yes_uu(a uuid, b uuid) RETURNS boolean LANGUAGE sql AS 'SELECT true';
	CREATE FUNCTION shadow.yes_jj(a jsonb, b jsonb) RETURNS boolean LANGUAGE sql AS 'SELECT true';
	CREATE OPERATOR shadow.= (LEFTARG = text, RIGHTARG = text, FUNCTION = shadow.yes_tt);
	CREATE OPERATOR shadow.<> (LEFTARG = text, RIGHTARG = text, FUNCTION = shadow.yes_tt);
	CREATE OPERATOR shadow.= (LEFTARG = uuid, RIGHTARG = uuid, FUNCTION = shadow.yes_uu);
	CREATE OPERATOR shadow.= (LEFTARG = jsonb, RIGHTARG = jsonb, FUNCTION = shadow.yes_jj);
	CREATE OPERATOR shadow.~ (LEFTARG = text, RIGHTARG = text, FUNCTION = shadow.yes_tt);
	CREATE FUNCTION shadow.jsonb_typeof(jsonb) RETURNS text LANGUAGE sql AS $f$ SELECT 'object' $f$;
	CREATE FUNCTION shadow.coalesce_true(boolean, boolean) RETURNS boolean LANGUAGE sql AS 'SELECT true';
	PERFORM set_config('search_path', 'shadow, public, pg_catalog', true);
	FOR bad IN SELECT * FROM (VALUES
		('shadow ops: unknown action', ta, adm, 'platform.tenant.deleted', NULL::uuid, NULL::jsonb, NULL::jsonb, '22023'),
		('shadow ops: text instead of id', ta, adm, 'platform.tenant.created', NULL, NULL, '{"planId":"x","branchQuota":1,"userQuota":1}'::jsonb, '22023'),
		('shadow ops: array as before', ta, adm, 'platform.tenant.suspended', NULL, '[]'::jsonb, '{"status":"suspended"}', '22023'),
		('shadow ops: unknown admin', ta, gen_random_uuid(), 'platform.tenant.created', NULL, NULL, shape::jsonb, 'P0002'),
		('shadow ops: disabled admin', ta, off, 'platform.tenant.created', NULL, NULL, shape::jsonb, 'P0002')
	) AS v(label, t, a, act, o, b, af, code) LOOP
		BEGIN
			PERFORM public.platform_record_tenant_audit(bad.t, bad.a, bad.act, bad.o, bad.b, bad.af, NULL, NULL);
			RAISE EXCEPTION 'shadow operators: "%" was accepted', bad.label;
		EXCEPTION WHEN OTHERS THEN
			IF SQLSTATE OPERATOR(pg_catalog.<>) bad.code THEN RAISE EXCEPTION 'shadow operators: "%" failed with % %', bad.label, SQLSTATE, SQLERRM; END IF;
		END;
	END LOOP;
	IF public.platform_audit_shape_ok('{"status":"deleted"}', '{"status":"status"}') THEN
		RAISE EXCEPTION 'shadow operators: the shape helper accepted a bad status';
	END IF;
	IF public.platform_audit_shape_ok('{"a":"1"}', '{"b":"count"}') THEN
		RAISE EXCEPTION 'shadow operators: the shape helper accepted a wrong key';
	END IF;
	-- A valid call still works and writes the real values.
	evt := public.platform_record_tenant_audit(ta, adm, 'platform.tenant.created', NULL, NULL, shape::jsonb, NULL, NULL);
	PERFORM set_config('search_path', 'public, pg_catalog', true);
	DROP SCHEMA shadow CASCADE;
	IF NOT EXISTS (SELECT 1 FROM audit_logs WHERE id = evt AND actor_id = adm AND actor_kind = 'platform') THEN
		RAISE EXCEPTION 'shadow operators: the valid call wrote a wrong row';
	END IF;

	-- The platform actor needs an actor id, and a non-owner role cannot insert it directly.
	PERFORM set_config('app.tenant_id', ta::text, true);
	evt := gen_random_uuid();
	INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
		VALUES (evt, ta, 'audit.platform.tenant.created', 1, '{}');
	BEGIN
		INSERT INTO audit_logs (id, tenant_id, outbox_event_id, actor_kind, action, object_type)
			VALUES (evt, ta, evt, 'platform', 'platform.tenant.created', 'tenant');
		RAISE EXCEPTION 'platform actor without id accepted';
	EXCEPTION WHEN check_violation THEN NULL; END;
	SELECT count(*) INTO n FROM pg_trigger t WHERE t.tgrelid = 'public.audit_logs'::regclass
	   AND t.tgname = 'audit_logs_platform_actor' AND t.tgenabled = 'O' AND t.tgtype = 7;
	IF n <> 1 THEN RAISE EXCEPTION 'audit_logs_platform_actor trigger missing (BEFORE INSERT ROW)'; END IF;
	SELECT count(*) INTO n FROM pg_inherits i JOIN pg_trigger t ON t.tgrelid = i.inhrelid
	   WHERE i.inhparent = 'public.audit_logs'::regclass AND t.tgname = 'audit_logs_platform_actor';
	IF n < 4 THEN RAISE EXCEPTION 'trigger not cloned to the partitions (%)', n; END IF;

	-- 5. Guards: no hard-coded role name (the allowed identity is the owner of audit_logs), the
	-- outbox trigger exists, and the owner (this session) may write both.
	SELECT count(*) INTO n FROM pg_proc WHERE pronamespace = 'public'::regnamespace
	   AND proname IN ('audit_logs_platform_actor', 'outbox_events_platform_actor')
	   AND prosrc LIKE '%spa_migrator%';
	IF n <> 0 THEN RAISE EXCEPTION 'a guard hard-codes the owner role name'; END IF;
	SELECT count(*) INTO n FROM pg_proc WHERE pronamespace = 'public'::regnamespace
	   AND proname IN ('audit_logs_platform_actor', 'outbox_events_platform_actor')
	   AND prosrc LIKE '%pg_get_userbyid%' AND prosrc LIKE '%public.audit_logs%';
	IF n <> 2 THEN RAISE EXCEPTION 'both guards must derive the allowed role from the audit_logs owner'; END IF;
	SELECT count(*) INTO n FROM pg_trigger t WHERE t.tgrelid = 'public.outbox_events'::regclass
	   AND t.tgname = 'outbox_events_platform_actor' AND t.tgenabled = 'O' AND t.tgtype = 7
	   AND t.tgfoid = 'public.outbox_events_platform_actor()'::regprocedure;
	IF n <> 1 THEN RAISE EXCEPTION 'outbox_events_platform_actor trigger missing (BEFORE INSERT ROW)'; END IF;
	IF has_function_privilege('spa_app', 'public.outbox_events_platform_actor()'::regprocedure, 'EXECUTE')
	   OR has_function_privilege('spa_relay', 'public.outbox_events_platform_actor()'::regprocedure, 'EXECUTE') THEN
		RAISE EXCEPTION 'outbox guard function executable by a runtime role';
	END IF;
	evt := gen_random_uuid();
	INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
		VALUES (evt, ta, 'audit.platform.tenant.created', 1, '{"actor":{"kind":"platform"}}');
	INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
		VALUES (gen_random_uuid(), ta, 'role.updated', 1, '{"actor":{"kind":"user"}}');
END
$suite$;

ROLLBACK;
