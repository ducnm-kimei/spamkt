-- S0-07a owner-side suite (CLAUDE.md invariant 8), run as spa_migrator, the owner of audit_logs:
--   1. audit_logs_ensure_partitions() run now covers the current UTC month and the next three with
--      exact UTC bounds. Expected partitions are derived from the database's now(), never from the
--      migrate date, so a database migrated in an earlier month, or a run crossing midnight UTC on
--      the 1st, cannot fail spuriously (review of #89).
--   2. The append-only triggers stop the owner too, through the parent and through a partition, with
--      tenant context and visible rows (so a zero-row statement cannot pass for a blocked one).
--   3. Routing is by UTC month at the exact boundary whatever the session time zone, and a row
--      outside the created months is rejected (23514). Only the owner can set created_at: spa_app's
--      INSERT grant leaves it out (proven in audit-storage.test.ts).
--   4. audit_logs_actor_kind (0004, NOT VALID then VALIDATE) is validated on the parent and on every
--      partition, a later one included, and allows 'anonymous' there (S0-07b).
-- Run by `make test` (and make test-sql) with psql in the Compose migrate service, the only container
-- holding the migrator credential. Everything happens in one transaction that is always rolled back:
-- on success by the final ROLLBACK, on the first failed assertion by psql stopping (ON_ERROR_STOP)
-- and closing the connection. Nothing is committed, including partitions created by step 1.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	tenant uuid := gen_random_uuid();
	event uuid := gen_random_uuid();
	this_month timestamptz := date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
	part text := 'audit_logs_' || to_char(now() AT TIME ZONE 'UTC', '"y"YYYY"m"MM');
	month_start timestamptz;
	next_month timestamptz;
	n int;
	attempt text;
	state text;
	message text;
	zone text;
	at timestamptz;
	got text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'audit-owner suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Coverage of now() + 3 months (the function validates any partition that already exists).
	PERFORM audit_logs_ensure_partitions();
	-- UTC for the bound deparse and for month arithmetic (timestamptz + interval follows TimeZone).
	PERFORM set_config('TimeZone', 'UTC', true);
	PERFORM set_config('DateStyle', 'ISO, YMD', true);
	next_month := this_month + interval '1 month';
	FOR i IN 0..3 LOOP
		month_start := this_month + make_interval(months => i);
		SELECT pg_get_expr(c.relpartbound, c.oid) INTO got
		  FROM pg_inherits h JOIN pg_class c ON c.oid = h.inhrelid
		 WHERE h.inhparent = 'public.audit_logs'::regclass
		   AND c.relname = 'audit_logs_' || to_char(month_start, '"y"YYYY"m"MM');
		IF got IS DISTINCT FROM format('FOR VALUES FROM (%L) TO (%L)', month_start,
				month_start + interval '1 month') THEN
			RAISE EXCEPTION 'partition of % missing or misbounded: %', month_start, got;
		END IF;
	END LOOP;

	-- 2. Append-only for the owner.
	PERFORM set_config('app.tenant_id', tenant::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (tenant, tenant, 'Owner suite', 's-' || replace(tenant::text, '-', ''));
	INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
		VALUES (event, tenant, 'role.updated', 1, '{}');
	INSERT INTO audit_logs (id, tenant_id, outbox_event_id, actor_kind, action, object_type)
		VALUES (event, tenant, event, 'system', 'role.updated', 'role');
	EXECUTE format('SELECT count(*) FROM public.%I', part) INTO n;
	IF n <> 1 OR (SELECT count(*) FROM audit_logs) <> 1 THEN
		RAISE EXCEPTION 'fixture row not visible through % and the parent', part;
	END IF;

	FOREACH attempt IN ARRAY ARRAY[
		'UPDATE public.audit_logs SET action = ''role.deleted''',
		'UPDATE public.audit_logs SET action = action', -- no-op update
		'DELETE FROM public.audit_logs',
		format('UPDATE public.%I SET action = ''role.deleted''', part),
		format('UPDATE public.%I SET action = action', part),
		format('DELETE FROM public.%I', part),
		'TRUNCATE public.audit_logs',
		format('TRUNCATE public.%I', part)
	] LOOP
		state := NULL;
		BEGIN
			EXECUTE attempt;
		EXCEPTION WHEN OTHERS THEN
			GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, message = MESSAGE_TEXT;
		END;
		IF state IS DISTINCT FROM '42501' OR message IS DISTINCT FROM 'audit_logs is append-only' THEN
			RAISE EXCEPTION 'owner statement "%" was not blocked by the append-only trigger (%: %)',
				attempt, coalesce(state, 'succeeded'), message;
		END IF;
	END LOOP;

	-- An outbox event cannot be deleted while its audit row references it (NO ACTION).
	state := NULL;
	BEGIN
		DELETE FROM outbox_events WHERE id = event;
	EXCEPTION WHEN OTHERS THEN
		GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23503' THEN
		RAISE EXCEPTION 'deleting a referenced outbox event: expected 23503, got %', coalesce(state, 'success');
	END IF;

	IF (SELECT count(*) FROM audit_logs WHERE action = 'role.updated') <> 1 THEN
		RAISE EXCEPTION 'the audit row changed';
	END IF;

	-- 3. Routing at the UTC month boundary (last microsecond of this month, first of the next) under
	-- three session time zones, then rejection outside the created months.
	FOREACH zone IN ARRAY ARRAY['UTC', 'Asia/Ho_Chi_Minh', 'America/Los_Angeles'] LOOP
		PERFORM set_config('TimeZone', zone, true);
		FOREACH at IN ARRAY ARRAY[next_month - interval '1 microsecond', next_month] LOOP
			event := gen_random_uuid();
			INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
				VALUES (event, tenant, 'role.updated', 1, '{}');
			INSERT INTO audit_logs (id, tenant_id, created_at, outbox_event_id, actor_kind, action, object_type)
				VALUES (event, tenant, at, event, 'system', 'role.updated', 'role');
			SELECT tableoid::regclass::text INTO got FROM audit_logs WHERE id = event;
			IF got IS DISTINCT FROM 'audit_logs_' || to_char(at AT TIME ZONE 'UTC', '"y"YYYY"m"MM') THEN
				RAISE EXCEPTION 'row at % (session %) routed to %', at, zone, got;
			END IF;
		END LOOP;
	END LOOP;

	FOREACH at IN ARRAY ARRAY[next_month + interval '10 years', '2000-01-01 00:00:00+00'::timestamptz] LOOP
		state := NULL;
		BEGIN
			event := gen_random_uuid();
			INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
				VALUES (event, tenant, 'role.updated', 1, '{}');
			INSERT INTO audit_logs (id, tenant_id, created_at, outbox_event_id, actor_kind, action, object_type)
				VALUES (event, tenant, at, event, 'system', 'role.updated', 'role');
		EXCEPTION WHEN OTHERS THEN
			GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM '23514' OR EXISTS (SELECT 1 FROM outbox_events WHERE id = event) THEN
			RAISE EXCEPTION 'row at %: expected 23514 and the outbox event rolled back, got %', at,
				coalesce(state, 'success');
		END IF;
	END LOOP;

	-- 4. Migration 0004 added audit_logs_actor_kind NOT VALID then validated it: validated on the
	-- parent and inherited, validated, by every partition, including one created later (PARTITION OF).
	EXECUTE format('CREATE TABLE public.audit_logs_suite_later PARTITION OF public.audit_logs FOR VALUES FROM (%L) TO (%L)',
		next_month + interval '20 years', next_month + interval '20 years 1 month');
	SELECT count(*) INTO n FROM pg_inherits h WHERE h.inhparent = 'public.audit_logs'::regclass
	   AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = h.inhrelid
	                    AND c.conname = 'audit_logs_actor_kind' AND c.convalidated AND c.coninhcount = 1);
	IF n <> 0 OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.audit_logs'::regclass
			AND conname = 'audit_logs_actor_kind' AND convalidated
			AND pg_get_constraintdef(oid) LIKE '%anonymous%') THEN
		RAISE EXCEPTION 'audit_logs_actor_kind not validated on the parent and all % partitions', n;
	END IF;
	FOREACH got IN ARRAY ARRAY['anonymous', 'robot'] LOOP
		state := NULL;
		BEGIN
			event := gen_random_uuid();
			INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
				VALUES (event, tenant, 'auth.login_failed', 1, '{}');
			INSERT INTO audit_logs (id, tenant_id, created_at, outbox_event_id, actor_kind, action, object_type)
				VALUES (event, tenant, next_month + interval '20 years', event, got, 'auth.login_failed', 'user');
		EXCEPTION WHEN OTHERS THEN
			GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM (CASE got WHEN 'robot' THEN '23514' END) THEN
			RAISE EXCEPTION 'actor_kind % in the later partition: got %', got, coalesce(state, 'success');
		END IF;
	END LOOP;

	RAISE NOTICE 'audit-owner: partitions cover % + 3 months; append-only holds for spa_migrator on audit_logs and %; UTC routing ok; actor_kind CHECK validated everywhere',
		to_char(this_month AT TIME ZONE 'UTC', 'YYYY-MM'), part;
END
$suite$;

ROLLBACK;
