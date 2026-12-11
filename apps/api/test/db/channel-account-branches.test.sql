-- S15-02a, migration 0092 (ADR 0003 M1/M2; erd.md §2.5 / §19; CLAUDE.md invariants 1 and 5).
-- Owner-side contract of channel_account_branches, run as spa_migrator and always rolled back:
--   1. catalog (RLS, exact ACLs, constraints, indexes, triggers, INVOKER functions);
--   2. static: the file never replaces a function nor touches plans/subscriptions;
--   3. the AFTER INSERT link trigger; 4-5. the real backfill block replayed from the file
--      (defaults, restored context, idempotence, a moved default kept);
--   6. one default per branch; 7. the guard; 8. removal clears flags and keeps rows;
--   9. extra links leave the gateway list and platform health unchanged; 10. the trial plan;
--   11. FK, PK, RLS and TRUNCATE refusals; 12. FORCE RLS hides A from context B.
-- Runtime coverage as spa_app: isolation/channel-account-branches.test.ts.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set backfill `sed -n '/^DO \$backfill\$/,/^\$backfill\$;/p' apps/api/db/migrations/0092_s15_channel_account_branches.sql`
\set mig `cat apps/api/db/migrations/0092_s15_channel_account_branches.sql`
BEGIN;
SELECT set_config('cab.mig', :'mig', true) IS NOT NULL AS loaded \gset
-- Labels of tenant A's links: <account>@<branch>, '*' when default; $1 = defaults only.
SELECT set_config('cab.q', $q$SELECT coalesce(string_agg(lbl, ',' ORDER BY lbl COLLATE "C"), '') FROM (
 SELECT CASE x.channel_account_id::text WHEN current_setting('cab.x1') THEN 'x1' WHEN current_setting('cab.x2') THEN 'x2'
   WHEN current_setting('cab.x3') THEN 'x3' WHEN current_setting('cab.y') THEN 'y' WHEN current_setting('cab.z1') THEN 'z1' ELSE '?' END
  || '@' || CASE x.branch_id::text WHEN current_setting('cab.a1') THEN 'A1' WHEN current_setting('cab.a2') THEN 'A2'
   WHEN current_setting('cab.a3') THEN 'A3' ELSE '?' END
  || CASE WHEN x.is_default THEN '*' ELSE '' END AS lbl
 FROM public.channel_account_branches x
 WHERE x.tenant_id = current_setting('cab.a')::uuid AND (NOT $1 OR x.is_default)) s$q$, true) IS NOT NULL AS q \gset

