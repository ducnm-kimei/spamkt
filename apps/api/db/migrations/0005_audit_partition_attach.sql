-- Hand-written (S0-07c, CLAUDE.md invariants 1 and 8, review of #89 / follow-up #90). No table changes,
-- so there is no drizzle snapshot for this migration: drizzle-kit keeps diffing from the latest one.
--
-- 1. audit_logs_ensure_partitions(): same signature, contract and checks as in 0003, but a new month
--    is built as a standalone table and then attached, instead of CREATE TABLE ... PARTITION OF,
--    which holds ACCESS EXCLUSIVE on audit_logs (every audit read and write blocked) until commit.
--    ATTACH PARTITION takes SHARE UPDATE EXCLUSIVE on audit_logs, so audit inserts and reads go on.
--    The cloned foreign keys still take SHARE ROW EXCLUSIVE on outbox_events and tenants (as with
--    PARTITION OF): their writes wait for the few milliseconds the run holds it.
--    Lock waits: the advisory lock that serialises runs is taken first, under the function's own
--    lock_timeout (5min, a SET clause: a concurrent run holds it for seconds; the bound only stops a
--    forgotten open transaction from hanging the job). Only then is lock_timeout lowered to 3s (SET
--    LOCAL inside the function, so the SET clause restores the caller's value on exit) for the DDL and
--    ATTACH, bounding how long a waiting run can queue writes behind it; a timed-out run changes
--    nothing and the next daily run retries (three months of slack).
--    Order inside the caller's transaction: LIKE copies the parent's columns, defaults, NOT NULL
--    and CHECK constraints as they are now (so a later CHECK change such as 0004's is followed);
--    ENABLE + FORCE RLS, the tenant policy, REVOKE and the TRUNCATE guard are set on the empty
--    table; ATTACH then adds the indexes, the foreign keys and the cloned UPDATE/DELETE trigger, and
--    marks columns and constraints inherited (conislocal false, as PARTITION OF would). Nothing is
--    visible to another session before commit, so no partition is ever reachable unprotected.
--    Foreign key validation without tenant context: ATTACH validates each cloned foreign key, by
--    default with one join query on the new table and outbox_events / tenants, which are FORCE RLS;
--    planning that query evaluates the policies' current_setting('app.tenant_id') and fails (42704)
--    when no tenant is set. Postgres skips that query when the current user lacks SELECT on the
--    referencing table and checks the existing rows one by one instead: none, the table was created
--    empty in this transaction. So the owner's SELECT on the new table is revoked for the ATTACH and
--    granted back right after (the ACL ends identical; an error aborts the whole transaction).
--    app.tenant_id is never touched: setting it, even transaction-locally, would leave '' instead
--    of unset in the caller's session (a placeholder GUC cannot be unset again, and a function SET
--    clause on it needs a superuser).
-- 2. Existing partitions are verified as in 0003, plus: no table- or column-level grant to anyone
--    but the owner, and exactly the parent's constraints, all inherited.
-- 3. audit_logs_partition_runway(at): how many UTC months after the month of `at` are covered
--    without a gap (-1 when the month of `at` itself has no partition); the monitoring query.
--    It and the ensure step build bound text with one helper, audit_logs_month_bound(month).
-- 4. audit_logs_maintenance(min_months, check_only): the daily job, one psql -c call (systemd units
--    in deploy/server/systemd/). Ensure (unless check_only), then the runway check. A lock timeout
--    (55P03) in the ensure step is a WARNING, not a failure: nothing was created, the next run
--    retries. It raises (alert) only when the runway is below min_months (0..3: ensure guarantees 3).
-- All are migrator only: invoker rights, no EXECUTE for PUBLIC or spa_app.
-- Postgres upgrade checklist: the ATTACH path relies on RI_Initial_Check skipping its join query
-- when the user lacks SELECT on the referencing table (undocumented). If a release changes that,
-- ATTACH fails with 42704 without tenant context; audit-partitions.test.sql step 0 (ensure from a
-- session that never set app.tenant_id) catches it. Run make test-sql on every major upgrade.
CREATE FUNCTION "audit_logs_month_bound"("month_start" date) RETURNS text LANGUAGE plpgsql STABLE
	SET search_path TO pg_catalog, pg_temp SET "TimeZone" TO 'UTC' SET "DateStyle" TO 'ISO, YMD' AS $$
BEGIN
	IF month_start IS NULL OR month_start <> date_trunc('month', month_start)::date THEN
		RAISE EXCEPTION 'audit_logs_month_bound: % is not the first day of a month', month_start USING ERRCODE = '22023';
	END IF;
	-- The exact text pg_get_expr(relpartbound) returns for the partition of this UTC month.
	RETURN format('FOR VALUES FROM (%L) TO (%L)', to_char(month_start, 'YYYY-MM-DD') || ' 00:00:00+00',
		to_char(month_start + interval '1 month', 'YYYY-MM-DD') || ' 00:00:00+00');
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "audit_logs_month_bound"(date) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "audit_logs_ensure_partitions"(
	"anchor" date DEFAULT date_trunc('month', now() AT TIME ZONE 'UTC')::date
) RETURNS SETOF text LANGUAGE plpgsql
	SET search_path TO pg_catalog, pg_temp SET "TimeZone" TO 'UTC' SET "DateStyle" TO 'ISO, YMD'
	SET lock_timeout TO '5min' AS $$
DECLARE
	parent regclass := 'public.audit_logs'::regclass;
	tenant_expr text := '(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
	month_start date;
	part text;
	bound text;
	rel regclass;
BEGIN
	IF anchor IS NULL OR anchor <> date_trunc('month', anchor)::date THEN
		RAISE EXCEPTION 'audit_logs_ensure_partitions: anchor must be the first day of a month' USING ERRCODE = '22023';
	END IF;
	-- Advisory wait under the SET clause's 5min, then 3s for every lock the DDL below needs.
	PERFORM pg_advisory_xact_lock(hashtext('public.audit_logs_ensure_partitions'));
	PERFORM set_config('lock_timeout', '3s', true);
	IF EXISTS (SELECT 1 FROM pg_partitioned_table WHERE partrelid = parent AND partdefid <> 0) THEN
		RAISE EXCEPTION 'audit_logs must not have a DEFAULT partition' USING ERRCODE = '55000';
	END IF;
	FOR i IN 0..3 LOOP
		month_start := (anchor + make_interval(months => i))::date;
		part := 'audit_logs_' || to_char(month_start, '"y"YYYY"m"MM');
		bound := public.audit_logs_month_bound(month_start);
		rel := to_regclass(format('public.%I', part));
		IF rel IS NULL THEN
			EXECUTE format('CREATE TABLE public.%I (LIKE public.audit_logs INCLUDING ALL EXCLUDING INDEXES)', part);
			EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', part);
			EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', part);
			EXECUTE format('CREATE POLICY tenant_isolation ON public.%I AS PERMISSIVE FOR ALL TO public '
				'USING (tenant_id = current_setting(''app.tenant_id'')::uuid) '
				'WITH CHECK (tenant_id = current_setting(''app.tenant_id'')::uuid)', part);
			EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, spa_app', part);
			EXECUTE format('CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON public.%I '
				'FOR EACH STATEMENT EXECUTE FUNCTION public.audit_logs_append_only()', part);
			-- Without SELECT, foreign key validation checks the (zero) rows one by one: see header.
			EXECUTE format('REVOKE SELECT ON TABLE public.%I FROM %I', part, current_user);
			EXECUTE format('ALTER TABLE public.audit_logs ATTACH PARTITION public.%I %s', part, bound);
			EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', part, current_user);
			RETURN NEXT part;
		ELSIF NOT EXISTS (
			SELECT 1 FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid AND i.inhparent = parent
			 WHERE c.oid = rel AND c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity
			   AND c.relowner = (SELECT relowner FROM pg_class WHERE oid = parent)
			   AND pg_get_expr(c.relpartbound, c.oid) = bound
			   AND NOT EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee <> c.relowner)
			   AND NOT EXISTS (SELECT 1 FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) a
			         WHERE att.attrelid = c.oid AND a.grantee <> c.relowner)
			   AND (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) = 1
			   AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation'
			         AND p.polpermissive AND p.polcmd = '*' AND p.polroles = '{0}'
			         AND pg_get_expr(p.polqual, p.polrelid) = tenant_expr
			         AND pg_get_expr(p.polwithcheck, p.polrelid) = tenant_expr)
			   -- tgtype 27: BEFORE ROW UPDATE OR DELETE (cloned); 34: BEFORE STATEMENT TRUNCATE.
			   AND (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgenabled = 'O'
			         AND t.tgfoid = 'public.audit_logs_append_only()'::regprocedure
			         AND (t.tgname, t.tgtype) IN (('audit_logs_append_only', 27), ('audit_logs_no_truncate', 34))) = 2
			   -- Exactly the parent's constraints, all inherited: no local extra, none missing.
			   AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.conislocal)
			   AND (SELECT count(*) FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('c', 'f', 'p'))
			     = (SELECT count(*) FROM pg_constraint k WHERE k.conrelid = parent AND k.contype IN ('c', 'f', 'p'))
		) THEN
			RAISE EXCEPTION 'audit partition % is not the protected partition %', part, bound USING ERRCODE = '55000';
		END IF;
	END LOOP;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "audit_logs_ensure_partitions"(date) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "audit_logs_partition_runway"("at" timestamptz DEFAULT now()) RETURNS integer
	LANGUAGE sql STABLE
	SET search_path TO pg_catalog, pg_temp SET "TimeZone" TO 'UTC' SET "DateStyle" TO 'ISO, YMD' AS $$
	SELECT coalesce(min(m), 25) - 1 FROM generate_series(0, 24) AS m
	 WHERE NOT EXISTS (
		SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
		 WHERE i.inhparent = 'public.audit_logs'::regclass
		   AND pg_get_expr(c.relpartbound, c.oid)
		     = public.audit_logs_month_bound((date_trunc('month', at) + make_interval(months => m))::date))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "audit_logs_partition_runway"(timestamptz) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "audit_logs_maintenance"("min_months" integer DEFAULT 2, "check_only" boolean DEFAULT false)
	RETURNS text LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
	created text;
	skipped boolean := false;
	runway integer;
