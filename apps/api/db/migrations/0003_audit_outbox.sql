-- Hand-edited (S0-07a, CLAUDE.md invariants 1, 7 and 8, tenant-data skill). drizzle-kit generated the
-- tables, indexes, ENABLE RLS and tenant_isolation policies from src/db/schema. Edits by hand:
--   * outbox_events is created first, and every tenant / outbox FK is declared inside CREATE TABLE
--     (same names as the snapshot): adding a FK to an existing table validates it with a query on
--     the referenced FORCE RLS table, which fails without tenant context (42704), as in 0001/0002.
--   * audit_logs is PARTITION BY RANGE (created_at), one partition per UTC month. drizzle-kit cannot
--     express partitioning, so it is absent from the snapshot (see src/db/schema/index.ts).
--   * audit_logs deviates from the house table shape on purpose (architecture note, review of #89):
--     its primary key is (tenant_id, created_at, id) because PostgreSQL requires the partition key in
--     every unique constraint of a partitioned table, and it has no updated_at because rows are never
--     updated (append-only, invariant 8). Its id equals its outbox_event_id (one identity per event).
-- Everything else (FORCE, grants, triggers, the partition function) is hand-written below the
-- generated part. The whole file runs in the migration's single transaction, so neither table nor
-- any partition ever exists without its protections.
CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"payload_version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_events_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "outbox_events_event_type_format" CHECK ("outbox_events"."event_type" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
	CONSTRAINT "outbox_events_payload_version_positive" CHECK ("outbox_events"."payload_version" > 0),
	CONSTRAINT "outbox_events_payload_object" CHECK (jsonb_typeof("outbox_events"."payload") = 'object'),
	CONSTRAINT "outbox_events_tenant_fk" FOREIGN KEY ("tenant_id","tenant_id") REFERENCES "public"."tenants"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "outbox_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"outbox_event_id" uuid NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_id" uuid,
	"action" text NOT NULL,
	"object_type" text NOT NULL,
	"object_id" uuid,
	"before" jsonb,
	"after" jsonb,
	"ip" "inet",
	"device" text,
	"request_id" uuid,
	CONSTRAINT "audit_logs_pkey" PRIMARY KEY("tenant_id","created_at","id"),
	CONSTRAINT "audit_logs_id_is_outbox_event" CHECK ("audit_logs"."id" = "audit_logs"."outbox_event_id"),
	CONSTRAINT "audit_logs_actor_kind" CHECK ("audit_logs"."actor_kind" IN ('user', 'system', 'gateway')),
	CONSTRAINT "audit_logs_user_has_actor_id" CHECK ("audit_logs"."actor_kind" <> 'user' OR "audit_logs"."actor_id" IS NOT NULL),
	CONSTRAINT "audit_logs_action_format" CHECK ("audit_logs"."action" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
	CONSTRAINT "audit_logs_object_type_format" CHECK ("audit_logs"."object_type" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "audit_logs_before_object" CHECK (jsonb_typeof("audit_logs"."before") = 'object'),
	CONSTRAINT "audit_logs_after_object" CHECK (jsonb_typeof("audit_logs"."after") = 'object'),
	CONSTRAINT "audit_logs_device" CHECK ("audit_logs"."device" IN ('desktop', 'mobile', 'tablet', 'other')),
	CONSTRAINT "audit_logs_tenant_fk" FOREIGN KEY ("tenant_id","tenant_id") REFERENCES "public"."tenants"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "audit_logs_outbox_event_fk" FOREIGN KEY ("tenant_id","outbox_event_id") REFERENCES "public"."outbox_events"("tenant_id","id") ON DELETE no action ON UPDATE no action
) PARTITION BY RANGE ("created_at");
--> statement-breakpoint
ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "audit_logs_object_idx" ON "audit_logs" USING btree ("tenant_id","object_type","object_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_outbox_event_idx" ON "audit_logs" USING btree ("tenant_id","outbox_event_id");--> statement-breakpoint
CREATE INDEX "outbox_events_pending_idx" ON "outbox_events" USING btree ("tenant_id","created_at","id") WHERE "outbox_events"."published_at" IS NULL;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "audit_logs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "outbox_events" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
-- ===== Hand-written below. FORCE applies the policies to the owner spa_migrator too.
ALTER TABLE "outbox_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Explicit grants: SELECT (also needed by INSERT ... RETURNING) on both tables, and INSERT per
-- column, never UPDATE or DELETE. audit_logs is append-only (invariant 8). outbox_events: delivery
-- marking belongs to the relay role of S0-08, so spa_app gets no UPDATE or DELETE "in advance". No
-- TRUNCATE (it bypasses RLS), REFERENCES or TRIGGER. The REVOKE is explicit (table and, implicitly,
-- column privileges).
-- Server-set columns are left out of the INSERT grant, so spa_app cannot supply them (42501, even
-- as an explicit DEFAULT) and their DEFAULT now() always applies: audit_logs.created_at (no
-- backdating, and the partition key, so a row always lands in the partition of the current UTC
-- month), outbox_events.created_at / updated_at and published_at (an event is always inserted
-- pending). now() is the transaction timestamp, so an audit row and its outbox event written in the
-- same transaction (AuditWriter, S0-07b) share it. Consequence: a Drizzle insert() names every
-- column (DEFAULT for the omitted ones) and is denied on both tables; writers name their columns in
-- SQL (the AuditWriter CTE). Column privileges are not copied to partitions.
REVOKE ALL ON TABLE "audit_logs", "outbox_events" FROM PUBLIC;
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE "audit_logs", "outbox_events" FROM spa_app;
--> statement-breakpoint
GRANT SELECT ON TABLE "audit_logs", "outbox_events" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "outbox_event_id", "actor_kind", "actor_id", "action", "object_type",
	"object_id", "before", "after", "ip", "device", "request_id") ON TABLE "audit_logs" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "event_type", "payload_version", "payload") ON TABLE "outbox_events" TO spa_app;
--> statement-breakpoint
-- Append-only guard for every role, the owner included (defense in depth over the REVOKE). Invoker
-- rights (not SECURITY DEFINER), no WHEN clause: a no-op UPDATE fails too. The row trigger on the
-- partitioned parent is cloned to every partition, so direct partition statements are covered.
-- TRUNCATE has only statement triggers, which are not cloned: each partition gets its own
-- (audit_logs_ensure_partitions). It cannot stop the owner from disabling triggers, detaching or
-- dropping a partition: that needs a reviewed migration.
CREATE FUNCTION "audit_logs_append_only"() RETURNS trigger LANGUAGE plpgsql
	SET search_path TO pg_catalog, pg_temp AS $$
BEGIN RAISE EXCEPTION 'audit_logs is append-only' USING ERRCODE = '42501'; END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "audit_logs_append_only"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "audit_logs_append_only" BEFORE UPDATE OR DELETE ON "audit_logs"
	FOR EACH ROW EXECUTE FUNCTION "audit_logs_append_only"();
--> statement-breakpoint
CREATE TRIGGER "audit_logs_no_truncate" BEFORE TRUNCATE ON "audit_logs"
	FOR EACH STATEMENT EXECUTE FUNCTION "audit_logs_append_only"();
--> statement-breakpoint
-- Monthly partitions, migrator only (owner of audit_logs; spa_app has no EXECUTE and no DDL right).
-- Ensures the partitions of `anchor` (first day of a UTC month, default: the current UTC month) and
-- of the next three months, and returns the names it created. Idempotent: an existing partition is
-- accepted only if it is exactly the expected, fully protected one, else it fails (55000) instead of
-- trusting a name. Each new partition gets ENABLE + FORCE RLS, its own tenant_isolation policy
-- (policies are not inherited, and direct partition access must not bypass them), no grant to
-- spa_app or PUBLIC (rows are reached through the parent) and the TRUNCATE guard, in the caller's
-- transaction. There is no DEFAULT partition, by design: a row outside the created months fails
-- (23514) and rolls back the operation that wrote it, instead of landing somewhere unprotected.
-- TimeZone and DateStyle are pinned, so bounds and their check never depend on the session; the
-- advisory lock serialises concurrent runs; lock_timeout bounds the wait for the parent's lock.
CREATE FUNCTION "audit_logs_ensure_partitions"(
	"anchor" date DEFAULT date_trunc('month', now() AT TIME ZONE 'UTC')::date
) RETURNS SETOF text LANGUAGE plpgsql
	SET search_path TO pg_catalog, pg_temp SET "TimeZone" TO 'UTC' SET "DateStyle" TO 'ISO, YMD'
	SET lock_timeout TO '10s' AS $$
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
	PERFORM pg_advisory_xact_lock(hashtext('public.audit_logs_ensure_partitions'));
	IF EXISTS (SELECT 1 FROM pg_partitioned_table WHERE partrelid = parent AND partdefid <> 0) THEN
		RAISE EXCEPTION 'audit_logs must not have a DEFAULT partition' USING ERRCODE = '55000';
	END IF;
	FOR i IN 0..3 LOOP
		month_start := (anchor + make_interval(months => i))::date;
		part := 'audit_logs_' || to_char(month_start, '"y"YYYY"m"MM');
		bound := format('FOR VALUES FROM (%L) TO (%L)', to_char(month_start, 'YYYY-MM-DD') || ' 00:00:00+00',
			to_char(month_start + interval '1 month', 'YYYY-MM-DD') || ' 00:00:00+00');
		rel := to_regclass(format('public.%I', part));
		IF rel IS NULL THEN
			EXECUTE format('CREATE TABLE public.%I PARTITION OF public.audit_logs %s', part, bound);
			EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', part);
			EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', part);
			EXECUTE format('CREATE POLICY tenant_isolation ON public.%I AS PERMISSIVE FOR ALL TO public '
				'USING (tenant_id = current_setting(''app.tenant_id'')::uuid) '
				'WITH CHECK (tenant_id = current_setting(''app.tenant_id'')::uuid)', part);
			EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, spa_app', part);
			EXECUTE format('CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON public.%I '
				'FOR EACH STATEMENT EXECUTE FUNCTION public.audit_logs_append_only()', part);
			RETURN NEXT part;
		ELSIF NOT EXISTS (
			SELECT 1 FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid AND i.inhparent = parent
			 WHERE c.oid = rel AND c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity
			   AND c.relowner = (SELECT relowner FROM pg_class WHERE oid = parent)
			   AND pg_get_expr(c.relpartbound, c.oid) = bound
			   AND NOT EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee <> c.relowner)
			   AND (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) = 1
			   AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation'
			         AND p.polpermissive AND p.polcmd = '*' AND p.polroles = '{0}'
			         AND pg_get_expr(p.polqual, p.polrelid) = tenant_expr
			         AND pg_get_expr(p.polwithcheck, p.polrelid) = tenant_expr)
			   -- tgtype 27: BEFORE ROW UPDATE OR DELETE (cloned); 34: BEFORE STATEMENT TRUNCATE.
			   AND (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgenabled = 'O'
			         AND t.tgfoid = 'public.audit_logs_append_only()'::regprocedure
			         AND (t.tgname, t.tgtype) IN (('audit_logs_append_only', 27), ('audit_logs_no_truncate', 34))) = 2
		) THEN
			RAISE EXCEPTION 'audit partition % is not the protected partition %', part, bound USING ERRCODE = '55000';
		END IF;
	END LOOP;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "audit_logs_ensure_partitions"(date) FROM PUBLIC;
--> statement-breakpoint
SELECT "audit_logs_ensure_partitions"();
