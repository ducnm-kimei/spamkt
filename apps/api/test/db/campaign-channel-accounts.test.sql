-- S15-08a, migration 0097 (ADR 0003 M3/M11; erd.md §2.5 / §16 / §19; CLAUDE.md invariants 1 and 6).
-- Owner-side contract of campaign_channel_accounts, run as spa_migrator and always rolled back:
--   1. catalog (RLS, exact ACLs: spa_app SELECT + INSERT only, constraints, indexes, triggers, the
--      INVOKER trigger function, the swapped campaigns / campaign_recipients FKs);
--   2. static: nothing replaced, no ALTER TYPE, no INDEX CONCURRENTLY, no RLS bypass;
--   3. the AFTER INSERT link_primary_account trigger; a primary account of another branch;
--   4-5. the real backfill block replayed from the file (restored context, idempotence, a tenant
--      with no tenant_domains and no platform_channel_health row whose recipient then passes the
--      re-added campaign_recipients_campaign_account_fk, no enumeration policy left behind);
--   6. recipients: secondary account in the set accepted, account outside the set refused;
--   7. FK, PK, RLS and TRUNCATE refusals; 8. FORCE RLS hides A from context B.
-- Runtime coverage as spa_app (UPDATE/DELETE 42501, cross-tenant): isolation/campaign-channel-accounts.test.ts.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set backfill `sed -n '/^DO \$backfill\$/,/^\$backfill\$;/p' apps/api/db/migrations/0097_s15_campaign_channel_accounts.sql`
\set mig `cat apps/api/db/migrations/0097_s15_campaign_channel_accounts.sql`
\set setfk `sed -n '/^ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_campaign_account_fk"/p' apps/api/db/migrations/0097_s15_campaign_channel_accounts.sql`
BEGIN;
SELECT set_config('cca.mig', :'mig', true) IS NOT NULL AS loaded \gset
-- Labels of tenant A's set rows: <campaign>:<account>, sorted.
SELECT set_config('cca.q', $q$SELECT coalesce(string_agg(lbl, ',' ORDER BY lbl COLLATE "C"), '') FROM (
 SELECT CASE s.campaign_id::text WHEN current_setting('cca.c1') THEN 'c1' WHEN current_setting('cca.c2') THEN 'c2' ELSE '?' END
  || ':' || CASE s.channel_account_id::text WHEN current_setting('cca.x1') THEN 'x1' WHEN current_setting('cca.x2') THEN 'x2'
   WHEN current_setting('cca.x3') THEN 'x3' ELSE '?' END AS lbl
 FROM public.campaign_channel_accounts s
 WHERE s.tenant_id = current_setting('cca.a')::uuid) t$q$, true) IS NOT NULL AS q \gset

