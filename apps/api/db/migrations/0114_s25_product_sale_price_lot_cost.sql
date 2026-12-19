-- S25-01a (Q-89, Q-95, permissions.md §2 / §7.10, erd.md §2.4 / §17; CLAUDE.md invariants 1, 3 and 9;
-- tenant-data and db-migration skills). Hand-written, no drizzle snapshot, only a journal entry.
-- (a) Backfill: owner (all) and manager (branch) system roles of every tenant with a domain row get
--     inventory.cost_view. spa_migrator is subject to FORCE RLS, so tenants come from
--     public.tenant_domains (no RLS); domain-less tenants are skipped. The DO block is copied from
--     0078: lock every tenant's RBAC revision first (0021 / 0022 lock order), disable protect_owner
--     around owner inserts (only spa_migrator owns the table and ALTER TABLE holds ACCESS EXCLUSIVE
--     until COMMIT), re-enable it and restore app.tenant_id. ON CONFLICT makes replays idempotent;
--     no audit row (migration, not a user action).
-- (b) products.sale_price_vnd bigint nullable (no default, no rewrite): CHECK range 0..2147483647
--     and CHECK retail-only (kind = 'retail' OR sale_price_vnd IS NULL); spa_app may UPDATE only
--     that column (column grant).
-- (c) stock_lots gains nullable unit_cost_vnd bigint and supplier_lot_code text with range and
--     length CHECKs; grants unchanged (stays SELECT-only, immutable by privilege).
-- (d) stock_movements gains the same two nullable columns as INSERT-only grants, range/length
--     CHECKs and stock_movements_receipt_lot_meta (cost/supplier code only on a receipt that names
--     a lot). No rewrite; stock_movements_lot_code_length is not changed.
-- (e) stock_movements_apply() is replaced (SECURITY DEFINER, fixed search_path, REVOKE ALL FROM
--     PUBLIC re-issued): inserts the lot with unit_cost_vnd and supplier_lot_code on positive
--     quantity, compares the stored expiry and, for receipts, the immutable lot cost
--     (stock_lots_cost_match). stock_movements_prepare() is untouched.
-- (f) provision_tenant is copied verbatim from 0113 except "inventory.cost_view":"all" in the owner
--     template and "inventory.cost_view":"branch" in the manager template (CREATE OR REPLACE keeps
--     owner and grants).
-- Safe in one transaction (no CONCURRENTLY): nullable columns without default (no table rewrite),
--     cheap validated CHECK scans, a tiny idempotent insert per tenant, two function replacements.
-- Rollback (spa_migrator, one transaction): restore provision_tenant from 0113; lock every tenant's
--     RBAC revision first, then per tenant set app.tenant_id and DELETE the inventory.cost_view
--     grants (disable protect_owner around owner rows, enable it again); restore
--     stock_movements_apply() from 0083; DROP CONSTRAINT stock_movements_receipt_lot_meta,
--     stock_movements_supplier_lot_code_length, stock_movements_unit_cost_range; DROP COLUMN
--     unit_cost_vnd, supplier_lot_code (drops their grants) on stock_movements; DROP CONSTRAINT
--     stock_lots_supplier_lot_code_length, stock_lots_unit_cost_range; DROP COLUMN unit_cost_vnd,
--     supplier_lot_code on stock_lots; DROP CONSTRAINT products_sale_price_retail_only,
--     products_sale_price_range; DROP COLUMN sale_price_vnd on products.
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
			SELECT r.tenant_id, r.id, g.permission_key, g.scope
			FROM public.roles AS r
			JOIN (VALUES ('owner', 'inventory.cost_view', 'all'), ('manager', 'inventory.cost_view', 'branch')) AS g(system_key, permission_key, scope)
				ON g.system_key = r.system_key
			WHERE r.tenant_id = t AND r.is_system
			ON CONFLICT DO NOTHING;
	END LOOP;
	ALTER TABLE public.role_permissions ENABLE TRIGGER protect_owner;
	-- Back to the state the migration started in (unset stays unset, as far as a transaction-local
	-- setting can: NULL is stored as an empty string, which the fail-closed policies refuse as before).
	PERFORM pg_catalog.set_config('app.tenant_id', prev, true);
END $$;
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "sale_price_vnd" bigint;
--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_sale_price_range" CHECK ("sale_price_vnd" BETWEEN 0 AND 2147483647);
--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_sale_price_retail_only" CHECK ("kind" = 'retail' OR "sale_price_vnd" IS NULL);
--> statement-breakpoint
GRANT UPDATE ("sale_price_vnd") ON TABLE "products" TO spa_app;
--> statement-breakpoint
ALTER TABLE "stock_lots" ADD COLUMN "unit_cost_vnd" bigint, ADD COLUMN "supplier_lot_code" text;
--> statement-breakpoint
ALTER TABLE "stock_lots" ADD CONSTRAINT "stock_lots_unit_cost_range" CHECK ("unit_cost_vnd" BETWEEN 0 AND 2147483647);
--> statement-breakpoint
ALTER TABLE "stock_lots" ADD CONSTRAINT "stock_lots_supplier_lot_code_length" CHECK (char_length("supplier_lot_code") BETWEEN 1 AND 40);
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD COLUMN "unit_cost_vnd" bigint, ADD COLUMN "supplier_lot_code" text;
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_unit_cost_range" CHECK ("unit_cost_vnd" BETWEEN 0 AND 2147483647);
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_supplier_lot_code_length" CHECK (char_length("supplier_lot_code") BETWEEN 1 AND 40);
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_receipt_lot_meta" CHECK (("unit_cost_vnd" IS NULL AND "supplier_lot_code" IS NULL) OR ("kind" = 'receipt' AND "lot_code" <> ''));
--> statement-breakpoint
GRANT INSERT ("unit_cost_vnd", "supplier_lot_code") ON TABLE "stock_movements" TO spa_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."stock_movements_apply"() RETURNS trigger
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	lot_expiry date;
	lot_cost bigint;
