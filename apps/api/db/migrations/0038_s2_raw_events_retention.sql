-- S2-10; Q-23 (a); erd.md decision 16, §10; CLAUDE.md invariants 1, 4, 7, 8.
-- Hand-written migration; no drizzle snapshot. Only the parent owner may drop expired raw months.
-- Drop only when upper bound <= at - retention_days AND <= first day of the previous UTC month.
-- At the default 30 days, effective lifetime is 30 to ~62 days, plus one timer period.
-- Never drop the previous month: ensure in 0035 recreates anchor - 1 for backlog writes.
-- Take ensure's advisory key first (5min wait), then lock_timeout 3s for DDL.
-- DROP TABLE on a partition takes ACCESS EXCLUSIVE on the parent; ingest may wait <= 3s.
-- at exists for tests; maintenance always uses now(). Dropped data cannot be restored.
-- Both maintenance modes alarm on partitions eligible at now() - 1 UTC calendar month:
-- a newly skipped drop stays a warning, but stale expired data fails the unit/check.
-- Rollback (one transaction, as spa_migrator):
-- DROP FUNCTION tenant_partitions_maintenance(integer, boolean, integer);
-- DROP FUNCTION tenant_partitions_drop_expired(regclass, integer, timestamptz);
-- Then re-create tenant_partitions_maintenance(integer, boolean) verbatim from 0034,
-- including REVOKE ALL ... FROM PUBLIC, before committing. Dropped data stays lost.
CREATE FUNCTION "tenant_partitions_drop_expired"("parent" regclass, "retention_days" integer, "at" timestamptz DEFAULT now())
 RETURNS SETOF text LANGUAGE plpgsql
 SET search_path TO pg_catalog, pg_temp SET "TimeZone" TO 'UTC' SET "DateStyle" TO 'ISO, YMD'
 SET lock_timeout TO '5min' AS $$
DECLARE
 child record;
 m date;
 limit_at timestamptz;
 names text[] := ARRAY[]::text[];
 name text;
BEGIN
 IF retention_days IS NULL OR retention_days NOT BETWEEN 30 AND 90 OR at IS NULL THEN
  RAISE EXCEPTION 'tenant_partitions_drop_expired: retention_days must be 30..90 and at non-null' USING ERRCODE = '22023';
 END IF;
 IF parent IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM pg_class WHERE oid = parent AND relowner = current_user::regrole
 ) THEN
  RAISE EXCEPTION 'tenant_partitions_drop_expired: caller must own parent %', parent USING ERRCODE = '55000';
 END IF;
 IF parent IS NULL OR parent <> 'public.channel_events_raw'::regclass THEN
  RAISE EXCEPTION 'tenant_partitions_drop_expired: only channel_events_raw has a retention' USING ERRCODE = '22023';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = parent AND relkind = 'p') THEN
  RAISE EXCEPTION 'tenant_partitions_drop_expired: parent is not partitioned' USING ERRCODE = '55000';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtext('public.tenant_partitions_ensure:' || parent::text));
 PERFORM set_config('lock_timeout', '3s', true);
 limit_at := least(at - make_interval(days => retention_days), date_trunc('month', at) - interval '1 month');
 FOR child IN SELECT c.relname, c.oid, c.relpartbound
  FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
  WHERE i.inhparent = parent ORDER BY c.relname LOOP
  IF child.relname !~ '^channel_events_raw_y[0-9]{4}m(0[1-9]|1[0-2])$' THEN
   RAISE EXCEPTION 'partition % of % is not a canonical month partition', child.relname, parent USING ERRCODE = '55000';
  END IF;
  m := to_date(substr(child.relname, 21, 4) || substr(child.relname, 26, 2), 'YYYYMM');
  IF pg_get_expr(child.relpartbound, child.oid) IS DISTINCT FROM public.audit_logs_month_bound(m) THEN
   RAISE EXCEPTION 'partition % of % is not a canonical month partition', child.relname, parent USING ERRCODE = '55000';
  END IF;
  IF (m + interval '1 month')::timestamp AT TIME ZONE 'UTC' <= limit_at THEN
   names := array_append(names, child.relname::text);
  END IF;
 END LOOP;
 -- Validate every child before any drop; canonical names sort chronologically.
 FOREACH name IN ARRAY names LOOP
  EXECUTE format('DROP TABLE public.%I', name);
  RETURN NEXT name;
 END LOOP;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "tenant_partitions_drop_expired"(regclass, integer, timestamptz) FROM PUBLIC;
--> statement-breakpoint
DROP FUNCTION "tenant_partitions_maintenance"(integer, boolean);
--> statement-breakpoint
CREATE FUNCTION tenant_partitions_maintenance("min_months" integer DEFAULT 2, "check_only" boolean DEFAULT false, "raw_retention_days" integer DEFAULT 30)
 RETURNS text LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
 SET "TimeZone" TO 'UTC' SET "DateStyle" TO 'ISO, YMD' AS $$