DO $setup$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 a1 uuid := gen_random_uuid(); a2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 u uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 x1 uuid := gen_random_uuid(); x2 uuid := gen_random_uuid(); x3 uuid := gen_random_uuid(); xb uuid := gen_random_uuid();
 sa uuid := gen_random_uuid(); sb uuid := gen_random_uuid();
 c1 uuid := gen_random_uuid(); c2 uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 k1 uuid := gen_random_uuid(); k2 uuid := gen_random_uuid();
 mig constant text := current_setting('cca.mig');
 tbl constant regclass := 'public.campaign_channel_accounts'::regclass;
 fn constant regprocedure := 'public.campaigns_link_primary_account()'::regprocedure;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 got text; n int; actor text; priv text; forbidden text; r record;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'campaign_channel_accounts suite must run as spa_migrator'; END IF;
 IF coalesce(mig, '') = '' OR strpos(mig, 'DO $backfill$') = 0 THEN RAISE EXCEPTION 'migration 0097 not loaded'; END IF;

 -- ===== 1. Catalog: table, policy, exact grants (immutable set: no UPDATE, no DELETE).
 SELECT count(*) INTO n FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator';
 IF n <> 1 THEN RAISE EXCEPTION 'set: owner or ENABLE/FORCE RLS differs'; END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
  polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
  INTO got FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION 'set policies are %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) AS grants;
 IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN RAISE EXCEPTION 'set table ACL is %', got; END IF;
 SELECT count(*) INTO n FROM pg_attribute col WHERE col.attrelid = tbl AND col.attacl IS NOT NULL;
 IF n <> 0 THEN RAISE EXCEPTION 'set has % column ACLs, expected none', n; END IF;
 SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull::text, ',' ORDER BY attnum) INTO got
  FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'tenant_id:uuid:true,campaign_id:uuid:true,channel_account_id:uuid:true,created_at:timestamp with time zone:true,updated_at:timestamp with time zone:true' THEN
  RAISE EXCEPTION 'set columns are %', got;
 END IF;
 FOREACH actor IN ARRAY ARRAY['spa_platform','spa_gateway','spa_relay'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   IF has_table_privilege(actor, tbl, priv) OR (priv IN ('SELECT','INSERT','UPDATE','REFERENCES')
    AND has_any_column_privilege(actor, tbl, priv)) THEN
    RAISE EXCEPTION 'set: % has %', actor, priv;
   END IF;
  END LOOP;
 END LOOP;
 FOREACH priv IN ARRAY ARRAY['UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
  IF has_table_privilege('spa_app', tbl, priv) OR (priv IN ('UPDATE','REFERENCES')
   AND has_any_column_privilege('spa_app', tbl, priv)) THEN
   RAISE EXCEPTION 'set: spa_app has %', priv;
  END IF;
 END LOOP;

 -- Constraints and indexes of the set.
 SELECT string_agg(conname || '=' || pg_get_constraintdef(oid), ';' ORDER BY conname COLLATE "C") INTO got
  FROM pg_constraint WHERE conrelid = tbl;
 IF got IS DISTINCT FROM
  'campaign_channel_accounts_account_fk=FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel_accounts(tenant_id, id);'
  'campaign_channel_accounts_campaign_fk=FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaigns(tenant_id, id);'
  'campaign_channel_accounts_pkey=PRIMARY KEY (tenant_id, campaign_id, channel_account_id)' THEN
  RAISE EXCEPTION 'set constraints are %', got;
 END IF;
 SELECT count(*) INTO n FROM pg_index WHERE indrelid = tbl;
 IF n <> 2 THEN RAISE EXCEPTION 'set has % indexes, expected 2', n; END IF;
 got := pg_get_indexdef('public.campaign_channel_accounts_account_idx'::regclass);
 IF got LIKE 'CREATE UNIQUE INDEX %' OR got NOT LIKE '%USING btree (tenant_id, channel_account_id)' THEN
  RAISE EXCEPTION 'set account index is %', got;
 END IF;

 -- The swapped FKs on campaigns and campaign_recipients; the old 3-column key stays.
 FOR r IN SELECT * FROM (VALUES
  ('public.campaigns'::regclass, 'campaigns_channel_account_fk',
   'FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel_accounts(tenant_id, id) ON DELETE RESTRICT'),
  ('public.campaigns'::regclass, 'campaigns_tenant_id_id_channel_account_id_key', 'UNIQUE (tenant_id, id, channel_account_id)'),
  ('public.campaign_recipients'::regclass, 'campaign_recipients_campaign_fk',
   'FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaigns(tenant_id, id)'),
  ('public.campaign_recipients'::regclass, 'campaign_recipients_campaign_account_fk',
   'FOREIGN KEY (tenant_id, campaign_id, channel_account_id) REFERENCES campaign_channel_accounts(tenant_id, campaign_id, channel_account_id)')
 ) AS v(rel, name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint WHERE conrelid = r.rel AND conname = r.name AND convalidated;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;

 -- Triggers: no_truncate on the set; link_primary_account on campaigns.
 SELECT string_agg(tgname || ':' || tgfoid::regprocedure::text || ':' || tgtype::text, ',' ORDER BY tgname COLLATE "C") INTO got
  FROM pg_trigger WHERE tgrelid = tbl AND NOT tgisinternal AND tgenabled = 'O';
 IF got IS DISTINCT FROM 'no_truncate:refuse_truncate():34' THEN RAISE EXCEPTION 'set triggers are %', got; END IF;
 SELECT string_agg(tgname || ':' || tgfoid::regprocedure::text || ':' || tgtype::text, ',') INTO got
  FROM pg_trigger WHERE tgrelid = 'public.campaigns'::regclass AND NOT tgisinternal AND tgenabled = 'O'
   AND tgname = 'link_primary_account';
 IF got IS DISTINCT FROM 'link_primary_account:campaigns_link_primary_account():5' THEN
  RAISE EXCEPTION 'campaigns link trigger is %', got;
 END IF;
 SELECT count(*) INTO n FROM pg_proc WHERE oid = fn AND NOT prosecdef AND prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
  AND pg_get_userbyid(proowner) = 'spa_migrator' AND prorettype = 'trigger'::regtype
  AND proconfig = ARRAY['search_path=pg_catalog, pg_temp'] AND proacl IS NOT NULL;
 IF n <> 1 THEN RAISE EXCEPTION '%: security, language, owner, config or ACL differs', fn; END IF;
 SELECT string_agg(pg_get_userbyid(x.grantee) || ':' || x.privilege_type, ',') INTO got
  FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = fn AND x.grantee <> p.proowner;
 IF got IS NOT NULL THEN RAISE EXCEPTION '% ACL grants %', fn, got; END IF;

 -- ===== 2. Static: nothing replaced, no enum ADD VALUE, no RLS bypass.
 FOREACH forbidden IN ARRAY ARRAY['CREATE OR REPLACE', 'ALTER FUNCTION', 'ALTER TYPE', 'INDEX CONCURRENTLY',
  'DISABLE ROW LEVEL SECURITY', 'NO FORCE ROW LEVEL SECURITY', 'SET row_security', 'BYPASSRLS'] LOOP
  IF strpos(mig, forbidden) <> 0 THEN RAISE EXCEPTION 'migration 0097 contains %', forbidden; END IF;
 END LOOP;

 -- ===== Fixtures. Tenant A is routed (tenant_domains); tenant B has no tenant_domains row and
 -- no platform_channel_health row (account inserted by SQL), as createTestTenant tenants.
 PERFORM set_config('cca.a', a::text, true); PERFORM set_config('cca.b', b::text, true);
 PERFORM set_config('cca.a1', a1::text, true); PERFORM set_config('cca.a2', a2::text, true);
 PERFORM set_config('cca.x1', x1::text, true); PERFORM set_config('cca.x2', x2::text, true);
 PERFORM set_config('cca.x3', x3::text, true); PERFORM set_config('cca.xb', xb::text, true);
 PERFORM set_config('cca.c1', c1::text, true); PERFORM set_config('cca.c2', c2::text, true);
 PERFORM set_config('cca.cb', cb::text, true); PERFORM set_config('cca.k1', k1::text, true);
 PERFORM set_config('cca.k2', k2::text, true);

 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'Set B', 's-' || replace(b::text, '-', ''));
 INSERT INTO branches (id, tenant_id, name) VALUES (bb, b, 'B1');
 INSERT INTO users (id, tenant_id, full_name, email) VALUES (ub, b, 'Marketer B', 'cca-b@spa.vn');
 INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES (xb, b, bb, 'zalo_personal');
 INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by) VALUES (sb, b, bb, 'VIP', '{}', 1, ub);
 INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
  VALUES (cb, b, bb, xb, 'Campaign B', sb, 'Hello', ub);

 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'Set A', 's-' || replace(a::text, '-', ''));
 INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
  VALUES (gen_random_uuid(), a, 's-' || replace(a::text, '-', '') || '.test.invalid', true);
 INSERT INTO branches (id, tenant_id, name) VALUES (a1, a, 'A1'), (a2, a, 'A2');
 INSERT INTO users (id, tenant_id, full_name, email) VALUES (u, a, 'Marketer', 'cca-a@spa.vn');
 INSERT INTO channel_accounts (id, tenant_id, branch_id, kind)
  VALUES (x1, a, a1, 'zalo_personal'), (x2, a, a2, 'zalo_personal'), (x3, a, a1, 'zalo_personal');
 INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by) VALUES (sa, a, a1, 'VIP', '{}', 1, u);
 INSERT INTO customers (id, tenant_id, primary_branch_id, source) VALUES (k1, a, a1, 'zalo'), (k2, a, a1, 'zalo');

 -- ===== 3. Trigger: the primary account joins the set. c2's primary account x2 was created by
 -- branch A2 while c2 belongs to A1: accepted since 0097 (the FK no longer pins the branch).
 INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
  VALUES (c1, a, a1, x1, 'Campaign 1', sa, 'Hello', u);
 EXECUTE current_setting('cca.q') INTO got;
 IF got IS DISTINCT FROM 'c1:x1' THEN RAISE EXCEPTION 'set after campaign insert is %', got; END IF;
 INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
  VALUES (c2, a, a1, x2, 'Campaign 2', sa, 'Hello', u);
 EXECUTE current_setting('cca.q') INTO got;
 IF got IS DISTINCT FROM 'c1:x1,c2:x2' THEN RAISE EXCEPTION 'set after second campaign is %', got; END IF;

 -- ===== 4. Backfill input: tenant A's set is emptied (owner), as before the migration.
 DELETE FROM campaign_channel_accounts;
 EXECUTE current_setting('cca.q') INTO got;
 IF got <> '' THEN RAISE EXCEPTION 'A set not deleted: %', got; END IF;
