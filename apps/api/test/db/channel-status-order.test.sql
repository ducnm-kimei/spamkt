-- S2-21e / 0041 (erd.md §2.1): channel_status_order_backfill(): owner-only catalog, refusal with a
-- tenant context, and the rebuild of status_changed_at / last_connected_at from the status history
-- with last_status_at keeping the ordering. Runs as spa_migrator in a fresh session; rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); ba uuid := gen_random_uuid();
 probed uuid := gen_random_uuid(); fresh uuid := gen_random_uuid();
 odd uuid := gen_random_uuid(); quiet uuid := gen_random_uuid();
 fn regprocedure := 'public.channel_status_order_backfill()'::regprocedure;
 t0 constant timestamptz := now() - interval '2 hours';
 r record; n int;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'status order suite requires spa_migrator'; END IF;
 -- 1. Catalog: invoker rights, fixed search_path, owned by spa_migrator, no grant to anyone.
 IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=fn AND NOT prosecdef AND proacl IS NOT NULL
   AND proowner='spa_migrator'::regrole AND prorettype='integer'::regtype
   AND proconfig=ARRAY['search_path=pg_catalog, pg_temp']) OR
   EXISTS (SELECT 1 FROM pg_proc f, aclexplode(f.proacl) x WHERE f.oid=fn AND x.grantee<>f.proowner) THEN
  RAISE EXCEPTION 'channel_status_order_backfill hardening or ACL differs';
 END IF;
 IF has_function_privilege('spa_app',fn,'EXECUTE') OR has_function_privilege('spa_platform',fn,'EXECUTE')
   OR has_function_privilege('spa_gateway',fn,'EXECUTE') THEN
  RAISE EXCEPTION 'a runtime role can run the backfill';
 END IF;

 -- 2. Fixtures (pre-0041 shapes: last_status_at NULL, status_changed_at moved by every probe).
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO public.tenants(id,tenant_id,name,slug) VALUES(a,a,'Order A','s-'||replace(a::text,'-',''));
 INSERT INTO public.branches(id,tenant_id,name) VALUES(ba,a,'Order A');
 INSERT INTO public.tenant_domains(id,tenant_id,hostname,is_default)
  VALUES(gen_random_uuid(),a,'o-'||replace(a::text,'-','')||'.example.vn',true);
 -- probed: connecting at t0, connected at t0+1m, then probes moved both instants to t0+30m.
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind,session_state,status_changed_at,last_connected_at)
  VALUES(probed,a,ba,'zalo_personal','connected',t0+interval '30 minutes',t0+interval '30 minutes');
 -- odd: the history's latest row disagrees with the state: instants kept, ordering still set.
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind,session_state,status_changed_at)
  VALUES(odd,a,ba,'zalo_personal','connected',t0+interval '20 minutes');
 -- quiet: a status once applied (same state as the default), no history row.
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind,status_changed_at)
  VALUES(quiet,a,ba,'zalo_personal',t0+interval '5 minutes');
 -- fresh: never had a status: stays uninitialized.
 INSERT INTO public.channel_accounts(id,tenant_id,branch_id,kind) VALUES(fresh,a,ba,'zalo_personal');
 INSERT INTO public.channel_account_status_events(id,tenant_id,channel_account_id,from_state,to_state,at)
  VALUES(gen_random_uuid(),a,probed,'qr_required','connecting',t0),
        (gen_random_uuid(),a,probed,'connecting','connected',t0+interval '1 minute'),
        (gen_random_uuid(),a,odd,'connected','disconnected',t0+interval '10 minutes');

 -- 3. A tenant context is refused.
 BEGIN
  PERFORM public.channel_status_order_backfill();
  RAISE EXCEPTION 'backfill with a tenant context accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;

 -- 4. Backfill, then check each account.
 PERFORM set_config('app.tenant_id','',true);
 n := public.channel_status_order_backfill();
 IF n < 1 THEN RAISE EXCEPTION 'backfill rebuilt % accounts, expected at least the probed one', n; END IF;
 IF current_setting('app.tenant_id', true) <> '' THEN RAISE EXCEPTION 'backfill left a tenant context'; END IF;
 PERFORM set_config('app.tenant_id',a::text,true);
 SELECT status_changed_at, last_connected_at, last_status_at INTO r FROM public.channel_accounts WHERE id=probed;
 IF r.status_changed_at <> t0+interval '1 minute' OR r.last_connected_at <> t0+interval '1 minute'
   OR r.last_status_at <> t0+interval '30 minutes' THEN
  RAISE EXCEPTION 'probed account backfilled to %', r;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM public.platform_channel_health WHERE channel_account_id=probed
   AND status_changed_at=t0+interval '1 minute') THEN
  RAISE EXCEPTION 'platform copy not synced after the rebuild';
 END IF;
 SELECT status_changed_at, last_status_at INTO r FROM public.channel_accounts WHERE id=odd;
 IF r.status_changed_at <> t0+interval '20 minutes' OR r.last_status_at <> t0+interval '20 minutes' THEN
  RAISE EXCEPTION 'odd account backfilled to %', r;
 END IF;
 SELECT status_changed_at, last_status_at INTO r FROM public.channel_accounts WHERE id=quiet;
 IF r.status_changed_at <> t0+interval '5 minutes' OR r.last_status_at <> t0+interval '5 minutes' THEN
  RAISE EXCEPTION 'quiet account backfilled to %', r;
 END IF;
 IF (SELECT last_status_at FROM public.channel_accounts WHERE id=fresh) IS NOT NULL THEN
  RAISE EXCEPTION 'an account without any status got last_status_at';
 END IF;

 -- 5. Idempotent: a rerun rebuilds nothing of this tenant.
 PERFORM set_config('app.tenant_id','',true);
 PERFORM public.channel_status_order_backfill();
 PERFORM set_config('app.tenant_id',a::text,true);
 SELECT status_changed_at, last_connected_at, last_status_at INTO r FROM public.channel_accounts WHERE id=probed;
 IF r.status_changed_at <> t0+interval '1 minute' OR r.last_status_at <> t0+interval '30 minutes' THEN
  RAISE EXCEPTION 'rerun changed the probed account to %', r;
 END IF;
END $suite$;
ROLLBACK;
