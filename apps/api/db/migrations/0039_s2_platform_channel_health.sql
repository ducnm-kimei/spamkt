-- S2-18a; erd.md §2.1, §8, decision 15; Q-25 (b); CLAUDE.md invariants 1, 7; tenant-data and
-- db-migration skills. Hand-written, no schema snapshot (drizzle-kit format, as 0032...0038).
-- platform_channel_health is a global table (no tenant_id, no RLS, GLOBAL_TABLES): one row per
-- active channel account with ids, state and instants only (no branch, Zalo name or id, session,
-- message or customer). spa_platform may only SELECT it; no runtime role writes it directly. The
-- only writer is channel_health_sync(id), a definer owned by spa_migrator that spa_app executes in
-- the transaction of each health write: it takes only an id, reads that account under the normal
-- tenant_isolation of app.tenant_id (FORCE RLS applies to the owner too) and recomputes every
-- value itself, so the caller can neither forge a value nor write for another tenant. No policy
-- is added anywhere; channel_accounts keeps tenant_isolation only.
-- channel_health_reconcile() is owner-only maintenance (invoker rights, no grant): per tenant of
-- tenant_domains and of the table itself, it re-syncs every active account and deletes rows
-- without an active account. Its last call below backfills the existing accounts.
-- Safe in the single migrate transaction: no enum, no concurrent index build, new objects only; the
-- backfill reads a few channel_accounts rows per tenant (FOR SHARE) and writes this new table.
-- Rollback (one transaction, as spa_migrator):
-- BEGIN; DROP FUNCTION "public"."channel_health_reconcile"(); DROP FUNCTION "public"."channel_health_sync"(uuid);
-- DROP TABLE "platform_channel_health"; COMMIT;
CREATE TABLE "platform_channel_health" (
	"channel_account_id" uuid PRIMARY KEY NOT NULL,
	"account_tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"session_state" text NOT NULL,
	"status_reason" text,
	"close_code" integer,
	"status_changed_at" timestamp with time zone NOT NULL,
	"last_event_at" timestamp with time zone,
	"last_probe_at" timestamp with time zone,
	"recent_drops" timestamp with time zone[] DEFAULT '{}' NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_channel_health_kind" CHECK ("platform_channel_health"."kind" IN ('zalo_personal', 'zalo_oa')),
	CONSTRAINT "platform_channel_health_session_state" CHECK ("platform_channel_health"."session_state" IN ('qr_required', 'connecting', 'connected', 'disconnected', 'taken_over', 'blocked')),
	CONSTRAINT "platform_channel_health_status_reason_format" CHECK ("platform_channel_health"."status_reason" ~ '^[a-z0-9_]{1,64}$'),
	CONSTRAINT "platform_channel_health_close_code_range" CHECK ("platform_channel_health"."close_code" BETWEEN 1000 AND 4999),
	CONSTRAINT "platform_channel_health_recent_drops_cardinality" CHECK (cardinality("platform_channel_health"."recent_drops") <= 512)
);
--> statement-breakpoint
CREATE INDEX "platform_channel_health_tenant_idx" ON "platform_channel_health" USING btree ("account_tenant_id");--> statement-breakpoint
CREATE TRIGGER "platform_channel_health_no_truncate" BEFORE TRUNCATE ON "public"."platform_channel_health"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
-- ===== Hand-written below.
REVOKE ALL ON TABLE "platform_channel_health" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "platform_channel_health" TO spa_platform;
--> statement-breakpoint
-- Account row locked FOR SHARE: waits for a transaction writing that account, so a concurrent
-- reconcile never stores an older state; always account first, then the platform row (FOR UPDATE).
-- recent_drops: the S2-12 drop definition (channel-health.repository.ts), newest first, at most 512.
-- last_event_at advances only by 60 seconds or more (one global write per minute at most).
CREATE FUNCTION "public"."channel_health_sync"("channel_account_id" uuid)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
 ctx text := pg_catalog.current_setting('app.tenant_id', true);
 t uuid;
 acc record;
 cur record;
 had boolean;
 drops timestamptz[];
 event_at timestamptz;
 n integer;
