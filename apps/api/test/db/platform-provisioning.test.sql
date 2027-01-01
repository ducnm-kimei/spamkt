-- S1-16d owner-side suite (CLAUDE.md invariants 1 (exception 3), 3 and 8, Q-14 (a), Q-17 (a)), run as
-- spa_migrator, the owner of public.provision_tenant(...) (migration 0025):
--   1. Catalog: SECURITY DEFINER, owner spa_migrator (not superuser, NOBYPASSRLS), search_path
--      pg_catalog, pg_temp, EXECUTE for spa_platform and the owner only (not PUBLIC, spa_app,
--      spa_relay). The body never updates, deletes or truncates, opens no savepoint, sets no
--      tenant context, and takes the RBAC revision lock after the subscription and before the
--      branch, roles, grants, user and assignment (lock order of 0021 / 0022).
--   2. Success at the top level of the transaction (no EXCEPTION block above it: the owner grants
--      xmin rule of 0015 needs the top-level xid): exact row counts per table, five roles with 95
--      grants, invited owner, chain-wide assignment, digest-only token, counters 1/1.
--   3. Abuse: shadow tables and always-true operators / functions first in the caller's search_path
--      change nothing (rows land in the real tables, validation still refuses).
--   4. Refusals (they fail before the first RBAC write, so a handler block around them is safe):
--      existing id, existing slug, taken hostname, reserved and malformed slugs, bad quotas, keys,
--      token, forged context; each leaves every table exactly as it was.
-- The runtime roles' side (spa_app / spa_relay refused, RLS isolation, role template parity with the
-- TS templates, failure injection after the RBAC writes, races) is platform-provisioning.test.ts.
-- One transaction, always rolled back (ROLLBACK, or psql stopping on the first failed assertion).
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	fn regprocedure := 'public.provision_tenant(uuid, text, text, text, uuid, integer, integer, integer, text, bytea, text, bytea, text, uuid, text, uuid, text, text, text, bytea, uuid, inet, uuid)'::regprocedure;
	src text;
	adm uuid := gen_random_uuid();
	plan uuid := gen_random_uuid();
	retired uuid := gen_random_uuid();
	hash text := '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
	t1 uuid := gen_random_uuid();
	t2 uuid := gen_random_uuid();
	t3 uuid := gen_random_uuid();
	other uuid := gen_random_uuid();
	tok bytea := decode(repeat('ab', 32), 'hex');
	who text;
	n int;
	pos int[];
	bad record;
	got text;
	evt uuid;
	tid uuid;
	snap_old text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'platform-provisioning suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	SELECT count(*) INTO n FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
	 WHERE p.oid = fn AND p.prosecdef AND o.rolname = 'spa_migrator' AND NOT o.rolsuper AND NOT o.rolbypassrls
	   AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'];
	IF n <> 1 THEN RAISE EXCEPTION 'definer: expected SECURITY DEFINER, owner spa_migrator, fixed search_path'; END IF;
	FOREACH who IN ARRAY ARRAY['spa_app', 'spa_relay'] LOOP
		IF has_function_privilege(who, fn, 'EXECUTE') THEN RAISE EXCEPTION 'definer: % can EXECUTE', who; END IF;
	END LOOP;
	IF NOT has_function_privilege('spa_platform', fn, 'EXECUTE') THEN RAISE EXCEPTION 'definer: spa_platform cannot EXECUTE'; END IF;
	SELECT count(*) INTO n FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = fn AND a.grantee = 0;
	IF n <> 0 THEN RAISE EXCEPTION 'definer: PUBLIC holds EXECUTE'; END IF;
	SELECT count(*) INTO n FROM pg_proc p, aclexplode(p.proacl) a
	 WHERE p.oid = fn AND a.grantee NOT IN (p.proowner, 'spa_platform'::regrole);
	IF n <> 0 THEN RAISE EXCEPTION 'definer: % unexpected ACL entries', n; END IF;
	SELECT count(*) INTO n FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'provision_tenant';
	IF n <> 1 THEN RAISE EXCEPTION 'definer: expected a single provision_tenant overload, found %', n; END IF;

	SELECT prosrc INTO src FROM pg_proc WHERE oid = fn;
	IF src ~* '(^|[[:space:];(])(update|delete|truncate|savepoint|set_config|dblink|lo_import)([[:space:](]|$)'
	   OR src ~* 'exception[[:space:]]+when' THEN
		RAISE EXCEPTION 'definer: the body updates, deletes, opens a savepoint or an exception block, or sets a context';
	END IF;
	-- Lock order: subscription row, then the RBAC revision lock, then everything else RBAC.
	pos := ARRAY[strpos(src, 'INSERT INTO public.subscriptions'), strpos(src, 'rbac_revision_lock_current()'),
		strpos(src, 'INSERT INTO public.branches'), strpos(src, 'INSERT INTO public.roles'),
		strpos(src, 'INSERT INTO public.role_permissions'), strpos(src, 'INSERT INTO public.users'),
		strpos(src, 'INSERT INTO public.user_branch_roles'), strpos(src, 'INSERT INTO public.user_credential_tokens')];
	IF 0 = ANY (pos) OR pos <> (SELECT array_agg(p ORDER BY p) FROM unnest(pos) AS p) THEN
		RAISE EXCEPTION 'definer: lock order wrong or a step missing %', pos;
	END IF;
	IF strpos(src, 'INSERT INTO public.tenants') > pos[1] THEN RAISE EXCEPTION 'definer: tenant row must come first'; END IF;
	IF src ~* '(\mraw\M|\m(digest|crypt|gen_salt|encrypt|decrypt|pgp_[a-z_]+|sha256|hmac)\()' THEN
		RAISE EXCEPTION 'definer: must receive a digest, never compute or see a raw token or key';
	END IF;

	-- Fixtures: an admin, an active and a retired plan, a bystander tenant.
	INSERT INTO platform_admins (id, email, full_name, password_hash, totp_secret_enc)
		VALUES (adm, 'prov-a@example.vn', 'Quản trị', hash, decode(repeat('ab', 52), 'hex'));
	INSERT INTO plans (id, code, name, max_branches, max_users) VALUES (plan, 'prov_' || left(replace(plan::text, '-', ''), 10), 'Thử nghiệm', 3, 10);
	INSERT INTO plans (id, code, name, max_branches, max_users, active) VALUES (retired, 'old_' || left(replace(retired::text, '-', ''), 10), 'Đã ngừng', 1, 2, false);
	PERFORM set_config('app.tenant_id', other::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (other, other, 'Bystander', 'o-' || replace(other::text, '-', ''));

	CREATE SCHEMA provtest;
	-- Helper: calls provision_tenant with defaults overridden by the jsonb `o`; sets the caller context
	-- (o.ctx, default the new tenant) like withPlatformTenant. No handler: it can run a successful call.
	CREATE FUNCTION provtest.prov(o jsonb) RETURNS uuid LANGUAGE plpgsql AS $f$
	DECLARE
		tenant uuid := coalesce((o ->> 'tenant')::uuid, gen_random_uuid());
		slug text := coalesce(o ->> 'slug', 's-' || left(replace(tenant::text, '-', ''), 12));
	BEGIN
		PERFORM set_config('app.tenant_id', coalesce(o ->> 'ctx', tenant::text), true);
		RETURN public.provision_tenant(tenant, slug, 'Spa ' || slug,
			CASE WHEN o ? 'domain' THEN o ->> 'domain' ELSE slug || '.spa.test' END,
			coalesce((o ->> 'plan')::uuid, current_setting('prov.plan')::uuid),
			coalesce((o ->> 'bq')::int, 3), coalesce((o ->> 'uq')::int, 10), 1, '0123456789abcdef',
			CASE WHEN o ? 'dek' THEN decode(o ->> 'dek', 'hex') ELSE decode(repeat('cd', 64), 'hex') END,
			'fedcba9876543210', decode(repeat('ef', 64), 'hex'), '00112233aabbccdd',
			gen_random_uuid(), 'Cơ sở chính', gen_random_uuid(), 'Chủ spa', 'chu@example.vn', NULL,
			CASE WHEN o ? 'tok' THEN decode(o ->> 'tok', 'hex') ELSE decode(repeat('ab', 32), 'hex') END,
			coalesce((o ->> 'admin')::uuid, current_setting('prov.admin')::uuid), NULL, NULL);
	END $f$;
	-- Helper: row count of every table the function writes (and the sessions it must not), for tenant t.
	CREATE FUNCTION provtest.snap(t uuid) RETURNS text LANGUAGE plpgsql AS $f$
	DECLARE
		tab text;
		c bigint;
		res text := '';
	BEGIN
		PERFORM set_config('app.tenant_id', t::text, true);
		FOREACH tab IN ARRAY ARRAY['tenants', 'branches', 'subscriptions', 'tenant_encryption_keys', 'tenant_index_keys',
			'roles', 'role_permissions', 'users', 'user_credentials', 'user_branch_roles', 'user_credential_tokens',
			'user_sessions', 'rbac_revisions', 'audit_logs', 'outbox_events'] LOOP
			EXECUTE format('SELECT count(*) FROM public.%I WHERE tenant_id = $1', tab) INTO c USING t;
			res := res || c || ',';
		END LOOP;
		SELECT count(*) INTO c FROM public.tenant_domains WHERE tenant_id = t;
		res := res || c || ',';
		SELECT count(*) INTO c FROM public.platform_audit_logs WHERE target_tenant_id = t;
		RETURN res || c;
	END $f$;
	PERFORM set_config('prov.plan', plan::text, true);
	PERFORM set_config('prov.admin', adm::text, true);


	-- 2. Success, at the top level of the transaction: the context is the new tenant (as
	-- withPlatformTenant sets it) and stays untouched; counters 1/1; digest only; 72 hours.
	PERFORM set_config('app.tenant_id', t1::text, true);
	evt := public.provision_tenant(t1, 'spa-one', 'Spa Một', 'spa-one.spa.test', plan, 3, 10, 2, '0123456789abcdef',
		decode(repeat('cd', 64), 'hex'), 'fedcba9876543210', decode(repeat('ef', 64), 'hex'), '00112233aabbccdd',
		'0199f000-0000-7000-8000-0000000000b1', 'Cơ sở chính', '0199f000-0000-7000-8000-0000000000c1',
		'Chủ spa', 'chu@example.vn', '+84901234567', tok, adm, '203.0.113.7', gen_random_uuid());
	IF current_setting('app.tenant_id') <> t1::text THEN RAISE EXCEPTION 'caller tenant context changed'; END IF;
	IF provtest.snap(t1) <> '1,1,1,1,1,5,108,1,0,1,1,0,1,2,2,1,2' THEN
		RAISE EXCEPTION 'success: unexpected row counts %', provtest.snap(t1);
	END IF;
	SELECT count(*) INTO n FROM tenants WHERE id = t1 AND name = 'Spa Một' AND slug = 'spa-one' AND status = 'active';
	IF n <> 1 THEN RAISE EXCEPTION 'success: tenant row wrong'; END IF;
	SELECT count(*) INTO n FROM subscriptions WHERE tenant_id = t1 AND plan_id = plan AND branch_quota = 3
	   AND user_quota = 10 AND used_branches = 1 AND used_users = 1;
	IF n <> 1 THEN RAISE EXCEPTION 'success: subscription or counters wrong'; END IF;
	SELECT count(*) INTO n FROM tenant_encryption_keys WHERE key_version = 1 AND master_key_version = 2
	   AND wrapped_dek_enc = decode(repeat('cd', 64), 'hex') AND dek_kcv = 'fedcba9876543210';
	IF n <> 1 THEN RAISE EXCEPTION 'success: DEK row wrong'; END IF;
	SELECT count(*) INTO n FROM tenant_index_keys WHERE master_key_version = 2
	   AND wrapped_index_key_enc = decode(repeat('ef', 64), 'hex') AND index_key_kcv = '00112233aabbccdd';
	IF n <> 1 THEN RAISE EXCEPTION 'success: index key row wrong'; END IF;
	SELECT count(*) INTO n FROM tenant_domains WHERE tenant_id = t1 AND hostname = 'spa-one.spa.test' AND is_default;
	IF n <> 1 THEN RAISE EXCEPTION 'success: default domain wrong'; END IF;
	SELECT count(*) INTO n FROM branches WHERE id = '0199f000-0000-7000-8000-0000000000b1' AND status = 'active' AND name = 'Cơ sở chính';
	IF n <> 1 THEN RAISE EXCEPTION 'success: branch wrong'; END IF;
	-- Grants per role: see the expected string below (the TS parity is in the vitest suite).
	SELECT string_agg(r.system_key || '=' || g.c, ',' ORDER BY r.system_key) INTO got
	  FROM roles r JOIN LATERAL (SELECT count(*) AS c FROM role_permissions p WHERE p.role_id = r.id) g ON true;
	IF got <> 'doctor=10,manager=36,owner=41,sale=13,technician=10' THEN RAISE EXCEPTION 'success: grants per role %', got; END IF;
	-- S10-02a (A4): app settings for owner/manager, customer actions also for Sale.
	FOREACH who IN ARRAY ARRAY['portal.settings', 'customer.portal_invite', 'customer.package', 'customer.order', 'customer.payment'] LOOP
		SELECT string_agg(r.system_key || '=' || p.scope, ',' ORDER BY r.system_key) INTO got
		  FROM roles r JOIN role_permissions p ON p.tenant_id = r.tenant_id AND p.role_id = r.id
		  WHERE p.permission_key = who;
		-- S15-06a (ADR 0003 M6 / A12): Quản lý holds the customer actions at all.
		IF got IS DISTINCT FROM (CASE who WHEN 'portal.settings' THEN 'manager=branch,owner=all'
			ELSE 'manager=all,owner=all,sale=assigned' END) THEN
			RAISE EXCEPTION 'success: % grants %', who, got;
		END IF;
	END LOOP;
	-- S32-07 (V12): customer.refund for the owner and Quản lý at all, nobody else.
	SELECT string_agg(r.system_key || '=' || p.scope, ',' ORDER BY r.system_key) INTO got
	  FROM roles r JOIN role_permissions p ON p.tenant_id = r.tenant_id AND p.role_id = r.id
	  WHERE p.permission_key = 'customer.refund';
	IF got IS DISTINCT FROM 'manager=all,owner=all' THEN RAISE EXCEPTION 'success: customer.refund grants %', got; END IF;
	-- S36-01a (Q-108, Q-110): call.answer for the owner at all and Quản lý at branch, nobody else.
	SELECT string_agg(r.system_key || '=' || p.scope, ',' ORDER BY r.system_key) INTO got
	  FROM roles r JOIN role_permissions p ON p.tenant_id = r.tenant_id AND p.role_id = r.id
	  WHERE p.permission_key = 'call.answer';
	IF got IS DISTINCT FROM 'manager=branch,owner=all' THEN RAISE EXCEPTION 'success: call.answer grants %', got; END IF;
	-- S7-02c (Q-66 (4a)): customer.import defaults to the owner at all, nobody else.
	SELECT string_agg(r.system_key || '=' || p.scope, ',' ORDER BY r.system_key) INTO got
	  FROM roles r JOIN role_permissions p ON p.role_id = r.id WHERE p.permission_key = 'customer.import';
	IF got IS DISTINCT FROM 'owner=all' THEN RAISE EXCEPTION 'success: customer.import grants %', got; END IF;
	-- S4-05a (Q-40 (1a)): booking.settings for the owner at all and Quản lý at branch, nobody else.
	SELECT string_agg(r.system_key || '=' || p.scope, ',' ORDER BY r.system_key) INTO got
	  FROM roles r JOIN role_permissions p ON p.role_id = r.id WHERE p.permission_key = 'booking.settings';
	IF got IS DISTINCT FROM 'manager=branch,owner=all' THEN RAISE EXCEPTION 'success: booking.settings grants %', got; END IF;
	SELECT string_agg(r.system_key || '=' || p.scope, ',' ORDER BY r.system_key) INTO got
	  FROM roles r JOIN role_permissions p ON p.role_id = r.id WHERE p.permission_key = 'inventory.manage';
	IF got IS DISTINCT FROM 'manager=branch,owner=all' THEN RAISE EXCEPTION 'success: inventory.manage grants %', got; END IF;
	-- S15-03c (Q-27 (3), ADR 0003 M9): channel.connect for the owner at all and Quản lý at branch, nobody else.
	SELECT string_agg(r.system_key || '=' || p.scope, ',' ORDER BY r.system_key) INTO got
	  FROM roles r JOIN role_permissions p ON p.role_id = r.id WHERE p.permission_key = 'channel.connect';
	IF got IS DISTINCT FROM 'manager=branch,owner=all' THEN RAISE EXCEPTION 'success: channel.connect grants %', got; END IF;
	SELECT count(*) INTO n FROM users WHERE id = '0199f000-0000-7000-8000-0000000000c1' AND status = 'invited'
	   AND email = 'chu@example.vn' AND phone_e164 = '+84901234567';
	IF n <> 1 THEN RAISE EXCEPTION 'success: owner user wrong'; END IF;
	SELECT count(*) INTO n FROM user_branch_roles u JOIN roles r ON r.id = u.role_id
	 WHERE u.user_id = '0199f000-0000-7000-8000-0000000000c1' AND u.branch_id IS NULL AND r.system_key = 'owner' AND u.created_by IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'success: owner assignment wrong'; END IF;
	SELECT count(*) INTO n FROM user_credential_tokens WHERE purpose = 'activation' AND token_hash = tok
	   AND consumed_at IS NULL AND created_by IS NULL AND expires_at - created_at = interval '72 hours';
	IF n <> 1 THEN RAISE EXCEPTION 'success: activation token wrong'; END IF;
	SELECT count(*) INTO n FROM audit_logs WHERE id = evt AND outbox_event_id = evt AND actor_kind = 'platform'
	   AND actor_id = adm AND action = 'platform.tenant.created' AND object_id = t1
	   AND after = jsonb_build_object('planId', plan, 'branchQuota', 3, 'userQuota', 10);
	IF n <> 1 THEN RAISE EXCEPTION 'success: audit row wrong'; END IF;
	SELECT count(*) INTO n FROM platform_audit_logs WHERE id = evt AND admin_id = adm AND target_tenant_id = t1;
	IF n <> 1 THEN RAISE EXCEPTION 'success: platform audit row wrong'; END IF;
	-- S16-11b: the frame copy of the first branch has its own platform audit, in all three places.
	SELECT count(*) INTO n FROM audit_logs WHERE action = 'platform.tenant.booking_defaults_applied'
	   AND actor_kind = 'platform' AND actor_id = adm AND object_type = 'branch'
	   AND object_id = '0199f000-0000-7000-8000-0000000000b1' AND before IS NULL AND after IS NULL
	   AND ip = '203.0.113.7' AND outbox_event_id = id AND tenant_id = t1;
	IF n <> 1 THEN RAISE EXCEPTION 'success: frame audit row wrong (%)', n; END IF;
	SELECT count(*) INTO n FROM outbox_events o JOIN audit_logs a ON a.id = o.id
	 WHERE a.action = 'platform.tenant.booking_defaults_applied' AND a.tenant_id = t1
	   AND o.event_type = 'audit.platform.tenant.booking_defaults_applied';
	IF n <> 1 THEN RAISE EXCEPTION 'success: frame outbox row wrong (%)', n; END IF;
	SELECT count(*) INTO n FROM platform_audit_logs p JOIN audit_logs a ON a.id = p.id
	 WHERE a.action = 'platform.tenant.booking_defaults_applied' AND a.tenant_id = t1
	   AND p.action = 'platform.tenant.booking_defaults_applied' AND p.admin_id = adm AND p.target_tenant_id = t1;
	IF n <> 1 THEN RAISE EXCEPTION 'success: frame platform audit row wrong (%)', n; END IF;
	-- Neither the token nor its digest appears in any audit, outbox or platform audit text.
	SELECT count(*) INTO n FROM (
		SELECT before::text AS t FROM audit_logs UNION ALL SELECT after::text FROM audit_logs
		UNION ALL SELECT payload::text FROM outbox_events UNION ALL SELECT after::text FROM platform_audit_logs) x
	 WHERE x.t LIKE '%' || encode(tok, 'hex') || '%' OR x.t LIKE '%chu@example.vn%';
	IF n <> 0 THEN RAISE EXCEPTION 'success: the digest or the owner contact leaked into an audit trail'; END IF;

	-- 3. Abuse: a temp table, always-true operators and wrong helper functions first in the caller's
	-- search_path change nothing: rows land in the real tables and validation still refuses.
	CREATE SCHEMA shadow;
	CREATE TABLE shadow.tenants (LIKE public.tenants INCLUDING DEFAULTS);
	CREATE TABLE shadow.roles (LIKE public.roles INCLUDING DEFAULTS);
	CREATE FUNCTION shadow.yes_tt(a text, b text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
	CREATE OPERATOR shadow.= (LEFTARG = text, RIGHTARG = text, FUNCTION = shadow.yes_tt);
	CREATE OPERATOR shadow.~ (LEFTARG = text, RIGHTARG = text, FUNCTION = shadow.yes_tt);
	CREATE OPERATOR shadow.!~ (LEFTARG = text, RIGHTARG = text, FUNCTION = shadow.yes_tt);
	CREATE FUNCTION shadow.char_length(text) RETURNS integer LANGUAGE sql AS 'SELECT 5';
	CREATE FUNCTION shadow.btrim(text) RETURNS text LANGUAGE sql AS $f$ SELECT 'x'::text $f$;
	CREATE FUNCTION shadow.octet_length(bytea) RETURNS integer LANGUAGE sql AS 'SELECT 64';
	PERFORM set_config('search_path', 'shadow, public, pg_catalog', true);
	got := provtest.prov(jsonb_build_object('tenant', t2))::text;
	FOR bad IN SELECT * FROM (VALUES
		('shadow ops: malformed slug', '{"slug":"AB"}'::jsonb, '22023'),
		('shadow ops: reserved slug', '{"slug":"admin"}', '22023'),
		('shadow ops: raw 32-byte key', ('{"dek":"' || repeat('cd', 32) || '"}')::jsonb, '22023'),
		('shadow ops: unknown plan', ('{"plan":"' || gen_random_uuid() || '"}')::jsonb, 'P0002'),
		('shadow ops: existing slug', '{"slug":"spa-one"}', '23505')
	) AS v(label, o, code) LOOP
		BEGIN
			PERFORM provtest.prov(bad.o);
			RAISE EXCEPTION 'shadow operators: "%" was accepted', bad.label;
		EXCEPTION WHEN OTHERS THEN
			IF SQLSTATE OPERATOR(pg_catalog.<>) bad.code THEN
				RAISE EXCEPTION 'shadow operators: "%" failed with % %', bad.label, SQLSTATE, SQLERRM;
			END IF;
		END;
	END LOOP;
	PERFORM set_config('search_path', 'public, pg_catalog', true);
	IF (SELECT count(*) FROM shadow.tenants) <> 0 OR (SELECT count(*) FROM shadow.roles) <> 0 THEN
		RAISE EXCEPTION 'shadow tables received rows';
	END IF;
	DROP SCHEMA shadow CASCADE;
	IF provtest.snap(t2) <> '1,1,1,1,1,5,108,1,0,1,1,0,1,2,2,1,2' THEN
		RAISE EXCEPTION 'shadow success: unexpected row counts %', provtest.snap(t2);
	END IF;

	-- 4. Refusals: each fails with a fixed message before the first RBAC write and leaves the new
	-- tenant's tables empty and the existing tenant exactly as it was.
	INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES (gen_random_uuid(), other, 'taken-host.spa.test');
	FOR bad IN SELECT * FROM (VALUES
		('existing id', jsonb_build_object('tenant', t1), '23505', 'PROVISION_TENANT_EXISTS'),
		('existing slug', '{"slug":"spa-one"}'::jsonb, '23505', 'PROVISION_TENANT_EXISTS'),
		('taken hostname', '{"slug":"taken-host"}', '23505', 'PROVISION_DOMAIN_TAKEN'),
		('reserved slug admin', '{"slug":"admin"}', '22023', 'PROVISION_SLUG_RESERVED'),
		('reserved slug api', '{"slug":"api"}', '22023', 'PROVISION_SLUG_RESERVED'),
		('reserved slug mobile', '{"slug":"mobile"}', '22023', 'PROVISION_SLUG_RESERVED'),
		('reserved slug beta', '{"slug":"beta"}', '22023', 'PROVISION_SLUG_RESERVED'),
		('reserved slug sandbox', '{"slug":"sandbox"}', '22023', 'PROVISION_SLUG_RESERVED'),
		('reserved slug autoconfig', '{"slug":"autoconfig"}', '22023', 'PROVISION_SLUG_RESERVED'),
		('reserved slug autodiscover', '{"slug":"autodiscover"}', '22023', 'PROVISION_SLUG_RESERVED'),
		('single letter slug m', '{"slug":"m"}', '22023', 'PROVISION_ARGUMENT_INVALID'),
		('slug upper case', '{"slug":"Spa-Two"}', '22023', 'PROVISION_ARGUMENT_INVALID'),
		('slug double hyphen', '{"slug":"spa--two"}', '22023', 'PROVISION_ARGUMENT_INVALID'),
		('slug too short', '{"slug":"ab"}', '22023', 'PROVISION_ARGUMENT_INVALID'),
		('domain outside the slug', '{"slug":"spa-two","domain":"other.spa.test"}', '22023', 'PROVISION_ARGUMENT_INVALID'),
		('domain missing', '{"slug":"spa-two","domain":null}', '22023', 'PROVISION_ARGUMENT_INVALID'),
		('branch quota 0', '{"bq":0}', '22023', 'PROVISION_ARGUMENT_INVALID'),
		('user quota 10^9', '{"uq":1000000000}', '22023', 'PROVISION_ARGUMENT_INVALID'),
		('raw 32-byte DEK', ('{"dek":"' || repeat('cd', 32) || '"}')::jsonb, '22023', 'PROVISION_ARGUMENT_INVALID'),
		('empty DEK', '{"dek":""}', '22023', 'PROVISION_ARGUMENT_INVALID'),
		('31-byte token hash', ('{"tok":"' || repeat('ab', 31) || '"}')::jsonb, '22023', 'PROVISION_ARGUMENT_INVALID'),
		('unknown plan', ('{"plan":"' || gen_random_uuid() || '"}')::jsonb, 'P0002', 'PROVISION_PLAN_UNKNOWN'),
		('retired plan', ('{"plan":"' || retired || '"}')::jsonb, 'P0002', 'PROVISION_PLAN_UNKNOWN'),
		('context of another tenant', ('{"ctx":"' || other || '"}')::jsonb, '42501', 'PROVISION_CONTEXT_MISMATCH'),
		('empty context', '{"ctx":""}', '42501', 'PROVISION_CONTEXT_MISMATCH')
	) AS v(label, o, code, msg) LOOP
		tid := gen_random_uuid();
		snap_old := provtest.snap(t1);
		BEGIN
			PERFORM provtest.prov(jsonb_build_object('tenant', tid) || bad.o);
			RAISE EXCEPTION 'refusal: "%" was accepted', bad.label;
		EXCEPTION WHEN OTHERS THEN
			IF SQLSTATE <> bad.code OR SQLERRM <> bad.msg THEN
				RAISE EXCEPTION 'refusal: "%" failed with % %', bad.label, SQLSTATE, SQLERRM;
			END IF;
		END;
		IF provtest.snap(tid) <> '0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0' THEN
			RAISE EXCEPTION 'refusal: "%" left rows for the new tenant: %', bad.label, provtest.snap(tid);
		END IF;
		IF provtest.snap(t1) <> snap_old THEN RAISE EXCEPTION 'refusal: "%" changed the existing tenant', bad.label; END IF;
	END LOOP;
	-- The refused 'existing id' call did not touch the tenant row either.
	PERFORM set_config('app.tenant_id', t1::text, true);
	SELECT count(*) INTO n FROM tenants WHERE id = t1 AND name = 'Spa Một' AND slug = 'spa-one';
	IF n <> 1 THEN RAISE EXCEPTION 'refusal: the existing tenant row changed'; END IF;
	SELECT count(*) INTO n FROM tenant_domains WHERE hostname = 'taken-host.spa.test' AND tenant_id = other;
	IF n <> 1 THEN RAISE EXCEPTION 'refusal: the foreign hostname changed'; END IF;
END
$suite$;

ROLLBACK;