BEGIN
	IF NEW."quantity" > 0 THEN
		INSERT INTO public.stock_balances (tenant_id, warehouse_id, product_id, lot_code, quantity, last_movement_id, updated_at)
		VALUES (NEW."tenant_id", NEW."warehouse_id", NEW."product_id", NEW."lot_code", NEW."quantity", NEW."id", now())
		ON CONFLICT (tenant_id, warehouse_id, product_id, lot_code) DO UPDATE
		SET quantity = stock_balances.quantity + EXCLUDED.quantity,
		    last_movement_id = EXCLUDED.last_movement_id, updated_at = EXCLUDED.updated_at;
	ELSE
		UPDATE public.stock_balances
		   SET quantity = quantity + NEW."quantity", last_movement_id = NEW."id", updated_at = now()
		 WHERE tenant_id = NEW."tenant_id" AND warehouse_id = NEW."warehouse_id"
		   AND product_id = NEW."product_id" AND lot_code = NEW."lot_code"
		   AND quantity + NEW."quantity" >= 0;
		IF NOT FOUND THEN
			RAISE EXCEPTION 'insufficient stock' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_balances_quantity_nonneg', DETAIL = 'line_no=' || NEW."line_no";
		END IF;
	END IF;
	IF NEW."lot_code" <> '' THEN
		IF NEW."quantity" > 0 THEN
			INSERT INTO public.stock_lots (tenant_id, product_id, lot_code, expiry_date, unit_cost_vnd, supplier_lot_code)
			VALUES (NEW."tenant_id", NEW."product_id", NEW."lot_code", NEW."expiry_date", NEW."unit_cost_vnd", NEW."supplier_lot_code")
			ON CONFLICT DO NOTHING;
		END IF;
		SELECT expiry_date, unit_cost_vnd INTO lot_expiry, lot_cost FROM public.stock_lots
		 WHERE tenant_id = NEW."tenant_id" AND product_id = NEW."product_id" AND lot_code = NEW."lot_code";
		IF NOT FOUND THEN
			RAISE EXCEPTION 'insufficient stock' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_balances_quantity_nonneg', DETAIL = 'line_no=' || NEW."line_no";
		END IF;
		IF lot_expiry IS DISTINCT FROM NEW."expiry_date" THEN
			RAISE EXCEPTION 'lot expiry mismatch' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_lots_expiry_match';
		END IF;
		IF NEW."kind" = 'receipt' AND lot_cost IS DISTINCT FROM NEW."unit_cost_vnd" THEN
			RAISE EXCEPTION 'lot cost mismatch' USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_lots_cost_match';
		END IF;
	END IF;
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."stock_movements_apply"() FROM PUBLIC;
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
		"owner": {"name":"Chủ sở hữu","grants":{"chat.view":"all","chat.send":"all","chat.assign":"all","chat.queue":"all","chat.recalled.view":"all","user.manage":"all","role.manage":"all","channel.connect":"all","channel.view":"all","customer.view":"all","customer.edit":"all","customer.clinical.view":"all","customer.clinical.note":"all","customer.phone.full":"all","customer.import":"all","customer.export":"all","customer.portal_invite":"all","customer.portal_code_view":"all","customer.package":"all","customer.order":"all","customer.payment":"all","conversation.delete":"all","appointment.approve":"all","appointment.create":"all","appointment.view":"all","booking.settings":"all","portal.settings":"all","shift.manage":"all","shift.view":"all","campaign.create":"all","campaign.approve":"all","report.view":"all","inventory.view":"all","inventory.consume":"all","inventory.manage":"all","inventory.cost_view":"all","tenant.settings":"all","subscription.manage":"all","audit.view":"all"}},
		"manager": {"name":"Quản lý","grants":{"chat.view":"branch","chat.send":"branch","chat.assign":"branch","chat.queue":"branch","chat.recalled.view":"branch","user.manage":"branch","role.manage":"branch","channel.connect":"branch","channel.view":"branch","customer.view":"all","customer.edit":"all","customer.clinical.view":"all","customer.clinical.note":"all","customer.phone.full":"all","customer.portal_invite":"all","customer.portal_code_view":"all","customer.package":"all","customer.order":"all","customer.payment":"all","appointment.approve":"branch","appointment.create":"branch","appointment.view":"branch","booking.settings":"branch","portal.settings":"branch","shift.manage":"branch","shift.view":"branch","shift.register":"own","campaign.create":"branch","campaign.approve":"branch","report.view":"branch","inventory.view":"branch","inventory.consume":"branch","inventory.manage":"branch","inventory.cost_view":"branch"}},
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
