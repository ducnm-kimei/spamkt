-- S16-04a (decisions C1/C2; erd.md §2.2 / §15; CLAUDE.md invariants 1, 3 and 8).
-- Hand-written, no snapshot (as 0088): nullable preset key, forced-RLS weekly schedules,
-- one SECURITY INVOKER function and the defaults function extended with C1/C2.
-- C1: each new branch gets full_day/morning/afternoon templates and one segment per template.
-- C2: role holders at that branch (including chain-wide roles) get seven weekly rows;
-- open days use full_day and closed days are NULL. Existing weekly rows are never overwritten.
-- No backfill, membership changes, audit changes or availability changes. No context override,
-- exception block or savepoint in either function; callers keep audit in the same transaction.
-- Safe in one transaction: nullable column without default, small-table indexes and new table;
-- no enum value, no CONCURRENTLY. Both functions use the caller's forced tenant RLS.
-- Rollback (spa_migrator, one transaction): restore branch_booking_defaults_apply from 0088;
-- DROP FUNCTION public.staff_weekly_schedule_apply(uuid, uuid); DROP TABLE staff_weekly_schedules;
-- DROP INDEX shift_templates_preset_key;
-- ALTER TABLE shift_templates DROP CONSTRAINT shift_templates_preset_key_value;
-- ALTER TABLE shift_templates DROP COLUMN preset_key; seeded templates remain ordinary spa data.
ALTER TABLE "shift_templates" ADD COLUMN "preset_key" text;
--> statement-breakpoint
ALTER TABLE "shift_templates" ADD CONSTRAINT "shift_templates_preset_key_value" CHECK (preset_key IN ('full_day', 'morning', 'afternoon'));
--> statement-breakpoint
CREATE UNIQUE INDEX "shift_templates_preset_key" ON "shift_templates" USING btree ("tenant_id", "branch_id", "preset_key") WHERE "preset_key" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "staff_weekly_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"weekday" smallint NOT NULL,
	"template_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staff_weekly_schedules_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "staff_weekly_schedules_day_key" UNIQUE ("tenant_id", "branch_id", "user_id", "weekday"),
	CONSTRAINT "staff_weekly_schedules_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id"),
	CONSTRAINT "staff_weekly_schedules_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "staff_weekly_schedules_template_fk" FOREIGN KEY ("tenant_id", "template_id", "branch_id") REFERENCES "public"."shift_templates" ("tenant_id", "id", "branch_id"),
	CONSTRAINT "staff_weekly_schedules_weekday" CHECK ("weekday" BETWEEN 1 AND 7),
	CONSTRAINT "staff_weekly_schedules_version_positive" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE INDEX "staff_weekly_schedules_user_idx" ON "staff_weekly_schedules" USING btree ("tenant_id", "user_id");
--> statement-breakpoint
CREATE INDEX "staff_weekly_schedules_template_idx" ON "staff_weekly_schedules" USING btree ("tenant_id", "template_id", "branch_id") WHERE "template_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "staff_weekly_schedules" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "staff_weekly_schedules" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "staff_weekly_schedules" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "staff_weekly_schedules" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "staff_weekly_schedules" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("template_id", "version", "updated_at") ON TABLE "staff_weekly_schedules" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."staff_weekly_schedules" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE FUNCTION public.staff_weekly_schedule_apply(p_branch_id uuid, p_user_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	t uuid;
	tpl uuid;
	n integer;
BEGIN
	IF coalesce(current_setting('app.tenant_id', true), '') = '' THEN
		RAISE EXCEPTION 'STAFF_WEEKLY_CONTEXT_MISSING' USING ERRCODE = '42501';
	END IF;
	SELECT b.tenant_id INTO t FROM public.branches AS b WHERE b.id = p_branch_id AND b.status = 'active';
	IF t IS NULL THEN
		RAISE EXCEPTION 'STAFF_WEEKLY_BRANCH_UNKNOWN' USING ERRCODE = 'P0002';
	END IF;
	IF NOT EXISTS (SELECT 1 FROM public.user_branch_roles AS r
		WHERE r.user_id = p_user_id AND (r.branch_id IS NULL OR r.branch_id = p_branch_id)) THEN
		RAISE EXCEPTION 'STAFF_WEEKLY_ROLE_UNKNOWN' USING ERRCODE = 'P0002';
	END IF;
	SELECT st.id INTO tpl FROM public.shift_templates AS st
		WHERE st.branch_id = p_branch_id AND st.preset_key = 'full_day' AND st.status = 'active';
	IF tpl IS NULL THEN
		RETURN 0;
	END IF;
	INSERT INTO public.staff_weekly_schedules (id, tenant_id, branch_id, user_id, weekday, template_id)
		SELECT encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
			PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
			FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid, t, p_branch_id, p_user_id, d.n,
			CASE WHEN EXISTS (SELECT 1 FROM public.branch_opening_hours AS h
				WHERE h.branch_id = p_branch_id AND h.weekday = d.n) THEN tpl END
		FROM generate_series(1, 7) AS d(n)
		ON CONFLICT (tenant_id, branch_id, user_id, weekday) DO NOTHING;
	GET DIAGNOSTICS n = ROW_COUNT;
	RETURN n;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.staff_weekly_schedule_apply(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.staff_weekly_schedule_apply(uuid, uuid) TO spa_app;
--> statement-breakpoint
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
END $$;