BEGIN
 IF ctx IS NULL OR ctx = '' THEN
  RAISE EXCEPTION 'channel_health_sync requires a tenant context' USING ERRCODE = '42501';
 END IF;
 IF $1 IS NULL THEN
  RAISE EXCEPTION 'channel_health_sync requires an account id' USING ERRCODE = '22004';
 END IF;
 t := ctx::uuid;
 SELECT a.tenant_id, a.kind, a.lifecycle, a.session_state, a.status_reason, a.close_code,
        a.status_changed_at, a.last_event_at, a.last_probe_at
   INTO acc
   FROM public.channel_accounts a
  WHERE a.id = $1 AND a.tenant_id = t
  FOR SHARE;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'channel account not found in the current tenant' USING ERRCODE = 'P0002';
 END IF;
 IF acc.lifecycle = 'removed' THEN
  DELETE FROM public.platform_channel_health h WHERE h.channel_account_id = $1 AND h.account_tenant_id = t;
  RETURN;
 END IF;
 drops := ARRAY(SELECT e.at FROM public.channel_account_status_events e
   WHERE e.tenant_id = t AND e.channel_account_id = $1 AND e.from_state = 'connected'
     AND e.to_state <> 'connected' AND e.at > pg_catalog.now() - interval '24 hours'
   ORDER BY e.at DESC LIMIT 512);
 SELECT h.account_tenant_id, h.kind, h.session_state, h.status_reason, h.close_code,
        h.status_changed_at, h.last_event_at, h.last_probe_at, h.recent_drops
   INTO cur
   FROM public.platform_channel_health h
  WHERE h.channel_account_id = $1
  FOR UPDATE;
 had := FOUND;
 event_at := acc.last_event_at;
 IF had THEN
  IF cur.last_event_at IS NOT NULL
     AND (acc.last_event_at >= cur.last_event_at + interval '60 seconds') IS NOT TRUE THEN
   event_at := cur.last_event_at;
  END IF;
  -- Nothing changed: no write, synced_at stays.
  IF cur.account_tenant_id IS NOT DISTINCT FROM t AND cur.kind IS NOT DISTINCT FROM acc.kind
     AND cur.session_state IS NOT DISTINCT FROM acc.session_state
     AND cur.status_reason IS NOT DISTINCT FROM acc.status_reason
     AND cur.close_code IS NOT DISTINCT FROM acc.close_code
     AND cur.status_changed_at IS NOT DISTINCT FROM acc.status_changed_at
     AND cur.last_event_at IS NOT DISTINCT FROM event_at
     AND cur.last_probe_at IS NOT DISTINCT FROM acc.last_probe_at
     AND cur.recent_drops IS NOT DISTINCT FROM drops THEN
   RETURN;
  END IF;
 END IF;
 INSERT INTO public.platform_channel_health
   (channel_account_id, account_tenant_id, kind, session_state, status_reason, close_code,
    status_changed_at, last_event_at, last_probe_at, recent_drops, synced_at)
 VALUES ($1, t, acc.kind, acc.session_state, acc.status_reason, acc.close_code,
    acc.status_changed_at, event_at, acc.last_probe_at, drops, pg_catalog.now())
 ON CONFLICT (channel_account_id) DO UPDATE SET
   account_tenant_id = EXCLUDED.account_tenant_id,
   kind = EXCLUDED.kind,
   session_state = EXCLUDED.session_state,
   status_reason = EXCLUDED.status_reason,
   close_code = EXCLUDED.close_code,
   status_changed_at = EXCLUDED.status_changed_at,
   last_event_at = EXCLUDED.last_event_at,
   last_probe_at = EXCLUDED.last_probe_at,
   recent_drops = EXCLUDED.recent_drops,
   synced_at = pg_catalog.now()
 WHERE platform_channel_health.account_tenant_id = EXCLUDED.account_tenant_id;
 GET DIAGNOSTICS n = ROW_COUNT;
 -- An id held by another tenant's row is never overwritten.
 IF n = 0 THEN
  RAISE EXCEPTION 'channel account id is held by another tenant' USING ERRCODE = '23505';
 END IF;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."channel_health_sync"(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "public"."channel_health_sync"(uuid) TO spa_app;
--> statement-breakpoint
-- Owner-only maintenance (make channel-health-reconcile, and the backfill below): invoker rights,
-- refuses an existing tenant context, leaves app.tenant_id empty, returns the accounts synced.
CREATE FUNCTION "public"."channel_health_reconcile"()
 RETURNS integer LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 t uuid;
 acc uuid;
 synced integer := 0;
BEGIN
 IF COALESCE(pg_catalog.current_setting('app.tenant_id', true), '') <> '' THEN
  RAISE EXCEPTION 'channel_health_reconcile must run without a tenant context' USING ERRCODE = '42501';
 END IF;
 FOR t IN SELECT d.tenant_id FROM public.tenant_domains d
          UNION SELECT h.account_tenant_id FROM public.platform_channel_health h ORDER BY 1 LOOP
  PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
  FOR acc IN SELECT a.id FROM public.channel_accounts a
             WHERE a.tenant_id = t AND a.lifecycle = 'active' ORDER BY a.id LOOP
   PERFORM public.channel_health_sync(acc);
   synced := synced + 1;
  END LOOP;
  DELETE FROM public.platform_channel_health h
   WHERE h.account_tenant_id = t AND NOT EXISTS (SELECT 1 FROM public.channel_accounts a
     WHERE a.tenant_id = t AND a.id = h.channel_account_id AND a.lifecycle = 'active');
 END LOOP;
 PERFORM pg_catalog.set_config('app.tenant_id', '', true);
 RETURN synced;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."channel_health_reconcile"() FROM PUBLIC;
--> statement-breakpoint
SELECT "public"."channel_health_reconcile"();