DECLARE
 tbl regclass;
 created text;
 dropped text;
 names text;
 skipped text := '';
 runways text := '';
 runway integer;
 child record;
 m date;
 effective_retention integer;
 alarm_at timestamptz;
 alarm_limit timestamptz;
BEGIN
 IF min_months IS NULL OR min_months NOT BETWEEN 0 AND 3 OR check_only IS NULL
    OR (NOT check_only AND (raw_retention_days IS NULL OR raw_retention_days NOT BETWEEN 30 AND 90)) THEN
  RAISE EXCEPTION 'tenant_partitions_maintenance: min_months must be 0..3 and check_only non-null, raw_retention_days must be 30..90' USING ERRCODE = '22023';
 END IF;
 -- Check-only is diagnostic: a bad retention setting must not hide a runway failure.
 effective_retention := CASE WHEN raw_retention_days BETWEEN 30 AND 90 THEN raw_retention_days ELSE 30 END;
 FOREACH tbl IN ARRAY public.tenant_partitioned_tables() LOOP
  IF NOT check_only THEN
   BEGIN
    SELECT string_agg(p, ', ') INTO names FROM public.tenant_partitions_ensure(tbl) AS p;
    IF names IS NOT NULL THEN
     created := concat_ws(', ', created, names);
    END IF;
   EXCEPTION WHEN lock_not_available THEN
    skipped := skipped || format('; ensure of %s skipped (lock timeout)', tbl);
    RAISE WARNING 'partitions: ensure of % skipped, lock timeout (55P03); nothing changed, the next run retries', tbl;
   END;
  END IF;
 END LOOP;
 IF NOT check_only THEN
  BEGIN
   SELECT string_agg(p, ', ') INTO dropped FROM public.tenant_partitions_drop_expired('public.channel_events_raw', raw_retention_days) AS p;
  EXCEPTION WHEN lock_not_available THEN
   skipped := skipped || '; raw retention skipped (lock timeout)';
   RAISE WARNING 'partitions: raw retention skipped, lock timeout (55P03); nothing dropped, the next run retries';
  END;
 END IF;
 FOREACH tbl IN ARRAY public.tenant_partitioned_tables() LOOP
  runway := public.tenant_partitions_runway(tbl);
  IF runway < min_months THEN
   RAISE EXCEPTION 'partitions: ALERT: % runway % month(s), below %; writes to it fail once it is exhausted', tbl, runway, min_months USING ERRCODE = '55000';
  END IF;
  runways := runways || CASE WHEN runways = '' THEN '' ELSE ', ' END || format('%s runway %s', tbl, runway);
 END LOOP;
 -- Check after runway, without taking the DDL/advisory lock: diagnostics must work while drops block.
 alarm_at := now() - interval '1 month';
 alarm_limit := least(alarm_at - make_interval(days => effective_retention), date_trunc('month', alarm_at) - interval '1 month');
 FOR child IN SELECT c.relname, c.oid, c.relpartbound
  FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
  WHERE i.inhparent = 'public.channel_events_raw'::regclass ORDER BY c.relname LOOP
  IF child.relname !~ '^channel_events_raw_y[0-9]{4}m(0[1-9]|1[0-2])$' THEN
   RAISE EXCEPTION 'partition % of channel_events_raw is not a canonical month partition', child.relname USING ERRCODE = '55000';
  END IF;
  m := to_date(substr(child.relname, 21, 4) || substr(child.relname, 26, 2), 'YYYYMM');
  IF pg_get_expr(child.relpartbound, child.oid) IS DISTINCT FROM public.audit_logs_month_bound(m) THEN
   RAISE EXCEPTION 'partition % of channel_events_raw is not a canonical month partition', child.relname USING ERRCODE = '55000';
  END IF;
  IF (m + interval '1 month')::timestamp AT TIME ZONE 'UTC' <= alarm_limit THEN
   RAISE EXCEPTION 'partitions: ALERT: raw retention overdue: % remained past the previous-month expiry cutoff %', child.relname, alarm_limit USING ERRCODE = '55000';
  END IF;
 END LOOP;
 RETURN format('partitions: ok, %s month(s) after the current UTC month (minimum %s), raw retention %s day(s)', runways, min_months, effective_retention)
   || CASE WHEN coalesce(created, '') <> '' THEN '; created ' || created ELSE '' END
   || CASE WHEN coalesce(dropped, '') <> '' THEN '; dropped ' || dropped ELSE '' END || skipped;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "tenant_partitions_maintenance"(integer, boolean, integer) FROM PUBLIC;
