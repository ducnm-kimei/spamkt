-- S15-22b, migration 0101: customers.source leaves 'zalo_sync' only to 'zalo' or 'booking' on a live row.
-- Owner-side contract, as s15_channel_contacts.test.sql: spa_migrator cannot SET ROLE, so runtime-role
-- rights are read with has_column_privilege; writes run under FORCE RLS and are rolled back.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 k uuid := gen_random_uuid(); kb uuid := gen_random_uuid();
 fn regprocedure := 'public.customers_source_guard()'::regprocedure;
 r record; actor text; n int; got text; sid uuid; state text;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'customers source suite must run as spa_migrator'; END IF;

 -- b1: column right, function and trigger shape.
 FOREACH actor IN ARRAY ARRAY['spa_app','spa_gateway','spa_platform','spa_relay'] LOOP
  IF has_column_privilege(actor, 'public.customers'::regclass, 'source', 'UPDATE') IS DISTINCT FROM (actor = 'spa_app') THEN
   RAISE EXCEPTION '%: unexpected UPDATE right on customers.source', actor;
  END IF;
 END LOOP;
 SELECT count(*) INTO n FROM pg_proc WHERE oid = fn AND pg_get_userbyid(proowner) = 'spa_migrator'
  AND NOT prosecdef AND proconfig::text = '{search_path=pg_catalog}';
 IF n <> 1 THEN RAISE EXCEPTION 'customers_source_guard owner, prosecdef or search_path differs'; END IF;
 IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = fn AND x.grantee = 0)
  OR has_function_privilege('spa_app', fn, 'EXECUTE') THEN
  RAISE EXCEPTION 'customers_source_guard must not be executable by PUBLIC or spa_app';
 END IF;
 SELECT count(*) INTO n FROM pg_trigger WHERE tgrelid = 'public.customers'::regclass AND tgname = 'source_guard'
  AND NOT tgisinternal AND tgfoid = fn
  AND pg_get_triggerdef(oid) LIKE '%BEFORE UPDATE OF source ON public.customers FOR EACH ROW%';
 IF n <> 1 THEN RAISE EXCEPTION 'source_guard trigger definition differs'; END IF;

 -- Fixture: tenant A with one customer per source, tenant B with a zalo_sync customer.
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'Source B', 's-' || replace(b::text, '-', ''));
 INSERT INTO customers (id, tenant_id, source) VALUES (kb, b, 'zalo_sync');
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'Source A', 's-' || replace(a::text, '-', ''));
 INSERT INTO customers (id, tenant_id, source) VALUES (k, a, 'manual');

 -- b2: allowed moves out of zalo_sync, and the no-op.
 FOREACH state IN ARRAY ARRAY['zalo', 'booking', 'zalo_sync'] LOOP
  sid := gen_random_uuid();
  INSERT INTO customers (id, tenant_id, source) VALUES (sid, a, 'zalo_sync');
  UPDATE customers SET source = state WHERE id = sid;
  SELECT count(*) INTO n FROM customers WHERE id = sid AND source = state;
  IF n <> 1 THEN RAISE EXCEPTION 'zalo_sync -> % was not applied', state; END IF;
 END LOOP;

 -- b2: every other move is a 23514 and leaves the row as it was.
 FOR r IN SELECT * FROM (VALUES
  ('booking', 'zalo'), ('zalo', 'zalo_sync'), ('manual', 'zalo'), ('import', 'booking'),
  ('zalo_sync', 'manual'), ('zalo_sync', 'import'), ('zalo_sync', 'excel')) AS t(from_source, to_source)
 LOOP
  sid := gen_random_uuid();
  -- 'excel' is not a CHECK value: the trigger fires before the CHECK, with the same 23514.
  INSERT INTO customers (id, tenant_id, source) VALUES (sid, a, r.from_source);
  BEGIN
   EXECUTE format('UPDATE customers SET source = %L WHERE id = %L', r.to_source, sid);
   RAISE EXCEPTION 'expected 23514 for % -> %', r.from_source, r.to_source;
  EXCEPTION WHEN sqlstate '23514' THEN NULL;
  END;
  SELECT count(*) INTO n FROM customers WHERE id = sid AND source = r.from_source;
  IF n <> 1 THEN RAISE EXCEPTION '% -> % changed the row', r.from_source, r.to_source; END IF;
 END LOOP;

 -- b2: a merged zalo_sync row is never promoted, and one UPDATE cannot merge and promote together.
 sid := gen_random_uuid();
 INSERT INTO customers (id, tenant_id, source) VALUES (sid, a, 'zalo_sync');
 UPDATE customers SET merged_into_id = k, merged_at = now() WHERE id = sid;
 BEGIN
  UPDATE customers SET source = 'zalo' WHERE id = sid;
  RAISE EXCEPTION 'expected 23514 promoting a merged customer';
 EXCEPTION WHEN sqlstate '23514' THEN NULL;
 END;
 sid := gen_random_uuid();
 INSERT INTO customers (id, tenant_id, source) VALUES (sid, a, 'zalo_sync');
 BEGIN
  UPDATE customers SET source = 'zalo', merged_into_id = k, merged_at = now() WHERE id = sid;
  RAISE EXCEPTION 'expected 23514 promoting and merging in one UPDATE';
 EXCEPTION WHEN sqlstate '23514' THEN NULL;
 END;
 SELECT count(*) INTO n FROM customers WHERE id = sid AND source = 'zalo_sync' AND merged_into_id IS NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'merge-and-promote UPDATE changed the row'; END IF;

 -- b2: tenant isolation, tenant B's row is invisible from tenant A.
 UPDATE customers SET source = 'zalo' WHERE id = kb;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant A updated a tenant B customer'; END IF;
 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO n FROM customers WHERE id = kb AND source = 'zalo_sync';
 IF n <> 1 THEN RAISE EXCEPTION 'tenant B customer changed'; END IF;
END $suite$;
ROLLBACK;