END $setup$;

-- Tenant B as before the migration: a recipient on its campaign and no set row. The recipient FK
-- to the set is dropped here (rolled back) and re-added from the file after the backfill.
DO $setup_b$
DECLARE
 b constant uuid := current_setting('cca.b')::uuid; bb uuid;
 cb constant uuid := current_setting('cca.cb')::uuid; xb constant uuid := current_setting('cca.xb')::uuid;
 kb uuid := gen_random_uuid(); n int;
BEGIN
 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO n FROM tenant_domains WHERE tenant_id = b;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B must have no tenant_domains row'; END IF;
 SELECT count(*) INTO n FROM platform_channel_health WHERE account_tenant_id = b;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B must have no platform_channel_health row'; END IF;
 ALTER TABLE campaign_recipients DROP CONSTRAINT campaign_recipients_campaign_account_fk;
 DELETE FROM campaign_channel_accounts;
 SELECT count(*) INTO n FROM campaign_channel_accounts WHERE tenant_id = b;
 IF n <> 0 THEN RAISE EXCEPTION 'B set not deleted'; END IF;
 SELECT branch_id INTO bb FROM campaigns WHERE id = cb;
 INSERT INTO customers (id, tenant_id, primary_branch_id, source) VALUES (kb, b, bb, 'zalo');
 INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id, status, reason_code, decided_at)
  VALUES (gen_random_uuid(), b, cb, xb, kb, 'skipped', 'no_thread', now());
 PERFORM set_config('app.tenant_id', current_setting('cca.a'), true);
