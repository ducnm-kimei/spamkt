-- S35-01a, migration 0147 (CLAUDE.md invariants 1, 5, 7), run as spa_migrator in one transaction
-- that is always rolled back. Replays the backfill block read from the migration file:
--   1. a blank zalo_uid identity takes the contact name of its own account, else the customer's
--      Zalo name when that customer has exactly one zalo_uid identity; an alias or nickname never;
--   2. named identities and other tenants' rows are untouched;
--   3. app.tenant_id is restored and no enumeration policy is left;
--   4. a second run changes nothing.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set backfill `sed -n '/^DO \$backfill\$/,/^\$backfill\$;/p' apps/api/db/migrations/0147_s35_identity_display_name.sql`
BEGIN;

-- Identity names of the current tenant as <uid>=<name>, NULL shown as -.
SELECT set_config('s35.q', $q$SELECT coalesce(string_agg(value || '=' || coalesce(display_name, '-'), ','
 ORDER BY value COLLATE "C"), '') FROM customer_identities WHERE kind = 'zalo_uid'$q$, true) IS NOT NULL AS loaded \gset

DO $setup$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 x1 uuid := gen_random_uuid(); x2 uuid := gen_random_uuid(); y uuid := gen_random_uuid();
 r record; cust uuid; child uuid;
BEGIN
 IF current_user <> 'spa_migrator' THEN
  RAISE EXCEPTION 's35 identity name suite must run as spa_migrator, not %', current_user;
 END IF;
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'S35 B', 's-' || replace(b::text, '-', ''));
 INSERT INTO branches (id, tenant_id, name) VALUES (bb, b, 'Branch');
 INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES (y, b, bb, 'zalo_personal');
 cust := gen_random_uuid();
 INSERT INTO customers (id, tenant_id, source) VALUES (cust, b, 'manual');
 INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, channel_account_id)
  VALUES (gen_random_uuid(), b, cust, 'zalo_uid', 'shared', y);
 INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id, display_name, is_friend, last_synced_at)
  VALUES (gen_random_uuid(), b, y, 'user', 'shared', 'B Name', true, now());

 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'S35 A', 's-' || replace(a::text, '-', ''));
 INSERT INTO branches (id, tenant_id, name) VALUES (ba, a, 'Branch');
 INSERT INTO channel_accounts (id, tenant_id, branch_id, kind)
  VALUES (x1, a, ba, 'zalo_personal'), (x2, a, ba, 'zalo_personal');

 -- One customer per case with one blank identity on x1 (uid = case label) unless stated.
 FOR r IN SELECT * FROM (VALUES
  ('contact', NULL, NULL, NULL),
  ('elsewhere', 'Two Idents', NULL, NULL),
  ('single', 'KH Zalo', NULL, NULL),
  ('pair_1', 'Pair Name', NULL, NULL),
  ('merged', 'Merged Name', NULL, NULL),
  ('survivor', 'Survivor Name', NULL, NULL),
  ('named', 'Customer Name', NULL, 'Kept'),
  ('alias', 'Alias X', NULL, NULL),
  ('noname', NULL, NULL, NULL),
  ('spaces', '   ', NULL, NULL),
  ('nickname', 'Nick', 'Nick', NULL),
  ('shared', NULL, NULL, NULL)
 ) AS cases(uid, customer_name, nickname, identity_name) LOOP
  cust := gen_random_uuid();
  INSERT INTO customers (id, tenant_id, source, display_name, nickname)
   VALUES (cust, a, 'manual', r.customer_name, r.nickname);
  INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, channel_account_id, display_name)
   VALUES (gen_random_uuid(), a, cust, 'zalo_uid', r.uid, x1, r.identity_name);
  IF r.uid = 'elsewhere' THEN
   INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, channel_account_id)
    VALUES (gen_random_uuid(), a, cust, 'zalo_uid', 'elsewhere_2', x2);
  ELSIF r.uid = 'pair_1' THEN
   INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, channel_account_id)
    VALUES (gen_random_uuid(), a, cust, 'zalo_uid', 'pair_2', x2);
  ELSIF r.uid = 'merged' THEN
   child := gen_random_uuid();
   INSERT INTO customers (id, tenant_id, source) VALUES (child, a, 'manual');
   UPDATE customers SET merged_into_id = child, merged_at = now() WHERE id = cust;
  ELSIF r.uid = 'survivor' THEN
   child := gen_random_uuid();
   INSERT INTO customers (id, tenant_id, source) VALUES (child, a, 'manual');
   INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, channel_account_id)
    VALUES (gen_random_uuid(), a, child, 'zalo_uid', 'survivor_child', x2);
   UPDATE customers SET merged_into_id = cust, merged_at = now() WHERE id = child;
  END IF;
 END LOOP;

 INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id, display_name, alias_name, is_friend, last_synced_at)
  VALUES (gen_random_uuid(), a, x1, 'user', 'contact', '  Contact Name ', NULL, true, now()),
   (gen_random_uuid(), a, x2, 'user', 'elsewhere', 'Other Account Name', NULL, true, now()),
   (gen_random_uuid(), a, x1, 'user', 'named', 'Contact Differs', NULL, true, now()),
   (gen_random_uuid(), a, x1, 'user', 'alias', 'Alias X', 'Alias X', true, now()),
   (gen_random_uuid(), a, x1, 'user', 'noname', '', NULL, true, now());

 PERFORM set_config('s35.a', a::text, true);
 PERFORM set_config('s35.b', b::text, true);