BEGIN
	IF min_months IS NULL OR min_months NOT BETWEEN 0 AND 3 OR check_only IS NULL THEN
		RAISE EXCEPTION 'audit_logs_maintenance: min_months must be 0..3 (ensure covers 3 months)' USING ERRCODE = '22023';
	END IF;
	IF NOT check_only THEN
		BEGIN
			SELECT string_agg(p, ', ') INTO created FROM public.audit_logs_ensure_partitions() AS p;
		EXCEPTION WHEN lock_not_available THEN
			skipped := true;
			RAISE WARNING 'audit-partitions: ensure skipped, lock timeout (55P03); nothing changed, the next run retries';
		END;
	END IF;
	runway := public.audit_logs_partition_runway();
	IF runway < min_months THEN
		RAISE EXCEPTION 'audit-partitions: ALERT: audit_logs runway % month(s), below %; audit writes fail once it is exhausted',
			runway, min_months USING ERRCODE = '55000';
	END IF;
	RETURN format('audit-partitions: ok, runway %s month(s) after the current UTC month (minimum %s)%s', runway, min_months,
		CASE WHEN skipped THEN '; ensure skipped (lock timeout)' WHEN created IS NOT NULL THEN '; created ' || created ELSE '' END);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "audit_logs_maintenance"(integer, boolean) FROM PUBLIC;
--> statement-breakpoint
SELECT "audit_logs_ensure_partitions"();
