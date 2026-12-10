-- S16-11b (owner decision 2026-12-10, docs/plan/tasks/S16.md S16-11 item 2; erd.md §2 / "Khung mặc
-- định của cơ sở mới"; CLAUDE.md invariants 1 (exception 3), 7 and 8; tenant-data and db-migration
-- skills). Hand-written, no snapshot (no table or column change), only a journal entry.
-- (a) platform_record_tenant_audit is copied verbatim from 0024 (lines 104-158) with ONE added
--     catalogue entry: platform.tenant.booking_defaults_applied, object branch, no before, no after.
--     The closed catalogue grows from 7 to 8 actions; shape checks are unchanged.
-- (b) provision_tenant is copied verbatim from 0088 (lines 71-187) with ONE added statement: right
--     after branch_booking_defaults_apply(p_branch_id, true), the platform audit of that copy
--     (object = the first branch), before the platform.tenant.created audit it still returns.
-- Signatures, SECURITY DEFINER, owner spa_migrator, fixed search_path and ACLs stay unchanged
-- (CREATE OR REPLACE keeps owner and grants). No new grant, table, policy or role.
-- Safe in one transaction: two function replacements, no lock on data.
-- Rollback (spa_migrator, one transaction): CREATE OR REPLACE platform_record_tenant_audit with the
--     body of 0024 lines 104-158 and provision_tenant with the body of 0088 lines 71-187. Rows already
--     written (platform.tenant.booking_defaults_applied, branch.booking_defaults_applied) stay: the
--     audit is append-only and the action columns have no closed CHECK, so they remain valid.
CREATE OR REPLACE FUNCTION public.platform_record_tenant_audit(
	p_tenant_id uuid, p_admin_id uuid, p_action text, p_object_id uuid,
	p_before jsonb, p_after jsonb, p_ip inet, p_request_id uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	catalogue constant jsonb := '{
		"platform.tenant.created": {"object": "tenant", "before": null,
			"after": {"planId": "uuid", "branchQuota": "count", "userQuota": "count"}},
		"platform.tenant.suspended": {"object": "tenant", "before": {"status": "status"}, "after": {"status": "status"}},
		"platform.tenant.reactivated": {"object": "tenant", "before": {"status": "status"}, "after": {"status": "status"}},
		"platform.tenant.domain_added": {"object": "tenant_domain", "before": null, "after": null},
		"platform.tenant.domain_removed": {"object": "tenant_domain", "before": null, "after": null},
		"platform.tenant.subscription_changed": {"object": "subscription",
			"before": {"planId": "uuid", "branchQuota": "count", "userQuota": "count"},
			"after": {"planId": "uuid", "branchQuota": "count", "userQuota": "count"}},
		"platform.tenant.owner_link_issued": {"object": "user", "before": null, "after": null},
		"platform.tenant.booking_defaults_applied": {"object": "branch", "before": null, "after": null}
	}';
	rule jsonb := catalogue -> p_action;
	otype text := rule ->> 'object';
	oid uuid := CASE WHEN otype = 'tenant' THEN p_tenant_id ELSE p_object_id END;
	event uuid := encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
		PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
		FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid;
BEGIN
	IF p_tenant_id IS NULL OR p_admin_id IS NULL OR p_action IS NULL THEN
		RAISE EXCEPTION 'platform_record_tenant_audit: tenant, admin and action are required' USING ERRCODE = '22004';
	END IF;
	IF rule IS NULL OR oid IS NULL OR (otype = 'tenant' AND p_object_id IS NOT NULL)
	   OR NOT public.platform_audit_shape_ok(p_before, rule -> 'before')
	   OR NOT public.platform_audit_shape_ok(p_after, rule -> 'after') THEN
		RAISE EXCEPTION 'platform_record_tenant_audit: event outside the closed catalogue' USING ERRCODE = '22023';
	END IF;
	IF NOT EXISTS (SELECT 1 FROM public.platform_admins AS a WHERE a.id = p_admin_id AND a.status = 'active') THEN
		RAISE EXCEPTION 'platform_record_tenant_audit: unknown or inactive admin' USING ERRCODE = 'P0002';
	END IF;
	-- The caller's tenant context must be the target (withPlatformTenant): no set_config here.
	IF current_setting('app.tenant_id', true) IS DISTINCT FROM p_tenant_id::text THEN
		RAISE EXCEPTION 'platform_record_tenant_audit: the tenant context is not the target tenant' USING ERRCODE = '42501';
	END IF;
	IF NOT EXISTS (SELECT 1 FROM public.tenants AS t WHERE t.id = p_tenant_id) THEN
		RAISE EXCEPTION 'platform_record_tenant_audit: unknown tenant' USING ERRCODE = 'P0002';
	END IF;
	INSERT INTO public.outbox_events (id, tenant_id, event_type, payload_version, payload)
	VALUES (event, p_tenant_id, 'audit.' || p_action, 1, jsonb_build_object(
		'action', p_action, 'actor', jsonb_build_object('kind', 'platform', 'id', p_admin_id),
		'object', jsonb_build_object('type', otype, 'id', oid),
		'before', coalesce(p_before, 'null'::jsonb), 'after', coalesce(p_after, 'null'::jsonb)));
	INSERT INTO public.audit_logs (id, tenant_id, outbox_event_id, actor_kind, actor_id, action,
		object_type, object_id, before, after, ip, request_id)
	VALUES (event, p_tenant_id, event, 'platform', p_admin_id, p_action, otype, oid,
		p_before, p_after, p_ip, p_request_id);
	INSERT INTO public.platform_audit_logs (id, admin_id, action, target_tenant_id, before, after, ip, request_id)
	VALUES (event, p_admin_id, p_action, p_tenant_id, p_before, p_after, p_ip, p_request_id);
	RETURN event;
END $$;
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
	PERFORM public.platform_record_tenant_audit(p_tenant_id, p_admin_id, 'platform.tenant.booking_defaults_applied',
		p_branch_id, NULL, NULL, p_ip, p_request_id);
	audit_id := public.platform_record_tenant_audit(p_tenant_id, p_admin_id, 'platform.tenant.created', NULL, NULL,
		jsonb_build_object('planId', p_plan_id, 'branchQuota', p_branch_quota, 'userQuota', p_user_quota),
		p_ip, p_request_id);
	RETURN audit_id;
END $$;
