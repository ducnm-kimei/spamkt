-- S2-21e; erd.md §2.1, §8 (channel_accounts), decisions 13, 15; CLAUDE.md invariants 1, 4;
-- tenant-data and db-migration skills. Hand-written, no schema snapshot (as 0032...0040).
-- Since S2-21a the gateway streams its status after every liveness probe (one same-state status a
-- minute). status_changed_at and last_connected_at must keep meaning "since the state (or its
-- reason) changed" / "connected since" (the health board's "từ", the owner alerts keyed on
-- status_changed_at), so the core now moves them only on a real change. The out-of-order guard (an
-- older status never overwrites a newer one, including replays) then needs the instant of the
-- latest APPLIED status: last_status_at, a gateway instant written by spa_app's status ingest only.
-- Column grants as the other health columns: SELECT and UPDATE to spa_app only (spa_gateway,
-- spa_platform, spa_relay and PUBLIC get nothing). The table keeps tenant_isolation (no new policy).
-- Backfill: channel_status_order_backfill(), owner-only maintenance like channel_health_reconcile
-- (invoker rights, no grant, refuses a tenant context). Per tenant of tenant_domains and of
-- platform_channel_health, on active accounts: last_status_at = GREATEST(status_changed_at,
-- last_status_at) for accounts that ever had a status (status_changed_at then held the latest
-- applied instant, so ordering is unchanged); then, where the history's latest row agrees with the
-- current state, status_changed_at = that row's instant (the last real transition) and
-- last_connected_at = the last transition into connected; then channel_health_sync refreshes the
-- platform copy. Idempotent (a rerun changes nothing). channel_accounts holds one row per branch
-- account, so the backfill is small enough for the migration.
-- Safe in the single migrate transaction: a nullable column without default (no rewrite), plain
-- GRANTs, a new function and one call of it.
-- Rollback (one transaction, as spa_migrator; the backfilled instants are not restored):
-- BEGIN; DROP FUNCTION "public"."channel_status_order_backfill"();
-- ALTER TABLE "channel_accounts" DROP COLUMN "last_status_at"; COMMIT;
ALTER TABLE "channel_accounts" ADD COLUMN "last_status_at" timestamp with time zone;--> statement-breakpoint
GRANT SELECT ("last_status_at") ON TABLE "channel_accounts" TO spa_app;--> statement-breakpoint
GRANT UPDATE ("last_status_at") ON TABLE "channel_accounts" TO spa_app;--> statement-breakpoint
CREATE FUNCTION "public"."channel_status_order_backfill"()
 RETURNS integer LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 t uuid;
 acc uuid;
 n integer;
 rebuilt integer := 0;
BEGIN
 IF COALESCE(pg_catalog.current_setting('app.tenant_id', true), '') <> '' THEN
  RAISE EXCEPTION 'channel_status_order_backfill must run without a tenant context' USING ERRCODE = '42501';
 END IF;
 FOR t IN SELECT d.tenant_id FROM public.tenant_domains d
          UNION SELECT h.account_tenant_id FROM public.platform_channel_health h ORDER BY 1 LOOP
  PERFORM pg_catalog.set_config('app.tenant_id', t::text, true);
  UPDATE public.channel_accounts a
     SET last_status_at = GREATEST(a.status_changed_at, a.last_status_at)
   WHERE a.tenant_id = t AND a.lifecycle = 'active'
     AND (a.status_changed_at IS DISTINCT FROM a.created_at OR EXISTS (
       SELECT 1 FROM public.channel_account_status_events e
        WHERE e.tenant_id = t AND e.channel_account_id = a.id))
     AND a.last_status_at IS DISTINCT FROM GREATEST(a.status_changed_at, a.last_status_at);
  FOR acc IN
   UPDATE public.channel_accounts a
      SET status_changed_at = ev.last_at,
          last_connected_at = COALESCE(ev.last_connected, a.last_connected_at)
     FROM (SELECT e.channel_account_id AS id, pg_catalog.max(e.at) AS last_at,
             pg_catalog.max(e.at) FILTER (WHERE e.to_state = 'connected'
               AND e.from_state IS DISTINCT FROM 'connected') AS last_connected,
             (pg_catalog.array_agg(e.to_state ORDER BY e.at DESC, e.id DESC))[1] AS last_to
             FROM public.channel_account_status_events e WHERE e.tenant_id = t
            GROUP BY e.channel_account_id) ev
    WHERE a.tenant_id = t AND a.lifecycle = 'active' AND a.id = ev.id
      AND ev.last_to = a.session_state AND ev.last_at <= a.status_changed_at
      AND (a.status_changed_at IS DISTINCT FROM ev.last_at
        OR a.last_connected_at IS DISTINCT FROM COALESCE(ev.last_connected, a.last_connected_at))
   RETURNING a.id
  LOOP
   PERFORM public.channel_health_sync(acc);
   rebuilt := rebuilt + 1;
  END LOOP;
 END LOOP;
 PERFORM pg_catalog.set_config('app.tenant_id', '', true);
 RETURN rebuilt;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."channel_status_order_backfill"() FROM PUBLIC;
--> statement-breakpoint
SELECT "public"."channel_status_order_backfill"();