DO $setup$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 a1 uuid := gen_random_uuid(); a2 uuid := gen_random_uuid(); a3 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 u uuid := gen_random_uuid(); x1 uuid := gen_random_uuid(); x2 uuid := gen_random_uuid();
 x3 uuid := gen_random_uuid(); y uuid := gen_random_uuid(); z1 uuid := gen_random_uuid(); xb uuid := gen_random_uuid();
 mig constant text := current_setting('cab.mig');
 tbl constant regclass := 'public.channel_account_branches'::regclass;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 got text; n int; actor text; priv text; fn regprocedure; forbidden text;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'channel_account_branches suite must run as spa_migrator'; END IF;
 IF coalesce(mig, '') = '' OR strpos(mig, 'DO $backfill$') = 0 THEN RAISE EXCEPTION 'migration 0092 not loaded'; END IF;

 -- ===== 1. Catalog: table, policy, exact grants.
 SELECT count(*) INTO n FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator';
 IF n <> 1 THEN RAISE EXCEPTION 'links: owner or ENABLE/FORCE RLS differs'; END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
  polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
  INTO got FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION 'links policies are %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) AS grants;
 IF got IS DISTINCT FROM 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT' THEN RAISE EXCEPTION 'links table ACL is %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = tbl) AS grants;
 IF got IS DISTINCT FROM 'is_default:spa_app:UPDATE,updated_at:spa_app:UPDATE' THEN RAISE EXCEPTION 'links column ACL is %', got; END IF;
 SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull::text, ',' ORDER BY attnum) INTO got
  FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'tenant_id:uuid:true,channel_account_id:uuid:true,branch_id:uuid:true,is_default:boolean:true,created_by:uuid:false,created_at:timestamp with time zone:true,updated_at:timestamp with time zone:true' THEN
  RAISE EXCEPTION 'links columns are %', got;
 END IF;
 FOREACH actor IN ARRAY ARRAY['spa_platform','spa_gateway','spa_relay'] LOOP
  FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   IF has_table_privilege(actor, tbl, priv) OR (priv IN ('SELECT','INSERT','UPDATE','REFERENCES')
    AND has_any_column_privilege(actor, tbl, priv)) THEN
    RAISE EXCEPTION 'links: % has %', actor, priv;
   END IF;
  END LOOP;
 END LOOP;
 FOREACH priv IN ARRAY ARRAY['TRUNCATE','REFERENCES','TRIGGER'] LOOP
  IF has_table_privilege('spa_app', tbl, priv) THEN RAISE EXCEPTION 'links: spa_app has %', priv; END IF;
 END LOOP;

 -- Constraints and indexes.
 SELECT string_agg(conname || '=' || pg_get_constraintdef(oid), ';' ORDER BY conname COLLATE "C") INTO got
  FROM pg_constraint WHERE conrelid = tbl;
 IF got IS DISTINCT FROM
  'channel_account_branches_account_fk=FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel_accounts(tenant_id, id);'
  'channel_account_branches_branch_fk=FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id);'
  'channel_account_branches_created_by_fk=FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id);'
  'channel_account_branches_pkey=PRIMARY KEY (tenant_id, channel_account_id, branch_id)' THEN
  RAISE EXCEPTION 'links constraints are %', got;
 END IF;
 SELECT count(*) INTO n FROM pg_index WHERE indrelid = tbl;
 IF n <> 3 THEN RAISE EXCEPTION 'links has % indexes, expected 3', n; END IF;
 got := pg_get_indexdef('public.channel_account_branches_default_key'::regclass);
 IF got NOT LIKE 'CREATE UNIQUE INDEX %' OR got NOT LIKE '%USING btree (tenant_id, branch_id) WHERE is_default' THEN
  RAISE EXCEPTION 'links default index is %', got;
 END IF;
 got := pg_get_indexdef('public.channel_account_branches_branch_idx'::regclass);
 IF got LIKE 'CREATE UNIQUE INDEX %' OR got NOT LIKE '%USING btree (tenant_id, branch_id)' THEN
  RAISE EXCEPTION 'links branch index is %', got;
 END IF;

 -- Triggers: on the links table, and the two new ones on channel_accounts.
 SELECT string_agg(tgname || ':' || tgfoid::regprocedure::text || ':' || tgtype::text, ',' ORDER BY tgname COLLATE "C") INTO got
  FROM pg_trigger WHERE tgrelid = tbl AND NOT tgisinternal AND tgenabled = 'O';
 IF got IS DISTINCT FROM 'default_guard:channel_account_branches_default_guard():23,no_truncate:refuse_truncate():34' THEN
  RAISE EXCEPTION 'links triggers are %', got;
 END IF;
 got := pg_get_triggerdef((SELECT oid FROM pg_trigger WHERE tgrelid = tbl AND tgname = 'default_guard'));
 IF got NOT LIKE '%BEFORE INSERT OR UPDATE OF is_default ON %channel_account_branches FOR EACH ROW WHEN (new.is_default) EXECUTE FUNCTION %' THEN
  RAISE EXCEPTION 'default_guard is %', got;
 END IF;
 SELECT string_agg(tgname || ':' || tgfoid::regprocedure::text || ':' || tgtype::text, ',' ORDER BY tgname COLLATE "C") INTO got
  FROM pg_trigger WHERE tgrelid = 'public.channel_accounts'::regclass AND NOT tgisinternal AND tgenabled = 'O'
   AND tgname IN ('branch_link', 'unset_default');
 IF got IS DISTINCT FROM 'branch_link:channel_account_branches_link():5,unset_default:channel_account_branches_unset_default():17' THEN
  RAISE EXCEPTION 'channel_accounts link triggers are %', got;
 END IF;
 got := pg_get_triggerdef((SELECT oid FROM pg_trigger WHERE tgrelid = 'public.channel_accounts'::regclass AND tgname = 'unset_default'));
 IF got NOT LIKE '%AFTER UPDATE OF lifecycle ON %channel_accounts FOR EACH ROW WHEN %old.lifecycle = ''active''::text%new.lifecycle = ''removed''::text%' THEN
  RAISE EXCEPTION 'unset_default is %', got;
 END IF;

 -- Three trigger functions: INVOKER, owner spa_migrator, fixed search_path, no grantee at all.
 FOREACH fn IN ARRAY ARRAY['public.channel_account_branches_default_guard()'::regprocedure,
  'public.channel_account_branches_link()'::regprocedure, 'public.channel_account_branches_unset_default()'::regprocedure] LOOP
  SELECT count(*) INTO n FROM pg_proc WHERE oid = fn AND NOT prosecdef AND prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
   AND pg_get_userbyid(proowner) = 'spa_migrator' AND prorettype = 'trigger'::regtype
   AND proconfig = ARRAY['search_path=pg_catalog, pg_temp'] AND proacl IS NOT NULL;
  IF n <> 1 THEN RAISE EXCEPTION '%: security, language, owner, config or ACL differs', fn; END IF;
  SELECT string_agg(pg_get_userbyid(x.grantee) || ':' || x.privilege_type, ',') INTO got
   FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = fn AND x.grantee <> p.proowner;
  IF got IS NOT NULL THEN RAISE EXCEPTION '% ACL grants %', fn, got; END IF;
 END LOOP;
 SELECT count(*) INTO n FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'channel_account_branches%';
 IF n <> 3 THEN RAISE EXCEPTION '% channel_account_branches functions, expected 3', n; END IF;

 -- ===== 2. Static: nothing replaced, plans and subscriptions untouched.
 FOREACH forbidden IN ARRAY ARRAY['CREATE OR REPLACE', 'ALTER FUNCTION', 'public.plans', 'public.subscriptions'] LOOP
  IF strpos(mig, forbidden) <> 0 THEN RAISE EXCEPTION 'migration 0092 contains %', forbidden; END IF;
 END LOOP;

 -- ===== Fixtures. Tenant A is routed (tenant_domains), so the backfill visits it.
 PERFORM set_config('cab.a', a::text, true); PERFORM set_config('cab.b', b::text, true);
 PERFORM set_config('cab.a1', a1::text, true); PERFORM set_config('cab.a2', a2::text, true);
 PERFORM set_config('cab.a3', a3::text, true); PERFORM set_config('cab.bb', bb::text, true);
 PERFORM set_config('cab.u', u::text, true); PERFORM set_config('cab.x1', x1::text, true);
 PERFORM set_config('cab.x2', x2::text, true); PERFORM set_config('cab.x3', x3::text, true);
 PERFORM set_config('cab.y', y::text, true); PERFORM set_config('cab.z1', z1::text, true);
 PERFORM set_config('cab.xb', xb::text, true);
 SELECT md5(row_to_json(p)::text) INTO got FROM plans p WHERE p.code = 'trial';
 PERFORM set_config('cab.trial', got, true);

 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b, b, 'Links B', 's-' || replace(b::text, '-', ''));
 INSERT INTO branches (id, tenant_id, name) VALUES (bb, b, 'B1');
 INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES (xb, b, bb, 'zalo_personal');

 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a, a, 'Links A', 's-' || replace(a::text, '-', ''));
 INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
  VALUES (gen_random_uuid(), a, 's-' || replace(a::text, '-', '') || '.test.invalid', true);
 INSERT INTO branches (id, tenant_id, name) VALUES (a1, a, 'A1'), (a2, a, 'A2'), (a3, a, 'A3');
 INSERT INTO users (id, tenant_id, full_name, email) VALUES (u, a, 'Owner', 'cab-owner@spa.vn');

 -- ===== 3. Link trigger: first active account of a branch is its default, then plain links.
 INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by, created_at)
  VALUES (x1, a, a1, 'zalo_personal', u, now() - interval '3 hours');
 SELECT count(*) INTO n FROM channel_account_branches WHERE channel_account_id = x1 AND branch_id = a1 AND is_default AND created_by = u;
 IF n <> 1 THEN RAISE EXCEPTION 'x1 is not the default of A1 created by U'; END IF;
 INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_at) VALUES (x2, a, a1, 'zalo_personal', now() - interval '2 hours');
 INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, lifecycle, desired_state, removed_at, created_at)
  VALUES (y, a, a2, 'zalo_personal', 'removed', 'stopped', now(), now() - interval '1 hour');
 EXECUTE current_setting('cab.q') INTO got USING false;
 IF got IS DISTINCT FROM 'x1@A1*,x2@A1,y@A2' THEN RAISE EXCEPTION 'links after insert are %', got; END IF;

 -- ===== 4. Backfill input: the oldest account of A1 is removed; A3 gets z1; then every link goes.
 INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, lifecycle, desired_state, removed_at, created_at)
  VALUES (x3, a, a1, 'zalo_personal', 'removed', 'stopped', now(), now() - interval '1 day');
 INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES (z1, a, a3, 'zalo_personal');
 DELETE FROM channel_account_branches;
 EXECUTE current_setting('cab.q') INTO got USING false;
 IF got <> '' THEN RAISE EXCEPTION 'A links not deleted: %', got; END IF;
