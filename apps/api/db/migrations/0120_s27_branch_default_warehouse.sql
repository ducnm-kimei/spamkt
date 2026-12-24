-- S27-03 / Q-96 (a); CLAUDE.md invariants 1 and 8; tenant-data and db-migration skills.
-- Hand-written, no snapshot (function only, as 0091): every new branch gets one active default
-- warehouse "Kho chính" (branch_id = the branch, is_default = true), even when the plan has no
-- inventory feature. branch_booking_defaults_apply is copied verbatim from 0089 (lines 98-153)
-- with ONE added final step; it is skipped when the branch already has any warehouse.
-- Both callers already call the function in the caller's transaction (provision_tenant, 0114, and
-- BranchService.create), before their audit, so provision_tenant is not recreated and there is no
-- new audit action. No backfill: existing branches are untouched.
-- CREATE OR REPLACE keeps owner spa_migrator, SECURITY INVOKER, the fixed search_path and the ACL
-- (spa_app EXECUTE only), so there is no GRANT or REVOKE. No new table, column, policy or role.
-- Safe in one transaction: one function replacement, no lock on data; the insert runs under the
-- caller's forced tenant RLS.
-- Rollback (spa_migrator, one transaction): CREATE OR REPLACE the function with the body of 0089 lines 98-153; created warehouses stay as ordinary spa data.
CREATE OR REPLACE FUNCTION public.branch_booking_defaults_apply(p_branch_id uuid, p_seed_services boolean)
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
	INSERT INTO public.shift_templates (id, tenant_id, branch_id, name, preset_key)
		SELECT encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
			PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
			FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid, t, p_branch_id, s.name, s.preset_key
		FROM (VALUES ('full_day', 'Cả ngày'), ('morning', 'Ca sáng'), ('afternoon', 'Ca chiều')) AS s(preset_key, name);
	-- Full day = the B2 hours above; morning + afternoon = full day.
	INSERT INTO public.shift_template_segments (id, tenant_id, template_id, branch_id, position, starts_local, ends_local)
		SELECT encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
			PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
			FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid, t, st.id, p_branch_id, 1, s.starts_local, s.ends_local
		FROM (VALUES ('full_day', time '08:00', time '20:00'), ('morning', time '08:00', time '14:00'),
			('afternoon', time '14:00', time '20:00')) AS s(preset_key, starts_local, ends_local)
		JOIN public.shift_templates AS st ON st.branch_id = p_branch_id AND st.preset_key = s.preset_key;
	PERFORM public.staff_weekly_schedule_apply(p_branch_id, h.user_id)
		FROM (SELECT DISTINCT r.user_id FROM public.user_branch_roles AS r
			JOIN public.users AS u ON u.id = r.user_id AND u.status <> 'disabled'
			WHERE r.branch_id IS NULL OR r.branch_id = p_branch_id) AS h;
	-- S27-03 (Q-96 (a)): one default warehouse per new branch; skipped when the branch already has one.
	IF NOT EXISTS (SELECT 1 FROM public.warehouses AS w WHERE w.branch_id = p_branch_id) THEN
		INSERT INTO public.warehouses (id, tenant_id, branch_id, name, is_default, status)
			VALUES (encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
				PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
				FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid, t, p_branch_id, 'Kho chính', true, 'active');
	END IF;
END $$;
