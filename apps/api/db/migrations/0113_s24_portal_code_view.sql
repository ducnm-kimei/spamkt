-- S24-03a1 (docs/plan/permissions.md §2 / §7.12, erd.md §18; CLAUDE.md invariants 1, 3 and 7; tenant-data
-- and db-migration skills). Hand-written, no drizzle snapshot, only a journal entry.
-- (a) customer_verification_codes.code_enc: nullable envelope of the 6 digits of a COUNTER code (binding
--     "customer_verification_codes.code_enc:<id>"), so the counter can show the code once more while it
--     is live. CHECK code_enc_envelope (33..128 bytes) and code_enc_shape (only a counter code that is
--     neither consumed nor invalidated may carry it). spa_app gets SELECT, INSERT and UPDATE on the
--     column only (UPDATE is for the scrub job and the trigger; bindings_final is untouched, so the
--     column is not frozen).
-- (b) Trigger code_scrub (BEFORE UPDATE, fires after attempts and bindings_final, before proof_final):
--     refuses an UPDATE that sets code_enc to a new non-NULL value (42501: it is written at INSERT only)
--     and nulls code_enc whenever the row ends up consumed or invalidated (consume, invalidate, 5th
--     failed attempt). Invoker function, fixed search_path, no PUBLIC execute.
-- (c) role_permissions_protect_owner is copied verbatim from 0093 (lines 30-62) plus two branches after
--     the channel.connect ones: customer.portal_code_view may be inserted or moved onto the owner and
--     manager system roles only, and on the manager role only at scope all. The only exact-quoted dotted
--     literals in the body are 'channel.connect' then 'customer.portal_code_view'.
-- (d) provision_tenant is copied verbatim from 0106 except "customer.portal_code_view":"all" in the owner
--     and manager templates (CREATE OR REPLACE keeps owner and grants).
-- (e) Backfill: owner and manager system roles of every tenant with a domain row get
--     customer.portal_code_view at all. spa_migrator is subject to FORCE RLS: enumerate
--     public.tenant_domains, lock EVERY tenant's RBAC revision first (0021 / 0022 lock order), then set
--     app.tenant_id per tenant. Owner grants need protect_owner disabled for the insert (as 0106). Replay
--     is a no-op (ON CONFLICT DO NOTHING); app.tenant_id is restored at the end. No audit row (migration).
-- Safe in one transaction: nullable column without default (no rewrite), cheap CHECK scan (short-lived
--     proofs only), two function replacements, a small idempotent insert per tenant; (c) precedes (e).
-- Rollback (spa_migrator, one transaction): lock every tenant's RBAC revision, set app.tenant_id per
--     tenant and DELETE the customer.portal_code_view grants (disable protect_owner around the owner
--     rows, enable it again); DROP TRIGGER code_scrub, DROP FUNCTION customer_verification_codes_scrub;
--     DROP CONSTRAINT code_enc_shape and code_enc_envelope; DROP COLUMN code_enc (drops its grants);
--     restore role_permissions_protect_owner from 0093 lines 30-62 and provision_tenant from 0106.
ALTER TABLE "customer_verification_codes" ADD COLUMN "code_enc" bytea;
--> statement-breakpoint
ALTER TABLE "customer_verification_codes" ADD CONSTRAINT "customer_verification_codes_code_enc_envelope" CHECK (code_enc IS NULL OR octet_length(code_enc) BETWEEN 33 AND 128);
--> statement-breakpoint
ALTER TABLE "customer_verification_codes" ADD CONSTRAINT "customer_verification_codes_code_enc_shape" CHECK (code_enc IS NULL OR (source = 'counter' AND consumed_at IS NULL AND invalidated_at IS NULL));
--> statement-breakpoint
GRANT SELECT ("code_enc"), INSERT ("code_enc"), UPDATE ("code_enc") ON TABLE "customer_verification_codes" TO spa_app;
--> statement-breakpoint
CREATE FUNCTION public.customer_verification_codes_scrub() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
	IF NEW.code_enc IS NOT NULL AND NEW.code_enc IS DISTINCT FROM OLD.code_enc THEN
		RAISE EXCEPTION 'code_enc cannot be set by update' USING ERRCODE = '42501';
	END IF;
	IF NEW.consumed_at IS NOT NULL OR NEW.invalidated_at IS NOT NULL THEN
		NEW.code_enc := NULL;
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.customer_verification_codes_scrub() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "code_scrub" BEFORE UPDATE ON public.customer_verification_codes FOR EACH ROW EXECUTE FUNCTION public.customer_verification_codes_scrub();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."role_permissions_protect_owner"() RETURNS trigger
	LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
	old_key text;
	new_key text;
	new_xmin xid;