END $setup$;

SELECT :'backfill' \gexec

DO $backfill_check$
DECLARE
 got text;
BEGIN
 IF current_setting('app.tenant_id', true) IS DISTINCT FROM current_setting('cab.a') THEN
  RAISE EXCEPTION 'backfill did not restore the tenant context: %', current_setting('app.tenant_id', true);
 END IF;
 EXECUTE current_setting('cab.q') INTO got USING false;
 IF got IS DISTINCT FROM 'x1@A1*,x2@A1,x3@A1,y@A2,z1@A3*' THEN RAISE EXCEPTION 'backfilled links are %', got; END IF;
 EXECUTE current_setting('cab.q') INTO got USING true;
 IF got IS DISTINCT FROM 'x1@A1*,z1@A3*' THEN RAISE EXCEPTION 'backfilled defaults are %', got; END IF;
 IF EXISTS (SELECT 1 FROM channel_account_branches WHERE channel_account_id = current_setting('cab.x1')::uuid AND created_by IS NOT NULL) THEN
  RAISE EXCEPTION 'backfill must not invent created_by';
 END IF;
 -- 5. Idempotence: fingerprint before a second replay.
 SELECT md5(string_agg(channel_account_id::text || ':' || branch_id::text || ':' || is_default::text, ',' ORDER BY channel_account_id, branch_id))
  INTO got FROM channel_account_branches;
 PERFORM set_config('cab.fp', got, true);