END $setup_b$;

SELECT :'backfill' \gexec

DO $backfill_check$
DECLARE
 got text; n int;
BEGIN
 IF current_setting('app.tenant_id', true) IS DISTINCT FROM current_setting('cca.a') THEN
  RAISE EXCEPTION 'backfill did not restore the tenant context: %', current_setting('app.tenant_id', true);
 END IF;
 EXECUTE current_setting('cca.q') INTO got;
 IF got IS DISTINCT FROM 'c1:x1,c2:x2' THEN RAISE EXCEPTION 'backfilled set is %', got; END IF;
 -- Tenant B (no route, no health row) is enumerated from campaigns and gets its primary account.
 PERFORM set_config('app.tenant_id', current_setting('cca.b'), true);
 SELECT count(*) INTO n FROM campaign_channel_accounts
  WHERE campaign_id = current_setting('cca.cb')::uuid AND channel_account_id = current_setting('cca.xb')::uuid;
 IF n <> 1 THEN RAISE EXCEPTION 'backfill skipped the unrouted tenant B'; END IF;
 PERFORM set_config('app.tenant_id', current_setting('cca.a'), true);
 SELECT count(*) INTO n FROM pg_policy WHERE polrelid = 'public.campaigns'::regclass AND polname = 's15_08a_backfill_enumerate';
 IF n <> 0 THEN RAISE EXCEPTION 'backfill left its enumeration policy on campaigns'; END IF;
 -- 5. Idempotence: row count and fingerprint before a second replay.
 SELECT count(*) INTO n FROM campaign_channel_accounts;
 PERFORM set_config('cca.n', n::text, true);
 SELECT md5(string_agg(campaign_id::text || ':' || channel_account_id::text, ',' ORDER BY campaign_id, channel_account_id))
  INTO got FROM campaign_channel_accounts;
 PERFORM set_config('cca.fp', got, true);
END $backfill_check$;

-- The recipient FK to the set validates again over B's pre-existing recipient (as in the file).
REVOKE SELECT ON TABLE "campaign_recipients" FROM spa_migrator;
SELECT :'setfk' \gexec
GRANT SELECT ON TABLE "campaign_recipients" TO spa_migrator;

SELECT :'backfill' \gexec

DO $suite$
DECLARE
 a constant uuid := current_setting('cca.a')::uuid; b constant uuid := current_setting('cca.b')::uuid;
 x1 constant uuid := current_setting('cca.x1')::uuid; x2 constant uuid := current_setting('cca.x2')::uuid;
 x3 constant uuid := current_setting('cca.x3')::uuid; xb constant uuid := current_setting('cca.xb')::uuid;
 c1 constant uuid := current_setting('cca.c1')::uuid; cb constant uuid := current_setting('cca.cb')::uuid;
 k1 constant uuid := current_setting('cca.k1')::uuid; k2 constant uuid := current_setting('cca.k2')::uuid;
 got text; n int; cname text; r record;
