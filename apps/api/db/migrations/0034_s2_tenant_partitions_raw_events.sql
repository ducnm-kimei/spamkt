-- S2-05a; erd.md §2.1, §10, decision 16; Q-23 (a); CLAUDE.md invariants 1, 4, 8; tenant-data skill.
-- Generated in drizzle-kit's format, then hand-edited: constraints declared inside CREATE TABLE;
-- everything after `-- ===== Hand-written below.` is added. No snapshot, as in 0030–0033.
-- PUBLIC, spa_platform and spa_relay get nothing.
-- Generic maintenance owns a closed table list (0035 adds messages); audit_logs stays with 0005.
-- Like 0005: standalone empty table then ATTACH, advisory wait under 5min, DDL under 3s,
-- protected before attachment, no tenant GUC touched, and inherited constraints verified.
-- Unlike 0005: <table>_yYYYYmMM names and cloned row triggers verified through tgparentid.
-- Only the parent owner may ensure partitions, checked before advisory locks or DDL.
-- Raw events also cover anchor - 1 month for a Redis backlog crossing a month boundary.
-- Reuses audit_logs_month_bound for canonical UTC bounds. No retention drops until S2-10.
-- Postgres upgrade checklist: the ATTACH path relies on RI_Initial_Check skipping its join query
-- when the user lacks SELECT on the referencing table (undocumented). Owner SELECT is revoked
-- during ATTACH so cloned FKs check rows individually (zero rows), then restored. A changed
-- release could fail with 42704 without tenant context; tenant-partitions.test.sql step 0 catches
-- this. Run make test-sql on every major upgrade.
-- Rollback (one transaction, as spa_migrator):
-- DROP FUNCTION tenant_partitions_maintenance(integer, boolean);
-- DROP FUNCTION tenant_partitions_runway(regclass, timestamptz);
-- DROP FUNCTION tenant_partitions_ensure(regclass, date);
-- DROP FUNCTION tenant_partitioned_tables(); DROP TABLE channel_events_raw;
-- DROP FUNCTION channel_events_raw_append_only();
CREATE TABLE "channel_events_raw" (
 "id" uuid NOT NULL,
 "tenant_id" uuid NOT NULL,
 "channel_account_id" uuid NOT NULL,
 "stream_id" text NOT NULL,
 "stream_at" timestamp with time zone NOT NULL,
 "event_type" text NOT NULL,
 "external_event_id" text,
 "payload" jsonb NOT NULL,
 "created_at" timestamp with time zone DEFAULT now() NOT NULL,
 CONSTRAINT "channel_events_raw_pkey" PRIMARY KEY("tenant_id","id","stream_at"),
 CONSTRAINT "channel_events_raw_stream_key" UNIQUE("tenant_id","channel_account_id","stream_id","stream_at"),
 CONSTRAINT "channel_events_raw_stream_id_format" CHECK (stream_id ~ '^[0-9]{1,15}-[0-9]{1,20}$'),
 CONSTRAINT "channel_events_raw_stream_at_matches_id" CHECK (CASE WHEN stream_id ~ '^[0-9]{1,15}-[0-9]{1,20}$' THEN extract(epoch FROM stream_at) * 1000 = split_part(stream_id, '-', 1)::numeric ELSE false END),
 CONSTRAINT "channel_events_raw_event_type_format" CHECK (event_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
 CONSTRAINT "channel_events_raw_external_event_id_length" CHECK (char_length(external_event_id) BETWEEN 1 AND 128),
 CONSTRAINT "channel_events_raw_payload_object" CHECK (jsonb_typeof(payload) = 'object'),
 CONSTRAINT "channel_events_raw_channel_account_fk" FOREIGN KEY ("tenant_id","channel_account_id") REFERENCES "public"."channel_accounts"("tenant_id","id") ON DELETE no action ON UPDATE no action
) PARTITION BY RANGE ("stream_at");
--> statement-breakpoint
ALTER TABLE "channel_events_raw" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "channel_events_raw_external_event_idx" ON "channel_events_raw" USING btree ("tenant_id","channel_account_id","external_event_id");
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "channel_events_raw" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
-- ===== Hand-written below.
ALTER TABLE "channel_events_raw" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_events_raw" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "channel_events_raw" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("channel_account_id", "event_type", "external_event_id", "id", "payload", "stream_at", "stream_id", "tenant_id") ON TABLE "channel_events_raw" TO spa_app;
--> statement-breakpoint
CREATE FUNCTION public.channel_events_raw_append_only() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 RAISE EXCEPTION 'channel_events_raw is append-only; expired months are dropped by partition maintenance (S2-10)' USING ERRCODE = '42501';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.channel_events_raw_append_only() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."channel_events_raw"
 FOR EACH ROW EXECUTE FUNCTION "public"."channel_events_raw_append_only"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."channel_events_raw"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
-- Closed list of monthly tenant tables; later migrations replace it (0035: messages).
-- audit_logs is intentionally excluded: 0005 owns its maintenance.
CREATE FUNCTION tenant_partitioned_tables() RETURNS regclass[] LANGUAGE sql STABLE
 SET search_path TO pg_catalog, pg_temp AS $$
 SELECT ARRAY['public.channel_events_raw'::regclass]
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION tenant_partitioned_tables() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "tenant_partitions_ensure"(
	"parent" regclass,
	"anchor" date DEFAULT date_trunc('month', now() AT TIME ZONE 'UTC')::date
) RETURNS SETOF text LANGUAGE plpgsql
	SET search_path TO pg_catalog, pg_temp SET "TimeZone" TO 'UTC' SET "DateStyle" TO 'ISO, YMD'
	SET lock_timeout TO '5min' AS $$
DECLARE
	tenant_expr text := '(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
	month_start date;
	part text;
	bound text;
	rel regclass;
	first_month integer;
BEGIN
	IF anchor IS NULL OR anchor <> date_trunc('month', anchor)::date THEN
		RAISE EXCEPTION 'tenant_partitions_ensure: anchor must be the first day of a month' USING ERRCODE = '22023';
	END IF;
	IF parent IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM pg_class WHERE oid = parent AND relowner = current_user::regrole
	) THEN
		RAISE EXCEPTION 'tenant_partitions_ensure: caller must own parent %', parent USING ERRCODE = '55000';
	END IF;
	IF parent IS NULL OR NOT (parent = ANY(public.tenant_partitioned_tables())) THEN
		RAISE EXCEPTION 'tenant_partitions_ensure: parent is not in the closed list' USING ERRCODE = '22023';
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = parent AND relkind = 'p') THEN
		RAISE EXCEPTION 'tenant_partitions_ensure: parent is not partitioned' USING ERRCODE = '55000';
	END IF;
	-- Advisory wait under the SET clause's 5min, then 3s for every lock the DDL below needs.
	PERFORM pg_advisory_xact_lock(hashtext('public.tenant_partitions_ensure:' || parent::text));
	PERFORM set_config('lock_timeout', '3s', true);
	IF EXISTS (SELECT 1 FROM pg_partitioned_table WHERE partrelid = parent AND partdefid <> 0) THEN
		RAISE EXCEPTION 'parent must not have a default partition' USING ERRCODE = '55000';
	END IF;
	first_month := CASE WHEN parent = 'public.channel_events_raw'::regclass THEN -1 ELSE 0 END;
	FOR i IN first_month..3 LOOP
		month_start := (anchor + make_interval(months => i))::date;
		part := (SELECT relname FROM pg_class WHERE oid = parent) || '_' || to_char(month_start, '"y"YYYY"m"MM');
		bound := public.audit_logs_month_bound(month_start);
		rel := to_regclass(format('public.%I', part));
		IF rel IS NULL THEN
			EXECUTE format('CREATE TABLE public.%I (LIKE %s INCLUDING ALL EXCLUDING INDEXES)', part, parent);
			EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', part);
			EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', part);
			EXECUTE format('CREATE POLICY tenant_isolation ON public.%I AS PERMISSIVE FOR ALL TO public '
				'USING (tenant_id = current_setting(''app.tenant_id'')::uuid) '
				'WITH CHECK (tenant_id = current_setting(''app.tenant_id'')::uuid)', part);
			EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, spa_app', part);
			EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.%I '
				'FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate()', part);
			-- Without SELECT, foreign key validation checks the (zero) rows one by one: see header.
			EXECUTE format('REVOKE SELECT ON TABLE public.%I FROM %I', part, current_user);
			EXECUTE format('ALTER TABLE %s ATTACH PARTITION public.%I %s', parent, part, bound);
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
               AND (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgconstraint = 0
                     AND t.tgname = 'no_truncate' AND t.tgtype = 34
                     AND t.tgfoid = 'public.refuse_truncate()'::regprocedure
                     AND t.tgparentid = 0 AND t.tgenabled = 'O') = 1
               AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgconstraint = 0
                     AND t.tgname <> 'no_truncate' AND (t.tgenabled <> 'O' OR NOT EXISTS (
                       SELECT 1 FROM pg_trigger pt WHERE pt.tgrelid = parent AND pt.oid = t.tgparentid
                         AND pt.tgconstraint = 0 AND pt.tgtype & 1 = 1)))
               AND (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgconstraint = 0
                     AND t.tgname <> 'no_truncate')
                 = (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = parent AND t.tgconstraint = 0 AND t.tgtype & 1 = 1)
			   -- Exactly the parent's constraints, all inherited: no local extra, none missing.
			   AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.conislocal)
			   AND (SELECT count(*) FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('c', 'f', 'p'))
			     = (SELECT count(*) FROM pg_constraint k WHERE k.conrelid = parent AND k.contype IN ('c', 'f', 'p'))
		) THEN
			RAISE EXCEPTION 'partition % of % is not the protected partition %', part, parent, bound USING ERRCODE = '55000';
		END IF;
	END LOOP;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "tenant_partitions_ensure"(regclass, date) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "tenant_partitions_runway"("parent" regclass, "at" timestamptz DEFAULT now()) RETURNS integer
	LANGUAGE sql STABLE
	SET search_path TO pg_catalog, pg_temp SET "TimeZone" TO 'UTC' SET "DateStyle" TO 'ISO, YMD' AS $$
	SELECT coalesce(min(m), 25) - 1 FROM generate_series(0, 24) AS m
	 WHERE NOT EXISTS (
		SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
		 WHERE i.inhparent = parent
		   AND pg_get_expr(c.relpartbound, c.oid)
		     = public.audit_logs_month_bound((date_trunc('month', at) + make_interval(months => m))::date))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "tenant_partitions_runway"(regclass, timestamptz) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION tenant_partitions_maintenance("min_months" integer DEFAULT 2, "check_only" boolean DEFAULT false)
 RETURNS text LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
 SET "TimeZone" TO 'UTC' SET "DateStyle" TO 'ISO, YMD' AS $$