END $backfill_check$;

SELECT :'backfill' \gexec

DO $idempotent$
DECLARE
 got text;
BEGIN
 SELECT md5(string_agg(channel_account_id::text || ':' || branch_id::text || ':' || is_default::text, ',' ORDER BY channel_account_id, branch_id))
  INTO got FROM channel_account_branches;
 IF got IS DISTINCT FROM current_setting('cab.fp') THEN RAISE EXCEPTION 'second backfill changed the links'; END IF;
 -- A default moved by a user survives a replay.
 UPDATE channel_account_branches SET is_default = false, updated_at = now()
  WHERE channel_account_id = current_setting('cab.x1')::uuid AND branch_id = current_setting('cab.a1')::uuid;
 UPDATE channel_account_branches SET is_default = true, updated_at = now()
  WHERE channel_account_id = current_setting('cab.x2')::uuid AND branch_id = current_setting('cab.a1')::uuid;
END $idempotent$;

SELECT :'backfill' \gexec

DO $suite$
DECLARE
 a constant uuid := current_setting('cab.a')::uuid; b constant uuid := current_setting('cab.b')::uuid;
 a1 constant uuid := current_setting('cab.a1')::uuid; a2 constant uuid := current_setting('cab.a2')::uuid;
 a3 constant uuid := current_setting('cab.a3')::uuid; bb constant uuid := current_setting('cab.bb')::uuid;
 x1 constant uuid := current_setting('cab.x1')::uuid; x2 constant uuid := current_setting('cab.x2')::uuid;
 y constant uuid := current_setting('cab.y')::uuid; xb constant uuid := current_setting('cab.xb')::uuid;
 got text; got2 text; health text; n int; cname text;