BEGIN
 SELECT count(*) INTO n FROM campaign_channel_accounts;
 IF n::text IS DISTINCT FROM current_setting('cca.n') THEN RAISE EXCEPTION 'second backfill changed the row count: %', n; END IF;
 SELECT md5(string_agg(campaign_id::text || ':' || channel_account_id::text, ',' ORDER BY campaign_id, channel_account_id))
  INTO got FROM campaign_channel_accounts;
 IF got IS DISTINCT FROM current_setting('cca.fp') THEN RAISE EXCEPTION 'second backfill changed the set'; END IF;

 -- ===== 6. Recipients: a secondary account in the set is accepted; an active account of the
 -- tenant outside the set is refused by the new FK.
 INSERT INTO campaign_channel_accounts (tenant_id, campaign_id, channel_account_id) VALUES (a, c1, x2);
 EXECUTE current_setting('cca.q') INTO got;
 IF got IS DISTINCT FROM 'c1:x1,c1:x2,c2:x2' THEN RAISE EXCEPTION 'set with a secondary account is %', got; END IF;
 INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id, status, reason_code, decided_at)
  VALUES (gen_random_uuid(), a, c1, x2, k1, 'skipped', 'no_thread', now());
 SELECT count(*) INTO n FROM campaign_recipients WHERE campaign_id = c1 AND channel_account_id = x2;
 IF n <> 1 THEN RAISE EXCEPTION 'recipient on the secondary account missing'; END IF;
 BEGIN
  INSERT INTO campaign_recipients (id, tenant_id, campaign_id, channel_account_id, customer_id, status, reason_code, decided_at)
   VALUES (gen_random_uuid(), a, c1, x3, k2, 'skipped', 'no_thread', now());
  RAISE EXCEPTION 'expected foreign_key_violation for an account outside the set';
 EXCEPTION WHEN foreign_key_violation THEN
  GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
  IF cname IS DISTINCT FROM 'campaign_recipients_campaign_account_fk' THEN RAISE EXCEPTION 'outside the set hit %', cname; END IF;
 END;

 -- ===== 7. Errors: cross-tenant FKs, duplicate PK, foreign tenant id, TRUNCATE.
 FOR r IN SELECT * FROM (VALUES
  (c1, xb, 'campaign_channel_accounts_account_fk'),
  (c1, gen_random_uuid(), 'campaign_channel_accounts_account_fk'),
  (cb, x1, 'campaign_channel_accounts_campaign_fk')
 ) AS v(campaign, account, name) LOOP
  BEGIN
   INSERT INTO campaign_channel_accounts (tenant_id, campaign_id, channel_account_id) VALUES (a, r.campaign, r.account);
   RAISE EXCEPTION 'expected foreign_key_violation %', r.name;
  EXCEPTION WHEN foreign_key_violation THEN
   GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
   IF cname IS DISTINCT FROM r.name THEN RAISE EXCEPTION 'expected %, got %', r.name, cname; END IF;
  END;
 END LOOP;
 BEGIN
  INSERT INTO campaign_channel_accounts (tenant_id, campaign_id, channel_account_id) VALUES (a, c1, x1);
  RAISE EXCEPTION 'expected unique_violation';
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
  IF cname <> 'campaign_channel_accounts_pkey' THEN RAISE EXCEPTION 'duplicate hit %', cname; END IF;
 END;
 BEGIN
  INSERT INTO campaign_channel_accounts (tenant_id, campaign_id, channel_account_id) VALUES (b, cb, xb);
  RAISE EXCEPTION 'expected insufficient_privilege (RLS WITH CHECK)';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  -- Include the referencing table so the FK check reaches the TRUNCATE guard (42501).
  TRUNCATE campaign_channel_accounts, campaign_recipients;
  RAISE EXCEPTION 'expected insufficient_privilege on TRUNCATE';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;

 -- ===== 8. FORCE RLS: context B sees none of A's set, and its own primary account.
 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO n FROM campaign_channel_accounts WHERE tenant_id = a;
 IF n <> 0 THEN RAISE EXCEPTION 'context B sees % A set rows', n; END IF;
 SELECT count(*) INTO n FROM campaign_channel_accounts WHERE campaign_id = cb AND channel_account_id = xb;
 IF n <> 1 THEN RAISE EXCEPTION 'B primary account missing in context B'; END IF;
END $suite$;
ROLLBACK;
