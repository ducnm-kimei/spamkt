-- S1-16j owner-side suite (CLAUDE.md invariants 1 (exception 3), 3 and 8, Q-14 (a), Q-17 (a), Q-19 (a)),
-- run as spa_migrator, the owner of the six tenant lifecycle definers of migration 0028:
-- platform_suspend_tenant, platform_reactivate_tenant, platform_change_subscription,
-- platform_add_tenant_domain, platform_remove_tenant_domain, platform_reissue_owner_activation.
--   1. Catalog: SECURITY DEFINER, owner spa_migrator (not superuser, NOBYPASSRLS), search_path
--      pg_catalog, pg_temp, EXECUTE for spa_platform and the owner only; the private helpers and the
--      trigger function are executable by nobody; no savepoint, EXCEPTION block or set_config in a
--      body; every body ends in platform_record_tenant_audit.
--   2. Suspend / reactivate: state, cutoff (never lowered, kept on reactivation, filled by the
--      trigger for a direct status update too), audit in both places, outbox event, refusals.
--   3. Context forgery and other tenants: a context that is not the target tenant (another tenant,
--      empty, unknown tenant) fails 42501 / P0002 for every function and changes nothing; the other
--      tenant's rows are identical before and after.
--   4. Subscription: plan alone takes the plan's quotas, explicit override, below-usage allowed, refusals.
--   5. Domains: add / remove, taken, protected root, default kept, another tenant's host untouched.
--   6. Owner link: only the original invited owner, old link retired, digest only, refusals.
--   7. Atomicity: an unknown admin fails the whole call (no state change).
-- The runtime roles' side (spa_app / spa_relay refused, spa_platform through withPlatformTenant) is
-- platform-lifecycle.test.ts. One transaction, always rolled back.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	fns text[] := ARRAY[
		'public.platform_suspend_tenant(uuid, uuid, inet, uuid)',
		'public.platform_reactivate_tenant(uuid, uuid, inet, uuid)',
		'public.platform_change_subscription(uuid, uuid, uuid, integer, integer, inet, uuid)',
		'public.platform_add_tenant_domain(uuid, uuid, text, inet, uuid)',
		'public.platform_remove_tenant_domain(uuid, uuid, text, inet, uuid)',
		'public.platform_reissue_owner_activation(uuid, uuid, bytea, inet, uuid)'];
	f text;
	fn regprocedure;
	src text;
	who text;
	n int;
	adm uuid := gen_random_uuid();
	plan1 uuid := gen_random_uuid();
	plan2 uuid := gen_random_uuid();
	retired uuid := gen_random_uuid();
	hash text := '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
	ta uuid := gen_random_uuid();
	tb uuid := gen_random_uuid();
	ghost uuid := gen_random_uuid();
	owner_a uuid := gen_random_uuid();
	owner_b uuid := gen_random_uuid();
	tok1 bytea := decode(repeat('a1', 32), 'hex');
	tok2 bytea := decode(repeat('b2', 32), 'hex');
	tok3 bytea := decode(repeat('c3', 32), 'hex');
	snap_b text;
	cut1 timestamptz;
	cut2 timestamptz;
	got record;
	dom uuid;
	evt uuid;
	exp timestamptz;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'platform-lifecycle suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	FOREACH f IN ARRAY fns LOOP
		fn := f::regprocedure;
		SELECT count(*) INTO n FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
		 WHERE p.oid = fn AND p.prosecdef AND o.rolname = 'spa_migrator' AND NOT o.rolsuper AND NOT o.rolbypassrls
		   AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'];
		IF n <> 1 THEN RAISE EXCEPTION 'definer %: expected SECURITY DEFINER, owner spa_migrator, fixed search_path', f; END IF;
		FOREACH who IN ARRAY ARRAY['spa_app', 'spa_relay'] LOOP
			IF has_function_privilege(who, fn, 'EXECUTE') THEN RAISE EXCEPTION 'definer %: % can EXECUTE', f, who; END IF;
		END LOOP;
		IF NOT has_function_privilege('spa_platform', fn, 'EXECUTE') THEN RAISE EXCEPTION 'definer %: spa_platform cannot EXECUTE', f; END IF;
		SELECT count(*) INTO n FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = fn AND a.grantee = 0;
		IF n <> 0 THEN RAISE EXCEPTION 'definer %: PUBLIC holds EXECUTE', f; END IF;
		SELECT count(*) INTO n FROM pg_proc p, aclexplode(p.proacl) a
		 WHERE p.oid = fn AND a.grantee NOT IN (p.proowner, 'spa_platform'::regrole);
		IF n <> 0 THEN RAISE EXCEPTION 'definer %: unexpected ACL entries', f; END IF;
		SELECT prosrc INTO src FROM pg_proc WHERE oid = fn;
		IF src ~* '(^|[[:space:];(])(savepoint|set_config|dblink|lo_import|truncate)([[:space:](]|$)' OR src ~* 'exception[[:space:]]+when' THEN
			RAISE EXCEPTION 'definer %: the body opens a savepoint or exception block, or sets a context', f;
		END IF;
		IF strpos(src, 'platform_record_tenant_audit(') = 0 OR strpos(src, 'platform_assert_target_context(') = 0 THEN
			RAISE EXCEPTION 'definer %: the body must check the context and write the audit', f;
		END IF;
		IF src ~* '(\mraw\M|\m(digest|crypt|gen_salt|encrypt|decrypt|pgp_[a-z_]+|sha256|hmac)\()' THEN
			RAISE EXCEPTION 'definer %: must never compute or see a raw token', f;
		END IF;
	END LOOP;
	FOREACH f IN ARRAY ARRAY['public.platform_assert_target_context(uuid)', 'public.platform_new_uuid_v7()', 'public.tenants_session_cutoff()'] LOOP
		fn := f::regprocedure;
		FOREACH who IN ARRAY ARRAY['spa_app', 'spa_relay', 'spa_platform'] LOOP
			IF has_function_privilege(who, fn, 'EXECUTE') THEN RAISE EXCEPTION 'helper %: % can EXECUTE', f, who; END IF;
		END LOOP;
		IF (SELECT prosecdef FROM pg_proc WHERE oid = fn) THEN RAISE EXCEPTION 'helper %: must be SECURITY INVOKER', f; END IF;
	END LOOP;
	SELECT count(*) INTO n FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY (ARRAY[
		'platform_suspend_tenant', 'platform_reactivate_tenant', 'platform_change_subscription',
		'platform_add_tenant_domain', 'platform_remove_tenant_domain', 'platform_reissue_owner_activation']);
	IF n <> 6 THEN RAISE EXCEPTION 'definer: expected a single overload of each, found %', n; END IF;

	-- Fixtures: an admin, plans, two provisioned tenants (A under test, B the bystander).
	INSERT INTO platform_admins (id, email, full_name, password_hash, totp_secret_enc)
		VALUES (adm, 'life-a@example.vn', 'Quản trị', hash, decode(repeat('ab', 52), 'hex'));
	INSERT INTO plans (id, code, name, max_branches, max_users) VALUES (plan1, 'lc1_' || left(replace(plan1::text, '-', ''), 10), 'Gói 1', 3, 10);
	INSERT INTO plans (id, code, name, max_branches, max_users) VALUES (plan2, 'lc2_' || left(replace(plan2::text, '-', ''), 10), 'Gói 2', 7, 40);
	INSERT INTO plans (id, code, name, max_branches, max_users, active) VALUES (retired, 'lcr_' || left(replace(retired::text, '-', ''), 10), 'Đã ngừng', 1, 2, false);

	CREATE SCHEMA lc;
	-- Runs `stmt` and demands it fails with this SQLSTATE and fixed message; the subtransaction undoes
	-- whatever it wrote before failing.
	CREATE FUNCTION lc.refuse(label text, stmt text, code text, msg text) RETURNS void LANGUAGE plpgsql AS $f$
	BEGIN
		BEGIN
			EXECUTE stmt;
		EXCEPTION WHEN OTHERS THEN
			IF SQLSTATE <> code OR SQLERRM <> msg THEN
				RAISE EXCEPTION 'refusal "%": failed with % %', label, SQLSTATE, SQLERRM;
			END IF;
			RETURN;
		END;
		RAISE EXCEPTION 'refusal "%": was accepted', label;
	END $f$;
	CREATE FUNCTION lc.prov(t uuid, slug text, owner uuid, tok bytea) RETURNS uuid LANGUAGE plpgsql AS $f$
	BEGIN
		PERFORM set_config('app.tenant_id', t::text, true);
		RETURN public.provision_tenant(t, slug, 'Spa ' || slug, slug || '.spa.test', current_setting('lc.plan1')::uuid, 3, 10,
			1, '0123456789abcdef', decode(repeat('cd', 64), 'hex'), 'fedcba9876543210', decode(repeat('ef', 64), 'hex'),
			'00112233aabbccdd', gen_random_uuid(), 'Cơ sở chính', owner, 'Chủ spa', owner || '@example.vn', NULL,
			tok, current_setting('lc.admin')::uuid, NULL, NULL);
	END $f$;
	-- Everything the six functions can touch, for tenant t, as one comparable text.
	CREATE FUNCTION lc.snap(t uuid) RETURNS text LANGUAGE plpgsql AS $f$
	DECLARE res text;
	BEGIN
		PERFORM set_config('app.tenant_id', t::text, true);
		SELECT concat_ws('|',
			(SELECT concat_ws(',', status, session_cutoff_at, updated_at) FROM tenants WHERE id = t),
			(SELECT concat_ws(',', plan_id, branch_quota, user_quota, used_branches, used_users, updated_at) FROM subscriptions WHERE tenant_id = t),
			(SELECT string_agg(hostname || is_default, ',' ORDER BY hostname) FROM tenant_domains WHERE tenant_id = t),
			(SELECT string_agg(id || coalesce(consumed_at::text, 'live'), ',' ORDER BY id) FROM user_credential_tokens WHERE tenant_id = t),
			(SELECT count(*) FROM audit_logs WHERE tenant_id = t),
			(SELECT count(*) FROM outbox_events WHERE tenant_id = t),
			(SELECT count(*) FROM platform_audit_logs WHERE target_tenant_id = t)) INTO res;
		RETURN res;
	END $f$;
	PERFORM set_config('lc.plan1', plan1::text, true);
	PERFORM set_config('lc.admin', adm::text, true);
	PERFORM lc.prov(ta, 'life-a', owner_a, tok1);
	PERFORM lc.prov(tb, 'life-b', owner_b, tok2);
	snap_b := lc.snap(tb);

	-- 2. Suspend and reactivate, as withPlatformTenant(A) would call them.
	PERFORM set_config('app.tenant_id', ta::text, true);
	SELECT session_cutoff_at INTO cut1 FROM tenants WHERE id = ta;
	IF cut1 IS NOT NULL THEN RAISE EXCEPTION 'suspend: a fresh tenant has no cutoff'; END IF;
	evt := public.platform_suspend_tenant(ta, adm, '203.0.113.7', gen_random_uuid());
	SELECT * INTO got FROM tenants WHERE id = ta;
	IF got.status <> 'suspended' OR got.session_cutoff_at IS NULL OR got.session_cutoff_at > clock_timestamp()
	   OR got.session_cutoff_at < clock_timestamp() - interval '1 minute' THEN
		RAISE EXCEPTION 'suspend: status or cutoff wrong';
	END IF;
	cut1 := got.session_cutoff_at;
	SELECT count(*) INTO n FROM audit_logs WHERE id = evt AND outbox_event_id = evt AND actor_kind = 'platform' AND actor_id = adm
	   AND action = 'platform.tenant.suspended' AND object_type = 'tenant' AND object_id = ta
	   AND before = '{"status":"active"}' AND after = '{"status":"suspended"}';
	IF n <> 1 THEN RAISE EXCEPTION 'suspend: tenant audit row wrong'; END IF;
	SELECT count(*) INTO n FROM platform_audit_logs WHERE id = evt AND admin_id = adm AND target_tenant_id = ta;
	IF n <> 1 THEN RAISE EXCEPTION 'suspend: platform audit row wrong'; END IF;
	SELECT count(*) INTO n FROM outbox_events WHERE tenant_id = ta AND event_type = 'tenant.suspended' AND payload_version = 1
	   AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(payload) k) = ARRAY['changedAt', 'sessionCutoffAt', 'status', 'tenantId']
	   AND payload ->> 'tenantId' = ta::text AND payload ->> 'status' = 'suspended'
	   AND (payload ->> 'sessionCutoffAt')::timestamptz = cut1
	   AND payload ->> 'sessionCutoffAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}\.[0-9]{6}Z$';
	IF n <> 1 THEN RAISE EXCEPTION 'suspend: outbox event wrong'; END IF;
	PERFORM lc.refuse('suspend twice', format('SELECT public.platform_suspend_tenant(%L, %L, NULL, NULL)', ta, adm), '55000', 'TENANT_STATE_CONFLICT');
	-- The cutoff is never lowered or cleared, by anyone (owner included).
	UPDATE tenants SET session_cutoff_at = cut1 - interval '1 day' WHERE id = ta;
	IF (SELECT session_cutoff_at FROM tenants WHERE id = ta) <> cut1 THEN RAISE EXCEPTION 'cutoff: was lowered'; END IF;
	UPDATE tenants SET session_cutoff_at = NULL WHERE id = ta;
	IF (SELECT session_cutoff_at FROM tenants WHERE id = ta) <> cut1 THEN RAISE EXCEPTION 'cutoff: was cleared'; END IF;

	evt := public.platform_reactivate_tenant(ta, adm, NULL, NULL);
	SELECT * INTO got FROM tenants WHERE id = ta;
	IF got.status <> 'active' OR got.session_cutoff_at <> cut1 THEN RAISE EXCEPTION 'reactivate: status wrong or the cutoff changed'; END IF;
	SELECT count(*) INTO n FROM audit_logs WHERE id = evt AND action = 'platform.tenant.reactivated'
	   AND before = '{"status":"suspended"}' AND after = '{"status":"active"}' AND actor_kind = 'platform';
	IF n <> 1 THEN RAISE EXCEPTION 'reactivate: tenant audit row wrong'; END IF;
	SELECT count(*) INTO n FROM outbox_events WHERE tenant_id = ta AND event_type = 'tenant.reactivated'
	   AND payload ->> 'status' = 'active' AND (payload ->> 'sessionCutoffAt')::timestamptz = cut1;
	IF n <> 1 THEN RAISE EXCEPTION 'reactivate: outbox event wrong'; END IF;
	PERFORM lc.refuse('reactivate twice', format('SELECT public.platform_reactivate_tenant(%L, %L, NULL, NULL)', ta, adm), '55000', 'TENANT_STATE_CONFLICT');
	-- A direct status update also cuts (trigger), later than the first cutoff.
	UPDATE tenants SET status = 'suspended' WHERE id = ta;
	SELECT session_cutoff_at INTO cut2 FROM tenants WHERE id = ta;
	IF cut2 IS NULL OR cut2 <= cut1 THEN RAISE EXCEPTION 'cutoff: a direct suspension did not move the cutoff forward'; END IF;
	UPDATE tenants SET status = 'active' WHERE id = ta;
	IF (SELECT session_cutoff_at FROM tenants WHERE id = ta) <> cut2 THEN RAISE EXCEPTION 'cutoff: reactivation changed it'; END IF;

	-- A tenant suspended before the migration (no cutoff) gets one when it leaves 'suspended'; an INSERT
	-- with status 'suspended' is cut at once.
	PERFORM set_config('app.tenant_id', tb::text, true);
	ALTER TABLE tenants DISABLE TRIGGER tenants_session_cutoff;
	UPDATE tenants SET status = 'suspended', session_cutoff_at = NULL WHERE id = tb;
	ALTER TABLE tenants ENABLE TRIGGER tenants_session_cutoff;
	IF (SELECT session_cutoff_at FROM tenants WHERE id = tb) IS NOT NULL THEN RAISE EXCEPTION 'legacy: fixture should have no cutoff'; END IF;
	evt := public.platform_reactivate_tenant(tb, adm, NULL, NULL);
	SELECT * INTO got FROM tenants WHERE id = tb;
	IF got.status <> 'active' OR got.session_cutoff_at IS NULL OR got.session_cutoff_at > clock_timestamp() THEN
		RAISE EXCEPTION 'legacy: reactivating a cutoff-less suspended tenant must set a cutoff';
	END IF;
	SELECT count(*) INTO n FROM audit_logs WHERE id = evt AND before = '{"status":"suspended"}' AND after = '{"status":"active"}';
	IF n <> 1 THEN RAISE EXCEPTION 'legacy: audit before/after wrong'; END IF;
	ghost := gen_random_uuid();
	PERFORM set_config('app.tenant_id', ghost::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug, status) VALUES (ghost, ghost, 'Đã ngưng', 'g-' || replace(ghost::text, '-', ''), 'suspended');
	IF (SELECT session_cutoff_at FROM tenants WHERE id = ghost) IS NULL THEN RAISE EXCEPTION 'insert: a tenant created suspended has no cutoff'; END IF;
	ghost := gen_random_uuid();
	snap_b := lc.snap(tb);

	-- 3. Context forgery and other tenants: every function, three bad contexts, nothing changes.
	FOREACH who IN ARRAY ARRAY[tb::text, '', ghost::text] LOOP
		PERFORM set_config('app.tenant_id', who, true);
		PERFORM lc.refuse('suspend ctx ' || who, format('SELECT public.platform_suspend_tenant(%L, %L, NULL, NULL)', ta, adm), '42501', 'PLATFORM_CONTEXT_MISMATCH');
		PERFORM lc.refuse('reactivate ctx ' || who, format('SELECT public.platform_reactivate_tenant(%L, %L, NULL, NULL)', ta, adm), '42501', 'PLATFORM_CONTEXT_MISMATCH');
		PERFORM lc.refuse('subscription ctx ' || who, format('SELECT public.platform_change_subscription(%L, %L, %L, NULL, NULL, NULL, NULL)', ta, adm, plan2), '42501', 'PLATFORM_CONTEXT_MISMATCH');
		PERFORM lc.refuse('add domain ctx ' || who, format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'ctx.example.vn'), '42501', 'PLATFORM_CONTEXT_MISMATCH');
		PERFORM lc.refuse('remove domain ctx ' || who, format('SELECT public.platform_remove_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'life-a.spa.test'), '42501', 'PLATFORM_CONTEXT_MISMATCH');
		PERFORM lc.refuse('owner link ctx ' || who, format('SELECT public.platform_reissue_owner_activation(%L, %L, %L, NULL, NULL)', ta, adm, tok3), '42501', 'PLATFORM_CONTEXT_MISMATCH');
	END LOOP;
	-- A NULL tenant argument is a context mismatch too.
	PERFORM lc.refuse('suspend null tenant', format('SELECT public.platform_suspend_tenant(NULL, %L, NULL, NULL)', adm), '42501', 'PLATFORM_CONTEXT_MISMATCH');
	-- Context = argument = a tenant that does not exist: not found, nothing written.
	PERFORM set_config('app.tenant_id', ghost::text, true);
	PERFORM lc.refuse('suspend ghost', format('SELECT public.platform_suspend_tenant(%L, %L, NULL, NULL)', ghost, adm), 'P0002', 'TENANT_NOT_FOUND');
	PERFORM lc.refuse('reactivate ghost', format('SELECT public.platform_reactivate_tenant(%L, %L, NULL, NULL)', ghost, adm), 'P0002', 'TENANT_NOT_FOUND');
	PERFORM lc.refuse('subscription ghost', format('SELECT public.platform_change_subscription(%L, %L, %L, NULL, NULL, NULL, NULL)', ghost, adm, plan2), 'P0002', 'TENANT_NOT_FOUND');
	PERFORM lc.refuse('add domain ghost', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ghost, adm, 'ghost.example.vn'), 'P0002', 'TENANT_NOT_FOUND');
	PERFORM lc.refuse('remove domain ghost', format('SELECT public.platform_remove_tenant_domain(%L, %L, %L, NULL, NULL)', ghost, adm, 'ghost.example.vn'), 'P0002', 'TENANT_NOT_FOUND');
	PERFORM lc.refuse('owner link ghost', format('SELECT public.platform_reissue_owner_activation(%L, %L, %L, NULL, NULL)', ghost, adm, tok3), 'P0002', 'TENANT_NOT_FOUND');

	-- 4. Subscription (A is active again).
	PERFORM set_config('app.tenant_id', ta::text, true);
	evt := public.platform_change_subscription(ta, adm, plan2, NULL, NULL, NULL, gen_random_uuid());
	SELECT * INTO got FROM subscriptions WHERE tenant_id = ta;
	IF got.plan_id <> plan2 OR got.branch_quota <> 7 OR got.user_quota <> 40 THEN RAISE EXCEPTION 'subscription: a new plan alone must take the plan quotas'; END IF;
	SELECT count(*) INTO n FROM audit_logs WHERE id = evt AND action = 'platform.tenant.subscription_changed' AND object_type = 'subscription'
	   AND object_id = got.id AND actor_kind = 'platform'
	   AND before = jsonb_build_object('planId', plan1, 'branchQuota', 3, 'userQuota', 10)
	   AND after = jsonb_build_object('planId', plan2, 'branchQuota', 7, 'userQuota', 40);
	IF n <> 1 THEN RAISE EXCEPTION 'subscription: audit before/after wrong'; END IF;
	SELECT count(*) INTO n FROM platform_audit_logs WHERE id = evt AND target_tenant_id = ta;
	IF n <> 1 THEN RAISE EXCEPTION 'subscription: platform audit row wrong'; END IF;
	PERFORM public.platform_change_subscription(ta, adm, NULL, 9, NULL, NULL, NULL);
	SELECT * INTO got FROM subscriptions WHERE tenant_id = ta;
	IF got.plan_id <> plan2 OR got.branch_quota <> 9 OR got.user_quota <> 40 THEN RAISE EXCEPTION 'subscription: explicit quota override wrong'; END IF;
	PERFORM public.platform_change_subscription(ta, adm, plan1, 2, 1, NULL, NULL);
	SELECT * INTO got FROM subscriptions WHERE tenant_id = ta;
	IF got.plan_id <> plan1 OR got.branch_quota <> 2 OR got.user_quota <> 1 THEN RAISE EXCEPTION 'subscription: plan plus override wrong'; END IF;
	-- Below current usage is allowed (US-ADM-05): usage is a counter the tenant services keep.
	UPDATE subscriptions SET used_branches = 5, used_users = 5 WHERE tenant_id = ta;
	PERFORM public.platform_change_subscription(ta, adm, NULL, 1, 1, NULL, NULL);
	SELECT * INTO got FROM subscriptions WHERE tenant_id = ta;
	IF got.branch_quota <> 1 OR got.user_quota <> 1 OR got.used_branches <> 5 OR got.used_users <> 5 THEN RAISE EXCEPTION 'subscription: below-usage change wrong'; END IF;
	PERFORM lc.refuse('nothing to change', format('SELECT public.platform_change_subscription(%L, %L, NULL, NULL, NULL, NULL, NULL)', ta, adm), '22023', 'PLATFORM_ARGUMENT_INVALID');
	PERFORM lc.refuse('quota 0', format('SELECT public.platform_change_subscription(%L, %L, NULL, 0, NULL, NULL, NULL)', ta, adm), '22023', 'PLATFORM_ARGUMENT_INVALID');
	PERFORM lc.refuse('quota 10^9', format('SELECT public.platform_change_subscription(%L, %L, NULL, NULL, 1000000000, NULL, NULL)', ta, adm), '22023', 'PLATFORM_ARGUMENT_INVALID');
	PERFORM lc.refuse('retired plan', format('SELECT public.platform_change_subscription(%L, %L, %L, NULL, NULL, NULL, NULL)', ta, adm, retired), 'P0002', 'PROVISION_PLAN_UNKNOWN');
	PERFORM lc.refuse('unknown plan', format('SELECT public.platform_change_subscription(%L, %L, %L, NULL, NULL, NULL, NULL)', ta, adm, gen_random_uuid()), 'P0002', 'PROVISION_PLAN_UNKNOWN');

	-- 5. Domains. A's default is life-a.spa.test, so the protected root is spa.test.
	dom := public.platform_add_tenant_domain(ta, adm, 'tenspa.app.vn', '203.0.113.9', gen_random_uuid());
	SELECT count(*) INTO n FROM tenant_domains WHERE id = dom AND tenant_id = ta AND hostname = 'tenspa.app.vn' AND NOT is_default;
	IF n <> 1 THEN RAISE EXCEPTION 'domain add: row wrong'; END IF;
	SELECT count(*) INTO n FROM audit_logs WHERE action = 'platform.tenant.domain_added' AND object_type = 'tenant_domain' AND object_id = dom
	   AND tenant_id = ta AND actor_kind = 'platform' AND before IS NULL AND after IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'domain add: tenant audit row wrong'; END IF;
	SELECT count(*) INTO n FROM platform_audit_logs WHERE action = 'platform.tenant.domain_added' AND target_tenant_id = ta;
	IF n <> 1 THEN RAISE EXCEPTION 'domain add: platform audit row wrong'; END IF;
	SELECT count(*) INTO n FROM outbox_events WHERE tenant_id = ta AND event_type = 'tenant_domains.changed'
	   AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(payload) k) = ARRAY['change', 'changedAt', 'domainId', 'hostname', 'tenantId']
	   AND payload ->> 'change' = 'added' AND payload ->> 'hostname' = 'tenspa.app.vn' AND payload ->> 'domainId' = dom::text;
	IF n <> 1 THEN RAISE EXCEPTION 'domain add: outbox event wrong'; END IF;
	PERFORM lc.refuse('own duplicate', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'tenspa.app.vn'), '23505', 'DOMAIN_TAKEN');
	PERFORM lc.refuse('other tenant default', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'life-b.spa.test'), '23505', 'DOMAIN_TAKEN');
	PERFORM lc.refuse('root itself', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'spa.test'), '22023', 'DOMAIN_PROTECTED');
	PERFORM lc.refuse('under the root', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'admin.spa.test'), '22023', 'DOMAIN_PROTECTED');
	PERFORM lc.refuse('deep under the root', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'a.b.spa.test'), '22023', 'DOMAIN_PROTECTED');
	PERFORM lc.refuse('upper case', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'Tenspa.App.vn'), '22023', 'PLATFORM_ARGUMENT_INVALID');
	PERFORM lc.refuse('ip address', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, '10.0.0.1'), '22023', 'PLATFORM_ARGUMENT_INVALID');
	PERFORM lc.refuse('port', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'x.example.vn:8080'), '22023', 'PLATFORM_ARGUMENT_INVALID');
	-- A name that merely ends with the root text (no dot boundary) is not under it.
	PERFORM public.platform_add_tenant_domain(ta, adm, 'notspa.test', NULL, NULL);
	-- The cap: 100 domains per tenant (1 default + 2 added so far).
	FOR n IN 1..97 LOOP PERFORM public.platform_add_tenant_domain(ta, adm, 'cap' || n || '.example.vn', NULL, NULL); END LOOP;
	PERFORM lc.refuse('domain cap', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'cap98.example.vn'), '54000', 'DOMAIN_LIMIT_REACHED');
	-- Removal.
	PERFORM lc.refuse('remove default', format('SELECT public.platform_remove_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'life-a.spa.test'), '55000', 'DOMAIN_IS_DEFAULT');
	PERFORM lc.refuse('remove unknown', format('SELECT public.platform_remove_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'nobody.example.vn'), 'P0002', 'DOMAIN_NOT_FOUND');
	PERFORM lc.refuse('remove other tenant host', format('SELECT public.platform_remove_tenant_domain(%L, %L, %L, NULL, NULL)', ta, adm, 'life-b.spa.test'), 'P0002', 'DOMAIN_NOT_FOUND');
	IF (SELECT count(*) FROM tenant_domains WHERE hostname = 'life-b.spa.test' AND tenant_id = tb) <> 1 THEN RAISE EXCEPTION 'domain remove: another tenant host changed'; END IF;
	evt := public.platform_remove_tenant_domain(ta, adm, 'tenspa.app.vn', NULL, gen_random_uuid());
	IF evt <> dom OR (SELECT count(*) FROM tenant_domains WHERE hostname = 'tenspa.app.vn') <> 0 THEN RAISE EXCEPTION 'domain remove: row still there or wrong id'; END IF;
	SELECT count(*) INTO n FROM audit_logs WHERE action = 'platform.tenant.domain_removed' AND object_id = dom AND tenant_id = ta;
	IF n <> 1 THEN RAISE EXCEPTION 'domain remove: tenant audit row wrong'; END IF;
	SELECT count(*) INTO n FROM outbox_events WHERE tenant_id = ta AND event_type = 'tenant_domains.changed'
	   AND payload ->> 'change' = 'removed' AND payload ->> 'hostname' = 'tenspa.app.vn' AND payload ->> 'domainId' = dom::text;
	IF n <> 1 THEN RAISE EXCEPTION 'domain remove: outbox event wrong'; END IF;
	-- Once removed, the name is free for another tenant.
	PERFORM set_config('app.tenant_id', tb::text, true);
	PERFORM public.platform_add_tenant_domain(tb, adm, 'tenspa.app.vn', NULL, NULL);
	PERFORM set_config('app.tenant_id', ta::text, true);

	-- 6. Owner link: the original owner only.
	PERFORM lc.refuse('owner link bad digest', format('SELECT public.platform_reissue_owner_activation(%L, %L, %L, NULL, NULL)', ta, adm, decode(repeat('ab', 31), 'hex')), '22023', 'PLATFORM_ARGUMENT_INVALID');
	-- A later invited user without the owner role is never the target.
	-- (created_at is the transaction start for every row of this suite: make the later user later.)
	INSERT INTO users (id, tenant_id, full_name, email, status, created_at)
		VALUES (gen_random_uuid(), ta, 'Nhân viên mới', 'new-a@example.vn', 'invited', now() + interval '1 minute');
	exp := public.platform_reissue_owner_activation(ta, adm, tok3, '203.0.113.8', gen_random_uuid());
	IF exp < now() + interval '71 hours' OR exp > now() + interval '73 hours' THEN RAISE EXCEPTION 'owner link: expiry not 72 hours'; END IF;
	SELECT count(*) INTO n FROM user_credential_tokens WHERE user_id = owner_a AND purpose = 'activation' AND consumed_at IS NULL
	   AND token_hash = tok3 AND created_by IS NULL AND expires_at = exp;
	IF n <> 1 THEN RAISE EXCEPTION 'owner link: the new link is wrong'; END IF;
	SELECT count(*) INTO n FROM user_credential_tokens WHERE tenant_id = ta AND token_hash = tok1 AND consumed_at IS NOT NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'owner link: the old link was not retired'; END IF;
	SELECT count(*) INTO n FROM user_credential_tokens WHERE tenant_id = ta AND consumed_at IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'owner link: more than one live link'; END IF;
	SELECT count(*) INTO n FROM audit_logs WHERE tenant_id = ta AND action = 'platform.tenant.owner_link_issued' AND object_type = 'user'
	   AND object_id = owner_a AND actor_kind = 'platform' AND before IS NULL AND after IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'owner link: tenant audit row wrong'; END IF;
	SELECT count(*) INTO n FROM platform_audit_logs WHERE target_tenant_id = ta AND action = 'platform.tenant.owner_link_issued';
	IF n <> 1 THEN RAISE EXCEPTION 'owner link: platform audit row wrong'; END IF;
	-- Neither a digest, a token nor the owner contact appears in any audit or outbox text.
	SELECT count(*) INTO n FROM (
		SELECT before::text AS t FROM audit_logs UNION ALL SELECT after::text FROM audit_logs
		UNION ALL SELECT payload::text FROM outbox_events UNION ALL SELECT after::text FROM platform_audit_logs) x
	 WHERE x.t LIKE '%' || encode(tok3, 'hex') || '%' OR x.t LIKE '%@example.vn%';
	IF n <> 0 THEN RAISE EXCEPTION 'owner link: a digest or contact leaked into an audit trail'; END IF;
	-- Once the original owner activated, no link is issued, even for another invited user holding nothing.
	UPDATE users SET status = 'active' WHERE id = owner_a;
	PERFORM lc.refuse('owner already active', format('SELECT public.platform_reissue_owner_activation(%L, %L, %L, NULL, NULL)', ta, adm, tok2), '55000', 'OWNER_NOT_INVITED');
	UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = owner_a;
	PERFORM lc.refuse('owner disabled', format('SELECT public.platform_reissue_owner_activation(%L, %L, %L, NULL, NULL)', ta, adm, tok2), '55000', 'OWNER_NOT_INVITED');

	-- 7. Atomicity: an unknown admin fails the call and nothing changed (the audit step is last).
	PERFORM set_config('app.tenant_id', tb::text, true);
	snap_b := lc.snap(tb);
	PERFORM set_config('app.tenant_id', tb::text, true);
	PERFORM lc.refuse('suspend unknown admin', format('SELECT public.platform_suspend_tenant(%L, %L, NULL, NULL)', tb, gen_random_uuid()), 'P0002', 'platform_record_tenant_audit: unknown or inactive admin');
	PERFORM lc.refuse('subscription unknown admin', format('SELECT public.platform_change_subscription(%L, %L, %L, NULL, NULL, NULL, NULL)', tb, gen_random_uuid(), plan2), 'P0002', 'platform_record_tenant_audit: unknown or inactive admin');
	PERFORM lc.refuse('domain unknown admin', format('SELECT public.platform_add_tenant_domain(%L, %L, %L, NULL, NULL)', tb, gen_random_uuid(), 'atomic.example.vn'), 'P0002', 'platform_record_tenant_audit: unknown or inactive admin');
	PERFORM lc.refuse('owner link unknown admin', format('SELECT public.platform_reissue_owner_activation(%L, %L, %L, NULL, NULL)', tb, gen_random_uuid(), tok3), 'P0002', 'platform_record_tenant_audit: unknown or inactive admin');
	IF lc.snap(tb) <> snap_b THEN RAISE EXCEPTION 'atomicity: a failed call changed tenant B'; END IF;
END
$suite$;

ROLLBACK;