DECLARE
 tbl regclass;
 created text;
 names text;
 skipped text := '';
 runways text := '';
 runway integer;
BEGIN
 IF min_months IS NULL OR min_months NOT BETWEEN 0 AND 3 OR check_only IS NULL THEN
  RAISE EXCEPTION 'tenant_partitions_maintenance: min_months must be 0..3 and check_only non-null' USING ERRCODE = '22023';
 END IF;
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
 FOREACH tbl IN ARRAY public.tenant_partitioned_tables() LOOP
  runway := public.tenant_partitions_runway(tbl);
  IF runway < min_months THEN
   RAISE EXCEPTION 'partitions: ALERT: % runway % month(s), below %; writes to it fail once it is exhausted', tbl, runway, min_months USING ERRCODE = '55000';
  END IF;
  runways := runways || CASE WHEN runways = '' THEN '' ELSE ', ' END || format('%s runway %s', tbl, runway);
 END LOOP;
 RETURN format('partitions: ok, %s month(s) after the current UTC month (minimum %s)', runways, min_months)
   || CASE WHEN coalesce(created, '') <> '' THEN '; created ' || created ELSE '' END || skipped;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION tenant_partitions_maintenance(integer, boolean) FROM PUBLIC;
--> statement-breakpoint
SELECT "tenant_partitions_ensure"('public.channel_events_raw');