END $setup$;

SELECT :'backfill' \gexec

DO $check$
DECLARE
 a constant uuid := current_setting('s35.a')::uuid; b constant uuid := current_setting('s35.b')::uuid;
 got text; t uuid;
BEGIN
 IF current_setting('app.tenant_id', true) IS DISTINCT FROM a::text THEN
  RAISE EXCEPTION 'backfill did not restore the tenant context: %', current_setting('app.tenant_id', true);
 END IF;
 EXECUTE current_setting('s35.q') INTO got;
 IF got IS DISTINCT FROM 'alias=-,contact=Contact Name,elsewhere=-,elsewhere_2=-,merged=-,named=Kept,'
  || 'nickname=-,noname=-,pair_1=-,pair_2=-,shared=-,single=KH Zalo,spaces=-,survivor=-,survivor_child=-' THEN
  RAISE EXCEPTION 'tenant A identity names are %', got;
 END IF;
 SELECT string_agg(polname, ',') INTO got FROM pg_policy
  WHERE polrelid = 'public.customer_identities'::regclass;
 IF got IS DISTINCT FROM 'tenant_isolation' THEN
  RAISE EXCEPTION 'customer_identities policies after the backfill: %', got;
 END IF;
 FOREACH t IN ARRAY ARRAY[a, b] LOOP
  PERFORM set_config('app.tenant_id', t::text, true);
  SELECT string_agg(id::text || ':' || ctid::text, ',' ORDER BY id) INTO got FROM customer_identities;
  PERFORM set_config('s35.fp_' || CASE t WHEN a THEN 'a' ELSE 'b' END, got, true);
 END LOOP;
 PERFORM set_config('app.tenant_id', b::text, true);
 EXECUTE current_setting('s35.q') INTO got;
 IF got IS DISTINCT FROM 'shared=B Name' THEN RAISE EXCEPTION 'tenant B identity names are %', got; END IF;
 PERFORM set_config('app.tenant_id', a::text, true);
END $check$;

SELECT :'backfill' \gexec

DO $again$
DECLARE
 a constant uuid := current_setting('s35.a')::uuid; b constant uuid := current_setting('s35.b')::uuid;
 got text; t uuid;
BEGIN
 IF current_setting('app.tenant_id', true) IS DISTINCT FROM a::text THEN
  RAISE EXCEPTION 'second run did not restore the tenant context';
 END IF;
 FOREACH t IN ARRAY ARRAY[a, b] LOOP
  PERFORM set_config('app.tenant_id', t::text, true);
  SELECT string_agg(id::text || ':' || ctid::text, ',' ORDER BY id) INTO got FROM customer_identities;
  IF got IS DISTINCT FROM current_setting('s35.fp_' || CASE t WHEN a THEN 'a' ELSE 'b' END) THEN
   RAISE EXCEPTION 'second run rewrote identities';
  END IF;
 END LOOP;
 SELECT string_agg(polname, ',') INTO got FROM pg_policy
  WHERE polrelid = 'public.customer_identities'::regclass;
 IF got IS DISTINCT FROM 'tenant_isolation' THEN
  RAISE EXCEPTION 'customer_identities policies after the second run: %', got;
 END IF;
END $again$;

ROLLBACK;
