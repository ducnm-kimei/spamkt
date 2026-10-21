-- S0-07c owner-side suite: rolling audit partition maintenance (CLAUDE.md invariant 8), run as
-- spa_migrator by `make test` / `make test-sql` in the migrate service, in one transaction that is
-- always rolled back (ROLLBACK at the end, or psql stopping on the first failed assertion).
--   1. Rollover: audit_logs_ensure_partitions(anchor) simulates a future "now" (Nov 2099) and
--      creates exactly that month + 3, across December/January, through CREATE TABLE + ATTACH: the
--      parent is never locked ACCESS EXCLUSIVE, the advisory lock is taken, and the caller's tenant
--      context is left as it was.
--   2. Every attached partition has exactly the shape (columns, defaults, constraints, indexes,
--      foreign keys, RLS, policy, ACL, triggers) of the current month's partition, which 0003 built
--      with PARTITION OF; spa_app has no privilege on it.
--   3. Routing by UTC month at the Dec/Jan boundary under a non-UTC session; append-only and RLS
--      hold on the new partitions; past the last month a write fails (23514).
--   4. Idempotent re-run; runway (monitoring query) at several dates; malformed or unattached tables
--      under an expected name and a bad anchor fail visibly.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

-- Shape of a partition with its own name replaced by '*' (index and pkey names contain it). In public
-- (spa_migrator has no TEMP right); the final ROLLBACK removes it, and nothing else ever sees it.
CREATE FUNCTION public.audit_test_partition_shape(rel regclass) RETURNS jsonb LANGUAGE sql AS $$
SELECT jsonb_build_object(
	'kind', c.relkind, 'rls', c.relrowsecurity, 'force', c.relforcerowsecurity,
	'owner', c.relowner::regrole::text,
	'acl', (SELECT coalesce(jsonb_agg(a.grantee::regrole::text || ':' || a.privilege_type
	          ORDER BY a.grantee::regrole::text, a.privilege_type), '[]')
	          FROM aclexplode(c.relacl) a WHERE a.grantee <> c.relowner),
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

DO $suite$
DECLARE
	tenant uuid := gen_random_uuid();
	other uuid := gen_random_uuid();
	reference regclass := ('public.audit_logs_' || to_char(now() AT TIME ZONE 'UTC', '"y"YYYY"m"MM'))::regclass;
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
	INSERT INTO tenants (id, tenant_id, name) VALUES (tenant, tenant, 'Partition suite');

	-- 1. Rollover from a simulated "now" in November 2099.
	SELECT array_agg(p ORDER BY p) INTO created FROM audit_logs_ensure_partitions('2099-11-01') AS p;
	IF created IS DISTINCT FROM expected THEN
		RAISE EXCEPTION 'rollover created %, expected %', created, expected;
	END IF;
	IF current_setting('app.tenant_id') <> tenant::text THEN
		RAISE EXCEPTION 'ensure_partitions changed the caller''s tenant context to %', current_setting('app.tenant_id');
	END IF;
	IF EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation'
	             AND relation = 'public.audit_logs'::regclass AND mode = 'AccessExclusiveLock')
	   OR NOT EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation'
	             AND relation = 'public.audit_logs'::regclass AND mode = 'ShareUpdateExclusiveLock')
	   OR NOT EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted) THEN
		RAISE EXCEPTION 'expected ATTACH locking (SHARE UPDATE EXCLUSIVE, never ACCESS EXCLUSIVE) and the advisory lock';
	END IF;

	-- 2. Same shape as the PARTITION OF partition of 0003, bounds, no spa_app privilege.
	FOREACH part IN ARRAY expected LOOP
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
	FOREACH attempt IN ARRAY ARRAY[
		'SELECT audit_logs_ensure_partitions(''2098-01-01'')', -- unattached table under the name: 55000
		'SELECT audit_logs_ensure_partitions(''2098-06-01'')', -- attached, but an extra local CHECK: 55000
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

	RAISE NOTICE 'audit-partitions: rollover Nov 2099 + 3 via ATTACH matches %; Dec/Jan routing, append-only, RLS, idempotence, runway and failures ok', reference;
END
$suite$;

ROLLBACK;
