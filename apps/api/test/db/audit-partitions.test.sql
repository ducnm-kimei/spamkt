-- S0-07c owner-side suite: rolling audit partition maintenance (CLAUDE.md invariant 8), run as
-- spa_migrator by `make test` / `make test-sql` in the migrate service, in one transaction that is
-- always rolled back (ROLLBACK at the end, or psql stopping on the first failed assertion).
--   0. A caller without tenant context (app.tenant_id never set in this session) stays without it.
--   1. Rollover: audit_logs_ensure_partitions(anchor) simulates a future "now" (Nov 2099) and
--      creates exactly that month + 3, across December/January, through CREATE TABLE + ATTACH: the
--      parent is never locked ACCESS EXCLUSIVE, the advisory lock is taken, and the caller's tenant
--      context and lock_timeout are left as they were. The advisory lock is taken under the
--      function's own lock_timeout, before the 3s one for the DDL (checked on the function source:
--      two overlapping runs need two sessions, which this single-session suite cannot open).
--   2. Every attached partition has exactly the shape (columns, defaults, constraints, indexes,
--      foreign keys, RLS, policy, table and column ACLs, triggers) of a reference partition built
--      here with CREATE TABLE ... PARTITION OF as 0003 did; spa_app has no privilege on it.
--   3. Routing by UTC month at the Dec/Jan boundary under a non-UTC session; append-only and RLS
--      hold on the new partitions; past the last month a write fails (23514).
--   4. Idempotent re-run; runway (monitoring query) at several dates; malformed or unattached tables
--      under an expected name (extra local CHECK, a column grant to spa_app or PUBLIC) and a bad
--      anchor fail visibly.
--   5. audit_logs_month_bound() is the single source of bound text: it equals the stored bound of
--      real partitions (Nov 2099 to Feb 2100, the current month) under a session TimeZone and
--      DateStyle that would change unpinned output. audit_logs_maintenance(), the daily job: ok with
--      a full runway; the runway alert (55000) when months are missing, in check-only mode; a run
--      that recreates them; a lock timeout (55P03) in the ensure step, stubbed (two sessions are
--      needed for a real one), is only a warning and the runway is still checked; bad min_months.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