BEGIN
 EXECUTE current_setting('cab.q') INTO got USING true;
 IF got IS DISTINCT FROM 'x2@A1*,z1@A3*' THEN RAISE EXCEPTION 'replay overrode a moved default: %', got; END IF;

 -- ===== 6. One default per branch; one account may be the default of several branches.
 BEGIN
  UPDATE channel_account_branches SET is_default = true WHERE channel_account_id = x1 AND branch_id = a1;
  RAISE EXCEPTION 'expected unique_violation';
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
  IF cname <> 'channel_account_branches_default_key' THEN RAISE EXCEPTION 'second default hit %', cname; END IF;
 END;
 UPDATE channel_account_branches SET is_default = false, updated_at = now() WHERE channel_account_id = x2 AND branch_id = a1;
 UPDATE channel_account_branches SET is_default = true, updated_at = now() WHERE channel_account_id = x1 AND branch_id = a1;
 INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id, is_default) VALUES (a, x1, a2, true);
 EXECUTE current_setting('cab.q') INTO got USING true;
 IF got IS DISTINCT FROM 'x1@A1*,x1@A2*,z1@A3*' THEN RAISE EXCEPTION 'defaults are %', got; END IF;

 -- ===== 7. Guard: only an active account can be a default.
 BEGIN
  UPDATE channel_account_branches SET is_default = true WHERE channel_account_id = y AND branch_id = a2;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS got2 = MESSAGE_TEXT;
  IF got2 <> 'CHANNEL_DEFAULT_NOT_ACTIVE' THEN RAISE EXCEPTION 'guard raised %', got2; END IF;
 END;
 BEGIN
  INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id, is_default) VALUES (a, y, a3, true);
  RAISE EXCEPTION 'expected check_violation on insert';
 EXCEPTION WHEN check_violation THEN NULL;
 END;

 -- ===== 9. One session: extra links change neither the gateway list nor platform health.
 DELETE FROM channel_account_branches WHERE channel_account_id = x1 AND branch_id = a2;
 PERFORM public.channel_health_sync(x1);
 SELECT row_to_json(h)::jsonb - 'synced_at' INTO health FROM platform_channel_health h WHERE h.channel_account_id = x1;
 IF health IS NULL THEN RAISE EXCEPTION 'x1 has no platform health row'; END IF;
 PERFORM set_config('app.tenant_id', '', true);
 SELECT string_agg(g.channel_account_id::text || ':' || g.desired_state, ',' ORDER BY g.channel_account_id) INTO got
  FROM public.gateway_list_channel_accounts() g WHERE g.tenant_id = a;
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id) VALUES (a, x1, a2), (a, x1, a3);
 SELECT count(*) INTO n FROM channel_account_branches WHERE channel_account_id = x1;
 IF n <> 3 THEN RAISE EXCEPTION 'x1 has % links, expected 3', n; END IF;
 PERFORM public.channel_health_sync(x1);
 SELECT row_to_json(h)::jsonb - 'synced_at' INTO got2 FROM platform_channel_health h WHERE h.channel_account_id = x1;
 IF got2 IS DISTINCT FROM health THEN RAISE EXCEPTION 'platform health changed: % -> %', health, got2; END IF;
 SELECT count(*) INTO n FROM platform_channel_health WHERE channel_account_id = x1;
 IF n <> 1 THEN RAISE EXCEPTION 'x1 has % health rows', n; END IF;
 PERFORM set_config('app.tenant_id', '', true);
 SELECT string_agg(g.channel_account_id::text || ':' || g.desired_state, ',' ORDER BY g.channel_account_id) INTO got2
  FROM public.gateway_list_channel_accounts() g WHERE g.tenant_id = a;
 SELECT count(*) INTO n FROM public.gateway_list_channel_accounts() g WHERE g.channel_account_id = x1;
 PERFORM set_config('app.tenant_id', a::text, true);
 IF got2 IS DISTINCT FROM got THEN RAISE EXCEPTION 'gateway list changed: % -> %', got, got2; END IF;
 IF n <> 1 THEN RAISE EXCEPTION 'gateway lists x1 % times', n; END IF;

 -- ===== 8. Removal clears this account's default flags and keeps every row.
 UPDATE channel_account_branches SET is_default = false, updated_at = now() WHERE channel_account_id = x1 AND branch_id = a1;
 UPDATE channel_account_branches SET is_default = true, updated_at = now() WHERE channel_account_id = x2 AND branch_id = a1;
 UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped', removed_at = now() WHERE id = x2;
 SELECT count(*) INTO n FROM channel_account_branches WHERE channel_account_id = x2 AND branch_id = a1 AND NOT is_default;
 IF n <> 1 THEN RAISE EXCEPTION 'removed x2 link was dropped or is still default'; END IF;
 EXECUTE current_setting('cab.q') INTO got USING true;
 IF got IS DISTINCT FROM 'z1@A3*' THEN RAISE EXCEPTION 'defaults after removal are %', got; END IF;
 SELECT count(*) INTO n FROM channel_account_branches;
 IF n <> 7 THEN RAISE EXCEPTION 'A has % links after removal, expected 7', n; END IF;

 -- ===== 10. The trial plan is untouched.
 SELECT md5(row_to_json(p)::text) INTO got FROM plans p WHERE p.code = 'trial';
 IF got IS DISTINCT FROM current_setting('cab.trial') THEN RAISE EXCEPTION 'the trial plan changed'; END IF;
 SELECT max_branches INTO n FROM plans WHERE code = 'trial';
 IF n IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'trial max_branches is %', n; END IF;

 -- ===== 11. Errors: cross-tenant FK, duplicate PK, foreign tenant id, TRUNCATE.
 BEGIN
  INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id) VALUES (a, xb, a1);
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id) VALUES (a, x1, a1);
  RAISE EXCEPTION 'expected unique_violation';
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
  IF cname <> 'channel_account_branches_pkey' THEN RAISE EXCEPTION 'duplicate hit %', cname; END IF;
 END;
 BEGIN
  INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id) VALUES (b, xb, bb);
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  TRUNCATE channel_account_branches;
  RAISE EXCEPTION 'expected insufficient_privilege on TRUNCATE';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;

 -- ===== 12. FORCE RLS: context B sees none of A's links.
 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO n FROM channel_account_branches WHERE tenant_id = a;
 IF n <> 0 THEN RAISE EXCEPTION 'context B sees % A links', n; END IF;
 SELECT count(*) INTO n FROM channel_account_branches WHERE channel_account_id = xb AND branch_id = bb AND is_default;
 IF n <> 1 THEN RAISE EXCEPTION 'B link missing in context B'; END IF;
END $suite$;
ROLLBACK;
