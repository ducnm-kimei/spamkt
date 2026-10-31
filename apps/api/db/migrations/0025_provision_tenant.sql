-- S1-16d (docs/plan/erd.md §2 and §4; CLAUDE.md invariants 1 (exception 3), 3, 7 and 8; Q-14 (a),
-- Q-17 (a); tenant-data skill). A custom migration (drizzle-kit generate --custom): no table or
-- column change, so no drizzle snapshot (as 0005 and 0008); the journal entry only. Adds ONE
-- SECURITY DEFINER function, the only way a tenant is created once the temporary INSERT of 0008 is
-- revoked (S1-16i):
--   public.provision_tenant(tenant, slug, name, domain, plan, branch quota, user quota, master key
--     version + kcv, wrapped DEK + its kcv, wrapped index key + its kcv, branch id + name, owner id
--     + name + email + phone, activation token digest, admin, ip, request) RETURNS uuid (the audit id)
--   - owner spa_migrator (not a superuser, NOBYPASSRLS; FORCE RLS still applies to it), SET
--     search_path = pg_catalog, pg_temp, every object schema-qualified; EXECUTE for spa_platform
--     alone (PUBLIC revoked; spa_app and spa_relay hold nothing).
--   - creates a NEW tenant only, in the CALLER's transaction (no savepoint, no EXCEPTION block: the
--     owner-grants xmin rule of 0015 needs the top-level xid, and any failure rolls everything back):
--     the tenant row, its default domain (tenant_domains, is_default), its subscription (quotas as
--     given, used_branches = used_users = 1), tenant_encryption_keys v1 and tenant_index_keys (only
--     WRAPPED material: a 64-byte envelope, so a raw 32-byte key is refused; the database never sees
--     a plain key), the five system roles with the grants of SYSTEM_ROLE_TEMPLATES, the first active
--     branch, the owner user (status 'invited') with the chain-wide owner assignment, the activation
--     token (purpose 'activation', 72 h, the 32-byte DIGEST only) and the platform.tenant.created
--     audit through platform_record_tenant_audit (0024: audit_logs, outbox, platform_audit_logs).
--   - REFUSES an existing tenant id or slug (23505, nothing written, nothing modified: plain INSERT ...
--     ON CONFLICT DO NOTHING counted, never an upsert), a hostname held by anyone (23505), a slug that
--     is malformed or reserved (22023), a missing or malformed argument (22023, DETAIL names the
--     argument, never a value), an unknown or retired plan (P0002). Messages are fixed codes.
--   - never sets app.tenant_id: the caller must already be inside withPlatformTenant(<new tenant id>),
--     so the context equals p_tenant_id or the call fails 42501 (a forged context cannot redirect
--     rows). The tenant row is the first write; then the subscription, domain and keys; then
--     rbac_revision_lock_current() (lock order of 0021 / 0022: subscription, RBAC revision, users)
--     BEFORE any branch, role, grant, user or assignment is written.
--   - the role table in `templates` below is a COPY of SYSTEM_ROLE_TEMPLATES (@spamkt/shared);
--     test/db/platform-provisioning.test.ts fails when they drift. `reserved` is a copy of the list
--     in the PR description (the shared package gets its own copy in S1-16e, with a parity test).
--   - boundaries the database does NOT enforce:
--     (a) p_domain only has to start with '<slug>.'; the host / root-domain policy (TENANT_ROOT_DOMAIN,
--         the platform host) is enforced by the application adapter (S1-16f) and tested there;
--     (b) the quotas may deliberately exceed the plan defaults (Super Admin override, S1-16n); they are
--         only range-checked here;
--     (c) used_branches / used_users start at 1 / 1: an invited owner counts as a used seat (owner
--         decision #260) and the first branch exists;
--     (d) the role templates in the body are a SNAPSHOT guarded by the parity test: changing a template
--         needs a new migration that replaces this function.
--   - the plan row is read FOR SHARE, so a concurrent retirement of the plan waits for this transaction.
--   - reserved slugs: infrastructure-style names (admin, api, www, mail, m, mobile, beta, sandbox,
--     autoconfig, autodiscover, ...). 'demo' stays allowed (dev seed slug). The shared package gets its
--     own copy of the list plus a parity test in S1-16e.
--   - does NOT check that the wrapped keys open under the master key (only the app holds it), nor
--     that the quotas match the plan (the app copies them by default; a Super Admin may override).
-- Rollback (as spa_migrator): DROP FUNCTION public.provision_tenant(uuid, text, text, text, uuid,
--   integer, integer, integer, text, bytea, text, bytea, text, uuid, text, uuid, text, text, text,
--   bytea, uuid, inet, uuid);
CREATE FUNCTION public.provision_tenant(
	p_tenant_id uuid, p_slug text, p_name text, p_domain text, p_plan_id uuid,
	p_branch_quota integer, p_user_quota integer,
	p_master_key_version integer, p_master_key_kcv text,
	p_wrapped_dek bytea, p_dek_kcv text, p_wrapped_index_key bytea, p_index_key_kcv text,
	p_branch_id uuid, p_branch_name text,
	p_owner_id uuid, p_owner_name text, p_owner_email text, p_owner_phone text,
	p_activation_token_hash bytea,
	p_admin_id uuid, p_ip inet, p_request_id uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	reserved constant text[] := ARRAY['admin', 'api', 'app', 'www', 'static', 'assets', 'cdn', 'mail', 'smtp', 'imap', 'pop', 'ftp', 'ns', 'ns1', 'ns2', 'status', 'support', 'help', 'docs', 'blog', 'dashboard', 'platform', 'superadmin', 'root', 'system', 'internal', 'auth', 'login', 'logout', 'signup', 'register', 'account', 'billing', 'public', 'private', 'test', 'staging', 'dev', 'localhost', 'webhook', 'webhooks', 'push', 'media', 'files', 'storage', 's3', 'minio', 'redis', 'postgres', 'grafana', 'metrics', 'health', 'healthz', 'spamkt', 'zalo', 'noreply', 'postmaster', 'abuse', 'security', 'webmaster', 'gateway', 'git', 'ssh', 'vpn', 'sso', 'oauth', 'm', 'mobile', 'beta', 'sandbox', 'autoconfig', 'autodiscover'];
	templates constant jsonb := '{
		"owner": {"name":"Chủ sở hữu","grants":{"chat.view":"all","chat.send":"all","chat.assign":"all","user.manage":"all","role.manage":"all","channel.connect":"all","customer.view":"all","customer.edit":"all","customer.clinical.view":"all","customer.clinical.note":"all","customer.phone.full":"all","customer.export":"all","conversation.delete":"all","appointment.approve":"all","appointment.create":"all","appointment.view":"all","shift.manage":"all","shift.view":"all","campaign.create":"all","campaign.approve":"all","report.view":"all","inventory.view":"all","inventory.consume":"all","tenant.settings":"all","subscription.manage":"all","audit.view":"all"}},
		"manager": {"name":"Quản lý","grants":{"chat.view":"branch","chat.send":"branch","chat.assign":"branch","user.manage":"branch","role.manage":"branch","customer.view":"branch","customer.edit":"branch","customer.clinical.view":"branch","customer.clinical.note":"branch","customer.phone.full":"branch","appointment.approve":"branch","appointment.create":"branch","appointment.view":"branch","shift.manage":"branch","shift.view":"branch","campaign.create":"branch","campaign.approve":"branch","report.view":"branch","inventory.view":"branch","inventory.consume":"branch"}},
		"doctor": {"name":"Bác sỹ","grants":{"chat.view":"all","chat.send":"all","customer.view":"all","customer.clinical.view":"all","customer.clinical.note":"all","appointment.view":"own","shift.view":"branch","shift.register":"own","report.view":"own","inventory.view":"all"}},
		"sale": {"name":"Sale","grants":{"chat.view":"assigned","chat.send":"assigned","customer.view":"assigned","customer.edit":"assigned","appointment.create":"assigned","appointment.view":"assigned","shift.view":"branch","report.view":"own"}},
		"technician": {"name":"KTV","grants":{"chat.view":"assigned","chat.send":"assigned","customer.view":"assigned","customer.clinical.view":"assigned","customer.clinical.note":"assigned","appointment.view":"own","shift.view":"branch","shift.register":"own","report.view":"own","inventory.consume":"assigned"}}
	}';
	bad text;
	n integer;
	ids uuid[];
	owner_role uuid;
	audit_id uuid;
BEGIN
	-- The caller's tenant context must be the new tenant (withPlatformTenant); the context is never set here.
	IF p_tenant_id IS NULL OR current_setting('app.tenant_id', true) IS DISTINCT FROM p_tenant_id::text THEN
		RAISE EXCEPTION 'PROVISION_CONTEXT_MISMATCH' USING ERRCODE = '42501';
	END IF;
	SELECT v.arg INTO bad FROM (VALUES
		(1, 'slug', p_slug ~ '^[a-z0-9](-?[a-z0-9]){2,39}$' AND char_length(p_slug) <= 40),
		(2, 'name', btrim(p_name) <> '' AND char_length(p_name) <= 200),
		(3, 'domain', char_length(p_domain) <= 253 AND p_domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
			AND p_domain !~ '\.[0-9]+$' AND starts_with(p_domain, p_slug || '.')),
		(4, 'plan', p_plan_id IS NOT NULL),
		(5, 'branch_quota', p_branch_quota BETWEEN 1 AND 999999999),
		(6, 'user_quota', p_user_quota BETWEEN 1 AND 999999999),
		(7, 'master_key_version', p_master_key_version > 0),
		(8, 'master_key_kcv', p_master_key_kcv ~ '^[0-9a-f]{16}$'),
		(9, 'wrapped_dek', octet_length(p_wrapped_dek) = 64),
		(10, 'dek_kcv', p_dek_kcv ~ '^[0-9a-f]{16}$'),
		(11, 'wrapped_index_key', octet_length(p_wrapped_index_key) = 64),
		(12, 'index_key_kcv', p_index_key_kcv ~ '^[0-9a-f]{16}$'),
		(13, 'branch', p_branch_id IS NOT NULL AND btrim(p_branch_name) <> '' AND char_length(p_branch_name) <= 200),
		(14, 'owner', p_owner_id IS NOT NULL AND btrim(p_owner_name) <> '' AND char_length(p_owner_name) <= 200
			AND (p_owner_email IS NOT NULL OR p_owner_phone IS NOT NULL)
			AND (p_owner_email IS NULL OR (p_owner_email = lower(p_owner_email) AND char_length(p_owner_email) <= 254
				AND p_owner_email ~ '^[^@[:space:]]+@[^@[:space:]]+$'))
			AND (p_owner_phone IS NULL OR p_owner_phone ~ '^\+[1-9][0-9]{6,14}$')),
		(15, 'activation_token_hash', octet_length(p_activation_token_hash) = 32),
		(16, 'admin', p_admin_id IS NOT NULL)
	) AS v(n, arg, ok) WHERE NOT coalesce(v.ok, false) ORDER BY v.n LIMIT 1;
	IF bad IS NOT NULL THEN
		RAISE EXCEPTION 'PROVISION_ARGUMENT_INVALID' USING ERRCODE = '22023', DETAIL = 'argument: ' || bad;
	END IF;
	IF p_slug = ANY (reserved) THEN
		RAISE EXCEPTION 'PROVISION_SLUG_RESERVED' USING ERRCODE = '22023';
	END IF;
	-- FOR SHARE: a concurrent retirement of the plan (active -> false) waits for this transaction, so
	-- a subscription never lands on a plan retired in between. plans is not an RBAC row (no lock-order rule).
	PERFORM 1 FROM public.plans AS p WHERE p.id = p_plan_id AND p.active FOR SHARE;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'PROVISION_PLAN_UNKNOWN' USING ERRCODE = 'P0002';
	END IF;
	ids := ARRAY(SELECT encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
		PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
		FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid FROM generate_series(1, 11));

	-- A NEW tenant only: an existing id or slug skips the insert and nothing else is written.
	INSERT INTO public.tenants (id, tenant_id, name, slug) VALUES (p_tenant_id, p_tenant_id, p_name, p_slug)
		ON CONFLICT DO NOTHING;
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 1 THEN
		RAISE EXCEPTION 'PROVISION_TENANT_EXISTS' USING ERRCODE = '23505';
	END IF;
	INSERT INTO public.subscriptions (id, tenant_id, plan_id, branch_quota, user_quota, used_branches, used_users)
		VALUES (ids[1], p_tenant_id, p_plan_id, p_branch_quota, p_user_quota, 1, 1);
	INSERT INTO public.tenant_domains (id, tenant_id, hostname, is_default) VALUES (ids[2], p_tenant_id, p_domain, true)
		ON CONFLICT DO NOTHING;
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 1 THEN
		RAISE EXCEPTION 'PROVISION_DOMAIN_TAKEN' USING ERRCODE = '23505';
	END IF;
	INSERT INTO public.tenant_encryption_keys (id, tenant_id, key_version, master_key_version, master_key_kcv,
			wrapped_dek_enc, dek_kcv)
		VALUES (ids[3], p_tenant_id, 1, p_master_key_version, p_master_key_kcv, p_wrapped_dek, p_dek_kcv);
	INSERT INTO public.tenant_index_keys (id, tenant_id, master_key_version, master_key_kcv,
			wrapped_index_key_enc, index_key_kcv)
		VALUES (ids[4], p_tenant_id, p_master_key_version, p_master_key_kcv, p_wrapped_index_key, p_index_key_kcv);

	-- Lock order (0021 / 0022): the RBAC revision row before any branch, role, grant, user or assignment.
	PERFORM public.rbac_revision_lock_current();
	INSERT INTO public.branches (id, tenant_id, name) VALUES (p_branch_id, p_tenant_id, p_branch_name);
	-- Owner grants are insertable only by the transaction that inserted the owner role (xmin rule, 0015).
	INSERT INTO public.roles (id, tenant_id, name, system_key, is_system)
		SELECT ids[6 + t.n], p_tenant_id, t.value ->> 'name', t.key, true
		FROM jsonb_each(templates) WITH ORDINALITY AS t(key, value, n);
	INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, scope)
		SELECT p_tenant_id, r.id, g.key, g.value #>> '{}'
		FROM jsonb_each(templates) AS t(key, value)
		JOIN public.roles AS r ON r.tenant_id = p_tenant_id AND r.system_key = t.key
		CROSS JOIN LATERAL jsonb_each(t.value -> 'grants') AS g(key, value);
	INSERT INTO public.users (id, tenant_id, full_name, email, phone_e164, status)
		VALUES (p_owner_id, p_tenant_id, p_owner_name, p_owner_email, p_owner_phone, 'invited');
	SELECT r.id INTO owner_role FROM public.roles AS r WHERE r.tenant_id = p_tenant_id AND r.system_key = 'owner';
	INSERT INTO public.user_branch_roles (id, tenant_id, user_id, branch_id, role_id)
		VALUES (ids[5], p_tenant_id, p_owner_id, NULL, owner_role);
	-- Only the digest is stored (never the token); 72 h is the activation maximum (CHECK of 0018).
	INSERT INTO public.user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at)
		VALUES (ids[6], p_tenant_id, p_owner_id, 'activation', p_activation_token_hash,
			pg_catalog.now() + interval '72 hours');
	audit_id := public.platform_record_tenant_audit(p_tenant_id, p_admin_id, 'platform.tenant.created', NULL, NULL,
		jsonb_build_object('planId', p_plan_id, 'branchQuota', p_branch_quota, 'userQuota', p_user_quota),
		p_ip, p_request_id);
	RETURN audit_id;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.provision_tenant(uuid, text, text, text, uuid, integer, integer, integer, text,
	bytea, text, bytea, text, uuid, text, uuid, text, text, text, bytea, uuid, inet, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.provision_tenant(uuid, text, text, text, uuid, integer, integer, integer, text,
	bytea, text, bytea, text, uuid, text, uuid, text, text, text, bytea, uuid, inet, uuid) TO spa_platform;