-- Shape of a partition with its own name replaced by '*' (index and pkey names contain it). In public
-- (spa_migrator has no TEMP right); the final ROLLBACK removes it, and nothing else ever sees it.
CREATE FUNCTION public.audit_test_partition_shape(rel regclass) RETURNS jsonb LANGUAGE sql AS $$
SELECT jsonb_build_object(
	'kind', c.relkind, 'rls', c.relrowsecurity, 'force', c.relforcerowsecurity,
	'owner', c.relowner::regrole::text,
	-- Every entry, the owner's included: the ATTACH path revokes and re-grants the owner's SELECT.
	'acl', (SELECT coalesce(jsonb_agg(a.grantee::regrole::text || ':' || a.privilege_type
	          ORDER BY a.grantee::regrole::text, a.privilege_type), '[]')
	          FROM aclexplode(c.relacl) a),
	'column_acl', (SELECT coalesce(jsonb_agg(att.attname || ':' || a.grantee::regrole::text || ':' || a.privilege_type
	          ORDER BY att.attname, a.grantee::regrole::text, a.privilege_type), '[]')
	          FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) a WHERE att.attrelid = c.oid),
	'columns', (SELECT jsonb_agg(jsonb_build_array(a.attname, format_type(a.atttypid, a.atttypmod),
	              a.attnotnull, a.attislocal, a.attinhcount, pg_get_expr(d.adbin, d.adrelid)) ORDER BY a.attnum)
	              FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
	             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
	'constraints', (SELECT jsonb_agg(jsonb_build_array(replace(k.conname, c.relname, '*'), k.contype,
	              pg_get_constraintdef(k.oid), k.conislocal, k.coninhcount, k.convalidated) ORDER BY k.conname)
	              FROM pg_constraint k WHERE k.conrelid = c.oid),
	'indexes', (SELECT jsonb_agg(replace(pg_get_indexdef(i.indexrelid), c.relname, '*')
	              ORDER BY replace(pg_get_indexdef(i.indexrelid), c.relname, '*'))
	              FROM pg_index i WHERE i.indrelid = c.oid),
	'policies', (SELECT jsonb_agg(jsonb_build_array(p.polname, p.polcmd, p.polpermissive,
	              p.polroles::regrole[]::text[], pg_get_expr(p.polqual, p.polrelid),
	              pg_get_expr(p.polwithcheck, p.polrelid)) ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid = c.oid),
	-- Internal (foreign key) triggers are named after OIDs: compared by function, type and constraint.
	'triggers', (SELECT jsonb_agg(x ORDER BY x::text) FROM (SELECT jsonb_build_array(
	              CASE WHEN t.tgisinternal THEN 'internal' ELSE replace(pg_get_triggerdef(t.oid), c.relname, '*') END,
	              t.tgenabled, t.tgfoid::regproc::text, t.tgtype,
	              (SELECT k.conname FROM pg_constraint k WHERE k.oid = t.tgconstraint)) AS x
	              FROM pg_trigger t WHERE t.tgrelid = c.oid) AS triggers))
  FROM pg_class c WHERE c.oid = rel
$$;

-- 0. Caller without tenant context: first statement of this session to touch app.tenant_id.
DO $no_tenant$
DECLARE
	created int;
BEGIN
	IF current_setting('app.tenant_id', true) IS NOT NULL THEN
		RAISE EXCEPTION 'precondition: app.tenant_id must be unset in this session, is %', current_setting('app.tenant_id', true);
	END IF;
	SELECT count(*) INTO created FROM audit_logs_ensure_partitions('2097-01-01');
	IF created <> 4 THEN
		RAISE EXCEPTION 'without tenant context: created % partitions, expected 4', created;
	END IF;
	IF current_setting('app.tenant_id', true) IS NOT NULL THEN
		RAISE EXCEPTION 'ensure_partitions left app.tenant_id = % for a caller that had none', quote_literal(current_setting('app.tenant_id', true));
	END IF;
END
$no_tenant$;

DO $suite$
DECLARE
	tenant uuid := gen_random_uuid();
	other uuid := gen_random_uuid();
	reference regclass;
	expected text[] := ARRAY['audit_logs_y2099m11', 'audit_logs_y2099m12', 'audit_logs_y2100m01', 'audit_logs_y2100m02'];
	created text[];
	part text;
	event uuid;
	at timestamptz;
	got text;
	attempt text;
	state text;
	message text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'audit-partitions suite must run as spa_migrator, not %', current_user;
	END IF;
	PERFORM set_config('app.tenant_id', tenant::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (tenant, tenant, 'Partition suite', 's-' || replace(tenant::text, '-', ''));

	-- 1. Rollover from a simulated "now" in November 2099, with a caller lock_timeout of 11s.
	PERFORM set_config('lock_timeout', '11s', true);
	SELECT array_agg(p ORDER BY p) INTO created FROM audit_logs_ensure_partitions('2099-11-01') AS p;
	IF created IS DISTINCT FROM expected THEN
		RAISE EXCEPTION 'rollover created %, expected %', created, expected;
	END IF;
	IF current_setting('app.tenant_id') <> tenant::text THEN
		RAISE EXCEPTION 'ensure_partitions changed the caller''s tenant context to %', current_setting('app.tenant_id');
	END IF;
	IF current_setting('lock_timeout') <> '11s' THEN
		RAISE EXCEPTION 'ensure_partitions changed the caller''s lock_timeout to %', current_setting('lock_timeout');
	END IF;
	PERFORM set_config('lock_timeout', '0', true);
	-- Advisory lock first, under the function's own lock_timeout (SET clause), then 3s for the DDL.
	IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.audit_logs_ensure_partitions(date)'::regprocedure
	                 AND 'lock_timeout=5min' = ANY (p.proconfig)
	                 AND strpos(p.prosrc, 'pg_advisory_xact_lock(') > 0
	                 AND strpos(p.prosrc, 'pg_advisory_xact_lock(') < strpos(p.prosrc, 'set_config(''lock_timeout'', ''3s'', true)')
	                 AND strpos(p.prosrc, 'set_config(''lock_timeout'', ''3s'', true)') < strpos(p.prosrc, 'CREATE TABLE')
	                 AND strpos(p.prosrc, 'app.tenant_id'', ') = 0) THEN
		RAISE EXCEPTION 'ensure_partitions must take the advisory lock under its own lock_timeout, then SET LOCAL 3s before any DDL, and never set app.tenant_id';
	END IF;
	IF EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation'
	             AND relation = 'public.audit_logs'::regclass AND mode = 'AccessExclusiveLock')
	   OR NOT EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation'
	             AND relation = 'public.audit_logs'::regclass AND mode = 'ShareUpdateExclusiveLock')
	   OR NOT EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted) THEN
		RAISE EXCEPTION 'expected ATTACH locking (SHARE UPDATE EXCLUSIVE, never ACCESS EXCLUSIVE) and the advisory lock';
	END IF;

	-- 2. Same shape as a reference partition built with PARTITION OF exactly as 0003's function did
	-- (after the lock check above: PARTITION OF takes ACCESS EXCLUSIVE on the parent).
	CREATE TABLE public.audit_logs_y2096m01 PARTITION OF public.audit_logs
		FOR VALUES FROM ('2096-01-01 00:00:00+00') TO ('2096-02-01 00:00:00+00');
	ALTER TABLE public.audit_logs_y2096m01 ENABLE ROW LEVEL SECURITY;
	ALTER TABLE public.audit_logs_y2096m01 FORCE ROW LEVEL SECURITY;
	CREATE POLICY tenant_isolation ON public.audit_logs_y2096m01 AS PERMISSIVE FOR ALL TO public
		USING (tenant_id = current_setting('app.tenant_id')::uuid)
		WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
	REVOKE ALL ON TABLE public.audit_logs_y2096m01 FROM PUBLIC, spa_app;
	CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON public.audit_logs_y2096m01
		FOR EACH STATEMENT EXECUTE FUNCTION public.audit_logs_append_only();
	reference := 'public.audit_logs_y2096m01'::regclass;
	FOREACH part IN ARRAY expected || ARRAY['audit_logs_y2097m01', 'audit_logs_y2097m04'] LOOP
		IF public.audit_test_partition_shape(part::regclass) IS DISTINCT FROM public.audit_test_partition_shape(reference) THEN
			RAISE EXCEPTION 'partition % differs from %: % vs %', part, reference,
				public.audit_test_partition_shape(part::regclass), public.audit_test_partition_shape(reference);
		END IF;
		IF EXISTS (SELECT 1 FROM unnest('{SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER}'::text[]) p
		            WHERE has_table_privilege('spa_app', part, p)
		               OR (p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') AND has_any_column_privilege('spa_app', part, p))) THEN
			RAISE EXCEPTION 'spa_app has a privilege on %', part;
		END IF;
	END LOOP;
	SELECT pg_get_expr(relpartbound, oid) INTO got FROM pg_class WHERE oid = 'public.audit_logs_y2099m12'::regclass;
	IF got IS DISTINCT FROM 'FOR VALUES FROM (''2099-12-01 00:00:00+00'') TO (''2100-01-01 00:00:00+00'')' THEN
		RAISE EXCEPTION 'December 2099 bound is %', got;
	END IF;

	-- 3. Routing across December/January under a non-UTC session time zone.
	PERFORM set_config('TimeZone', 'Asia/Ho_Chi_Minh', true);
	FOREACH at IN ARRAY ARRAY['2099-12-31 23:59:59.999999+00', '2100-01-01 00:00:00+00']::timestamptz[] LOOP
		event := gen_random_uuid();
		INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
			VALUES (event, tenant, 'role.updated', 1, '{}');
		INSERT INTO audit_logs (id, tenant_id, created_at, outbox_event_id, actor_kind, action, object_type)
			VALUES (event, tenant, at, event, 'system', 'role.updated', 'role');
		SELECT tableoid::regclass::text INTO got FROM audit_logs WHERE id = event;
		IF got IS DISTINCT FROM 'audit_logs_' || to_char(at AT TIME ZONE 'UTC', '"y"YYYY"m"MM') THEN
			RAISE EXCEPTION 'row at % routed to %', at, got;
		END IF;
	END LOOP;
	PERFORM set_config('TimeZone', 'UTC', true);

	FOREACH attempt IN ARRAY ARRAY['UPDATE public.audit_logs_y2100m01 SET action = action',
		'DELETE FROM public.audit_logs_y2100m01', 'TRUNCATE public.audit_logs_y2100m01'] LOOP
		state := NULL;
		BEGIN
			EXECUTE attempt;
		EXCEPTION WHEN OTHERS THEN
			GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, message = MESSAGE_TEXT;
		END;
		IF state IS DISTINCT FROM '42501' OR message IS DISTINCT FROM 'audit_logs is append-only' THEN
			RAISE EXCEPTION '"%" on an attached partition was not blocked (%: %)', attempt, coalesce(state, 'succeeded'), message;
		END IF;
	END LOOP;
	PERFORM set_config('app.tenant_id', other::text, true);
	IF (SELECT count(*) FROM public.audit_logs_y2100m01) <> 0 THEN
		RAISE EXCEPTION 'another tenant sees rows of the attached partition';
	END IF;
	PERFORM set_config('app.tenant_id', tenant::text, true);
	IF (SELECT count(*) FROM public.audit_logs_y2100m01) <> 1 THEN
		RAISE EXCEPTION 'the owning tenant does not see its row in the attached partition';
	END IF;

	state := NULL;
	BEGIN
		event := gen_random_uuid();
		INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
			VALUES (event, tenant, 'role.updated', 1, '{}');
		INSERT INTO audit_logs (id, tenant_id, created_at, outbox_event_id, actor_kind, action, object_type)
			VALUES (event, tenant, '2100-03-01 00:00:00+00', event, 'system', 'role.updated', 'role');
	EXCEPTION WHEN OTHERS THEN
		GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23514' THEN
		RAISE EXCEPTION 'write past the last partition: expected 23514, got %', coalesce(state, 'success');
	END IF;

	-- 4. Idempotence, runway, visible failures.
	IF EXISTS (SELECT 1 FROM audit_logs_ensure_partitions('2099-11-01')) THEN
		RAISE EXCEPTION 'a second run created partitions';
	END IF;
	IF audit_logs_partition_runway('2099-11-15') <> 3 OR audit_logs_partition_runway('2100-02-28 23:00+00') <> 0
	   OR audit_logs_partition_runway('2099-10-31 23:59:59+00') <> -1
	   OR audit_logs_partition_runway('2099-11-30 23:00:00-05') <> 2 -- 2099-12-01 04:00 UTC
	   OR audit_logs_partition_runway() < 3 THEN
		RAISE EXCEPTION 'unexpected runway: % % % % %', audit_logs_partition_runway('2099-11-15'),
			audit_logs_partition_runway('2100-02-28 23:00+00'), audit_logs_partition_runway('2099-10-31 23:59:59+00'),
			audit_logs_partition_runway('2099-11-30 23:00:00-05'), audit_logs_partition_runway();
	END IF;

	CREATE TABLE public.audit_logs_y2098m01 (LIKE public.audit_logs INCLUDING ALL EXCLUDING INDEXES);
	CREATE TABLE public.audit_logs_y2098m06 (LIKE public.audit_logs INCLUDING ALL EXCLUDING INDEXES);
	ALTER TABLE public.audit_logs_y2098m06 ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY,
		ADD CONSTRAINT extra CHECK (true);
	CREATE POLICY tenant_isolation ON public.audit_logs_y2098m06
		USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
	CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON public.audit_logs_y2098m06
		FOR EACH STATEMENT EXECUTE FUNCTION public.audit_logs_append_only();
	ALTER TABLE public.audit_logs ATTACH PARTITION public.audit_logs_y2098m06
		FOR VALUES FROM ('2098-06-01 00:00:00+00') TO ('2098-07-01 00:00:00+00');
	-- Well-formed partitions except for one column-level grant each (spa_app, then PUBLIC).
	PERFORM audit_logs_ensure_partitions('2098-09-01');
	GRANT SELECT (action) ON public.audit_logs_y2098m09 TO spa_app;
	GRANT SELECT (action) ON public.audit_logs_y2098m10 TO PUBLIC;
	-- S1-16c: a partition whose audit_logs_platform_actor trigger is disabled (not 'O') fails the gate.
	PERFORM audit_logs_ensure_partitions('2098-12-01');
	ALTER TABLE public.audit_logs_y2099m01 DISABLE TRIGGER audit_logs_platform_actor;
	FOREACH attempt IN ARRAY ARRAY[
		'SELECT audit_logs_ensure_partitions(''2098-12-01'')', -- platform-actor trigger disabled on 2099-01: 55000
		'SELECT audit_logs_ensure_partitions(''2098-01-01'')', -- unattached table under the name: 55000
		'SELECT audit_logs_ensure_partitions(''2098-06-01'')', -- attached, but an extra local CHECK: 55000
		'SELECT audit_logs_ensure_partitions(''2098-09-01'')', -- column grant to spa_app: 55000
		'SELECT audit_logs_ensure_partitions(''2098-10-01'')', -- column grant to PUBLIC: 55000
		'SELECT audit_logs_ensure_partitions(''2099-11-02'')'  -- not the first day of a month: 22023
	] LOOP
		state := NULL;
		BEGIN
			EXECUTE attempt;
		EXCEPTION WHEN OTHERS THEN
			GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
		END;
		IF state IS DISTINCT FROM (CASE WHEN attempt LIKE '%-02''%' THEN '22023' ELSE '55000' END) THEN
			RAISE EXCEPTION '"%": expected a visible failure, got %', attempt, coalesce(state, 'success');
		END IF;
	END LOOP;

	RAISE NOTICE 'audit-partitions: rollover Nov 2099 + 3 via ATTACH matches a PARTITION OF reference; no-tenant caller, lock order, Dec/Jan routing, append-only, RLS, idempotence, runway and failures ok';
END
$suite$;

-- 5. Bound helper and the daily job.
DO $maintenance$
DECLARE
	m date;
	current_month date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
	got text;
	status text;
	state text;
	message text;
BEGIN
	FOREACH m IN ARRAY ARRAY['2099-11-01', '2099-12-01', '2100-01-01', '2100-02-01', current_month]::date[] LOOP
		-- Stored bound deparsed as ensure and runway see it (their SET clauses pin UTC / ISO) ...
		PERFORM set_config('TimeZone', 'UTC', true);
		PERFORM set_config('DateStyle', 'ISO, YMD', true);
		SELECT pg_get_expr(c.relpartbound, c.oid) INTO got FROM pg_class c
		 WHERE c.oid = ('public.audit_logs_' || to_char(m, '"y"YYYY"m"MM'))::regclass;
		-- ... and the helper called from a session whose settings would change unpinned output.
		PERFORM set_config('TimeZone', 'Asia/Ho_Chi_Minh', true);
		PERFORM set_config('DateStyle', 'SQL, DMY', true);
		IF audit_logs_month_bound(m) IS DISTINCT FROM got THEN
			RAISE EXCEPTION 'audit_logs_month_bound(%) = %, stored bound %', m, audit_logs_month_bound(m), got;
		END IF;
	END LOOP;
	IF audit_logs_partition_runway('2099-11-15') <> 3 THEN
		RAISE EXCEPTION 'runway under Asia/Ho_Chi_Minh, SQL DMY: %', audit_logs_partition_runway('2099-11-15');
	END IF;
	IF audit_logs_month_bound('2099-12-01') <> 'FOR VALUES FROM (''2099-12-01 00:00:00+00'') TO (''2100-01-01 00:00:00+00'')' THEN
		RAISE EXCEPTION 'December bound is %', audit_logs_month_bound('2099-12-01');
	END IF;
	PERFORM set_config('TimeZone', 'UTC', true);
	PERFORM set_config('DateStyle', 'ISO, YMD', true);
	state := NULL;
	BEGIN
		PERFORM audit_logs_month_bound('2099-12-15');
	EXCEPTION WHEN OTHERS THEN
		GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '22023' THEN
		RAISE EXCEPTION 'month_bound of a mid-month date: expected 22023, got %', coalesce(state, 'success');
	END IF;

	status := audit_logs_maintenance(2, true);
	IF status NOT LIKE 'audit-partitions: ok, runway %' THEN
		RAISE EXCEPTION 'check-only on a full runway: %', status;
	END IF;
	-- Runway 1: months +2 and +3 missing (dropped, rolled back at the end).
	EXECUTE format('DROP TABLE public.%I, public.%I', 'audit_logs_' || to_char(current_month + interval '2 months', '"y"YYYY"m"MM'),
		'audit_logs_' || to_char(current_month + interval '3 months', '"y"YYYY"m"MM'));
	state := NULL;
	BEGIN
		PERFORM audit_logs_maintenance(2, true);
	EXCEPTION WHEN OTHERS THEN
		GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, message = MESSAGE_TEXT;
	END;
	IF state IS DISTINCT FROM '55000' OR message NOT LIKE 'audit-partitions: ALERT: audit_logs runway 1 month(s), below 2%' THEN
		RAISE EXCEPTION 'check-only with runway 1: expected the 55000 runway alert, got % %', coalesce(state, 'success'), message;
	END IF;
	status := audit_logs_maintenance(2);
	IF status NOT LIKE 'audit-partitions: ok, runway 3 month(s)%; created audit_logs_y%, audit_logs_y%' THEN
		RAISE EXCEPTION 'maintenance did not recreate the missing months: %', status;
	END IF;

	-- A lock timeout in the ensure step (stubbed): a warning, the runway is still checked.
	EXECUTE format('DROP TABLE public.%I, public.%I', 'audit_logs_' || to_char(current_month + interval '2 months', '"y"YYYY"m"MM'),
		'audit_logs_' || to_char(current_month + interval '3 months', '"y"YYYY"m"MM'));
	CREATE OR REPLACE FUNCTION public.audit_logs_ensure_partitions(
		anchor date DEFAULT date_trunc('month', now() AT TIME ZONE 'UTC')::date) RETURNS SETOF text LANGUAGE plpgsql AS $stub$
	BEGIN
		RAISE EXCEPTION 'canceling statement due to lock timeout' USING ERRCODE = '55P03';
	END $stub$;
	status := audit_logs_maintenance(1);
	IF status NOT LIKE 'audit-partitions: ok, runway 1 month(s)%; ensure skipped (lock timeout)' THEN
		RAISE EXCEPTION 'a lock-timed-out ensure with runway 1 >= 1 must not fail: %', status;
	END IF;
	FOREACH got IN ARRAY ARRAY['2:55000', '4:22023', '-1:22023'] LOOP
		state := NULL;
		BEGIN
			PERFORM audit_logs_maintenance(split_part(got, ':', 1)::int);
		EXCEPTION WHEN OTHERS THEN
			GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, message = MESSAGE_TEXT;
		END;
		-- min_months 2 after the skipped ensure: the runway (1) alert still fires.
		IF state IS DISTINCT FROM split_part(got, ':', 2)
		   OR (state = '55000' AND message NOT LIKE 'audit-partitions: ALERT: audit_logs runway 1 %') THEN
			RAISE EXCEPTION 'audit_logs_maintenance(%): expected %, got % %', split_part(got, ':', 1),
				split_part(got, ':', 2), coalesce(state, 'success'), message;
		END IF;
	END LOOP;
	RAISE NOTICE 'audit-partitions: month bound helper, maintenance ok/alert/recreate, stubbed lock timeout and bad min_months ok';
END
$maintenance$;

ROLLBACK;
