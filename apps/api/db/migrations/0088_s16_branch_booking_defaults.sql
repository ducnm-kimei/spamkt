-- S16-02a (decision 2026-12-08 B1-B4, erd.md §2 / §14; CLAUDE.md invariants 1 and 8; tenant-data and
-- db-migration skills). Hand-written, no snapshot (as 0085): one nullable column, a CHECK, a partial
-- unique index, one SECURITY INVOKER function and provision_tenant re-created.
-- (a) services.sample_key marks the sample services of the default booking frame (B3); NULL for
--     services the spa makes. spa_app may INSERT it (table grant) but never UPDATE it.
-- (b) branch_booking_defaults_apply(branch, seed_services) is the single definition of the frame:
--     settings (B2), 08:00-20:00 on all seven weekdays, two beds, the two sample services when
--     seed_services (only for a tenant without any service yet), and the branch offers every active
--     sample service. SECURITY INVOKER under the caller's RLS: tenant from app.tenant_id only, no
--     set_config, no exception block. No staff, performer, skill or shift (B4); nothing published to
--     the customer app (no portal_* row). A second call for one branch fails on the settings PK.
-- (c) provision_tenant is copied verbatim from 0085 with ONE added line: the first branch gets the
--     frame with seed_services in the same transaction, before the platform.tenant.created audit.
--     Signature, SECURITY DEFINER, fixed search_path and ACLs stay unchanged (CREATE OR REPLACE).
-- No backfill (B1): branches that already exist keep what they have.
-- Safe in one transaction: a nullable column without default (no rewrite), an index on a small
-- table, functions and grants; no enum value, no CONCURRENTLY.
-- Rollback (spa_migrator, one transaction): restore provision_tenant from 0085;
--     DROP FUNCTION public.branch_booking_defaults_apply(uuid, boolean); DROP INDEX services_sample_key;
--     ALTER TABLE services DROP COLUMN sample_key; (rows already created stay as ordinary spa data).
ALTER TABLE "services" ADD COLUMN "sample_key" text;
--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_sample_key_format" CHECK (sample_key ~ '^[a-z][a-z0-9_]{0,39}$');
--> statement-breakpoint
CREATE UNIQUE INDEX "services_sample_key" ON "services" USING btree ("tenant_id", "sample_key") WHERE "sample_key" IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION public.branch_booking_defaults_apply(p_branch_id uuid, p_seed_services boolean)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	t uuid;
BEGIN
	IF coalesce(current_setting('app.tenant_id', true), '') = '' THEN
		RAISE EXCEPTION 'BOOKING_DEFAULTS_CONTEXT_MISSING' USING ERRCODE = '42501';
	END IF;
	SELECT b.tenant_id INTO t FROM public.branches AS b WHERE b.id = p_branch_id AND b.status = 'active';
	IF t IS NULL THEN
		RAISE EXCEPTION 'BOOKING_DEFAULTS_BRANCH_UNKNOWN' USING ERRCODE = 'P0002';
	END IF;
	INSERT INTO public.branch_booking_settings (tenant_id, branch_id, min_lead_minutes, max_advance_days,
			slot_step_minutes, use_shifts)
		VALUES (t, p_branch_id, 60, 30, 30, false);
	INSERT INTO public.branch_opening_hours (tenant_id, branch_id, weekday, opens_at, closes_at)
		SELECT t, p_branch_id, d.n, time '08:00', time '20:00' FROM generate_series(1, 7) AS d(n);
	INSERT INTO public.resources (id, tenant_id, branch_id, name, kind, capacity)
		SELECT encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
			PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
			FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid, t, p_branch_id, r.name, 'bed', 1
		FROM (VALUES ('Giường 1'), ('Giường 2')) AS r(name);
	IF p_seed_services THEN
		IF EXISTS (SELECT 1 FROM public.services) THEN
			RAISE EXCEPTION 'BOOKING_DEFAULTS_SERVICES_EXIST' USING ERRCODE = '55000';
		END IF;
		INSERT INTO public.services (id, tenant_id, sample_key, name, category, description, duration_minutes,
				cleanup_minutes, price_vnd, requires_doctor, resource_kind, sort_order)
			SELECT encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
				PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
				FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid, t, s.sample_key, s.name, 'Mẫu',
				'Dịch vụ mẫu: sửa hoặc lưu trữ khi không dùng.', s.duration_minutes, 0, NULL, false, 'bed', s.sort_order
			FROM (VALUES ('facial_basic', 'Mẫu - Chăm sóc da cơ bản', 60, 1),
				('head_spa', 'Mẫu - Gội đầu dưỡng sinh', 45, 2)) AS s(sample_key, name, duration_minutes, sort_order);
	END IF;
	PERFORM 1 FROM public.services AS s WHERE s.sample_key IS NOT NULL AND s.status = 'active' FOR SHARE;
	INSERT INTO public.branch_services (tenant_id, branch_id, service_id)
		SELECT t, p_branch_id, s.id FROM public.services AS s WHERE s.sample_key IS NOT NULL AND s.status = 'active';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.branch_booking_defaults_apply(uuid, boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.branch_booking_defaults_apply(uuid, boolean) TO spa_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.provision_tenant(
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
		"owner": {"name":"Chủ sở hữu","grants":{"chat.view":"all","chat.send":"all","chat.assign":"all","chat.queue":"all","chat.recalled.view":"all","user.manage":"all","role.manage":"all","channel.connect":"all","channel.view":"all","customer.view":"all","customer.edit":"all","customer.clinical.view":"all","customer.clinical.note":"all","customer.phone.full":"all","customer.import":"all","customer.export":"all","customer.portal_invite":"all","customer.package":"all","conversation.delete":"all","appointment.approve":"all","appointment.create":"all","appointment.view":"all","booking.settings":"all","portal.settings":"all","shift.manage":"all","shift.view":"all","campaign.create":"all","campaign.approve":"all","report.view":"all","inventory.view":"all","inventory.consume":"all","inventory.manage":"all","tenant.settings":"all","subscription.manage":"all","audit.view":"all"}},
		"manager": {"name":"Quản lý","grants":{"chat.view":"branch","chat.send":"branch","chat.assign":"branch","chat.queue":"branch","chat.recalled.view":"branch","user.manage":"branch","role.manage":"branch","channel.view":"branch","customer.view":"branch","customer.edit":"branch","customer.clinical.view":"branch","customer.clinical.note":"branch","customer.phone.full":"branch","customer.portal_invite":"branch","customer.package":"branch","appointment.approve":"branch","appointment.create":"branch","appointment.view":"branch","booking.settings":"branch","portal.settings":"branch","shift.manage":"branch","shift.view":"branch","shift.register":"own","campaign.create":"branch","campaign.approve":"branch","report.view":"branch","inventory.view":"branch","inventory.consume":"branch","inventory.manage":"branch"}},
		"doctor": {"name":"Bác sỹ","grants":{"chat.view":"all","chat.send":"all","customer.view":"all","customer.clinical.view":"all","customer.clinical.note":"all","appointment.view":"own","shift.view":"branch","shift.register":"own","report.view":"own","inventory.view":"all"}},
		"sale": {"name":"Sale","grants":{"chat.view":"assigned","chat.send":"assigned","chat.queue":"branch","customer.view":"assigned","customer.edit":"assigned","customer.portal_invite":"assigned","customer.package":"assigned","appointment.create":"assigned","appointment.view":"assigned","shift.view":"branch","report.view":"own"}},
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
	PERFORM public.branch_booking_defaults_apply(p_branch_id, true);
	audit_id := public.platform_record_tenant_audit(p_tenant_id, p_admin_id, 'platform.tenant.created', NULL, NULL,
		jsonb_build_object('planId', p_plan_id, 'branchQuota', p_branch_quota, 'userQuota', p_user_quota),
		p_ip, p_request_id);
	RETURN audit_id;
END $$;