BEGIN
	IF TG_OP IN ('UPDATE', 'DELETE') THEN
		SELECT r.system_key INTO old_key FROM public.roles AS r
		 WHERE r.tenant_id = OLD.tenant_id AND r.id = OLD.role_id;
		IF old_key = 'owner' THEN
			RAISE EXCEPTION 'grants of the owner role cannot be changed or deleted' USING ERRCODE = '42501';
		END IF;
	END IF;
	IF TG_OP = 'DELETE' THEN
		RETURN OLD;
	END IF;
	SELECT r.system_key, r.xmin INTO new_key, new_xmin FROM public.roles AS r
	 WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.role_id;
	IF TG_OP = 'UPDATE' AND new_key = 'owner' THEN
		RAISE EXCEPTION 'grants cannot be moved into the owner role' USING ERRCODE = '42501';
	END IF;
	IF TG_OP = 'INSERT' AND new_key = 'owner' AND new_xmin <> pg_current_xact_id()::xid THEN
		RAISE EXCEPTION 'grants of the owner role can only be added when it is created' USING ERRCODE = '42501';
	END IF;
	IF NEW.permission_key = 'channel.connect' AND (new_key IS NULL OR new_key NOT IN ('owner', 'manager')) THEN
		RAISE EXCEPTION 'channel.connect can be granted to the owner and manager system roles only' USING ERRCODE = '42501';
	END IF;
	IF NEW.permission_key = 'channel.connect' AND new_key = 'manager' AND NEW.scope IS DISTINCT FROM 'branch' THEN
		RAISE EXCEPTION 'channel.connect can be granted to the manager role at scope branch only' USING ERRCODE = '42501';
	END IF;
	IF NEW.permission_key = 'customer.portal_code_view' AND (new_key IS NULL OR new_key NOT IN ('owner', 'manager')) THEN
		RAISE EXCEPTION 'customer.portal_code_view can be granted to the owner and manager system roles only' USING ERRCODE = '42501';
	END IF;
	IF NEW.permission_key = 'customer.portal_code_view' AND new_key = 'manager' AND NEW.scope IS DISTINCT FROM 'all' THEN
		RAISE EXCEPTION 'customer.portal_code_view can be granted to the manager role at scope all only' USING ERRCODE = '42501';
	END IF;
	RETURN NEW;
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
		"owner": {"name":"Chủ sở hữu","grants":{"chat.view":"all","chat.send":"all","chat.assign":"all","chat.queue":"all","chat.recalled.view":"all","user.manage":"all","role.manage":"all","channel.connect":"all","channel.view":"all","customer.view":"all","customer.edit":"all","customer.clinical.view":"all","customer.clinical.note":"all","customer.phone.full":"all","customer.import":"all","customer.export":"all","customer.portal_invite":"all","customer.portal_code_view":"all","customer.package":"all","customer.order":"all","customer.payment":"all","conversation.delete":"all","appointment.approve":"all","appointment.create":"all","appointment.view":"all","booking.settings":"all","portal.settings":"all","shift.manage":"all","shift.view":"all","campaign.create":"all","campaign.approve":"all","report.view":"all","inventory.view":"all","inventory.consume":"all","inventory.manage":"all","tenant.settings":"all","subscription.manage":"all","audit.view":"all"}},
		"manager": {"name":"Quản lý","grants":{"chat.view":"branch","chat.send":"branch","chat.assign":"branch","chat.queue":"branch","chat.recalled.view":"branch","user.manage":"branch","role.manage":"branch","channel.connect":"branch","channel.view":"branch","customer.view":"all","customer.edit":"all","customer.clinical.view":"all","customer.clinical.note":"all","customer.phone.full":"all","customer.portal_invite":"all","customer.portal_code_view":"all","customer.package":"all","customer.order":"all","customer.payment":"all","appointment.approve":"branch","appointment.create":"branch","appointment.view":"branch","booking.settings":"branch","portal.settings":"branch","shift.manage":"branch","shift.view":"branch","shift.register":"own","campaign.create":"branch","campaign.approve":"branch","report.view":"branch","inventory.view":"branch","inventory.consume":"branch","inventory.manage":"branch"}},
		"doctor": {"name":"Bác sỹ","grants":{"chat.view":"all","chat.send":"all","customer.view":"all","customer.clinical.view":"all","customer.clinical.note":"all","appointment.view":"own","shift.view":"branch","shift.register":"own","report.view":"own","inventory.view":"all"}},
		"sale": {"name":"Sale","grants":{"chat.view":"assigned","chat.send":"assigned","chat.queue":"branch","customer.view":"assigned","customer.edit":"assigned","customer.portal_invite":"assigned","customer.package":"assigned","customer.order":"assigned","customer.payment":"assigned","appointment.create":"assigned","appointment.view":"assigned","shift.view":"branch","report.view":"own"}},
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
--> statement-breakpoint
DO $$
DECLARE
	t uuid;
	prev text := pg_catalog.current_setting('app.tenant_id', true);
BEGIN
	FOR t IN SELECT DISTINCT d.tenant_id FROM public.tenant_domains AS d ORDER BY 1 LOOP
		PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
		PERFORM public.rbac_revision_lock_current();
	END LOOP;
	ALTER TABLE public.role_permissions DISABLE TRIGGER protect_owner;
	FOR t IN SELECT DISTINCT d.tenant_id FROM public.tenant_domains AS d ORDER BY 1 LOOP
		PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
		INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, scope)
			SELECT r.tenant_id, r.id, 'customer.portal_code_view', 'all'
			FROM public.roles AS r
			WHERE r.tenant_id = t AND r.is_system AND r.system_key IN ('owner', 'manager')
			ON CONFLICT DO NOTHING;
	END LOOP;
	ALTER TABLE public.role_permissions ENABLE TRIGGER protect_owner;
	-- Back to the state the migration started in (unset stays unset, as far as a transaction-local
	-- setting can: NULL is stored as an empty string, which the fail-closed policies refuse as before).
	PERFORM pg_catalog.set_config('app.tenant_id', prev, true);
END $$;
