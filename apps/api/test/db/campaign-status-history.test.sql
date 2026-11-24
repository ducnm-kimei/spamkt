-- S6-03b: owner-side catalog, constraints, tenant isolation and append-only guard of
-- campaign_status_history (migration 0068). Runtime role probes (spa_app, spa_platform,
-- spa_gateway, spa_relay) live in migration.test.ts. Run as spa_migrator and always roll back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 tbl constant regclass := 'public.campaign_status_history'::regclass;
 tenant uuid := gen_random_uuid(); other uuid := gen_random_uuid();
 branch uuid := gen_random_uuid(); other_branch uuid := gen_random_uuid();
 marketer uuid := gen_random_uuid(); other_user uuid := gen_random_uuid();
 account uuid := gen_random_uuid(); other_account uuid := gen_random_uuid();
 segment uuid := gen_random_uuid(); other_segment uuid := gen_random_uuid();
 campaign uuid := gen_random_uuid(); other_campaign uuid := gen_random_uuid();
 first_id uuid := gen_random_uuid(); second_id uuid := gen_random_uuid();
 r record; got text;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Catalog: owner, ENABLE + FORCE RLS, the one tenant policy, table and column ACL.
 IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
  AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
  RAISE EXCEPTION 'campaign_status_history: owner or ENABLE/FORCE RLS differs';
 END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
  polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
  INTO got FROM pg_policy WHERE polrelid = tbl;
 IF got IS DISTINCT FROM 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
  RAISE EXCEPTION 'campaign_status_history: policies are %', got;
 END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) AS acl;
 IF got IS DISTINCT FROM 'spa_app:SELECT' THEN RAISE EXCEPTION 'campaign_status_history: table ACL is %', got; END IF;
 SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
  FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
   || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
   FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = tbl) AS acl;
 IF got IS DISTINCT FROM 'actor_user_id:spa_app:INSERT,campaign_id:spa_app:INSERT,from_status:spa_app:INSERT,id:spa_app:INSERT,reason_code:spa_app:INSERT,tenant_id:spa_app:INSERT,to_status:spa_app:INSERT' THEN
  RAISE EXCEPTION 'campaign_status_history: column ACL is %', got;
 END IF;

 -- Columns: exactly the erd.md set, no updated_at, branch_id or free-text reason.
 SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull::text, ',' ORDER BY attnum)
  INTO got FROM pg_attribute WHERE attrelid = tbl AND attnum > 0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'id:uuid:true,tenant_id:uuid:true,campaign_id:uuid:true,from_status:text:false,to_status:text:true,actor_user_id:uuid:false,reason_code:text:false,created_at:timestamp with time zone:true' THEN
  RAISE EXCEPTION 'campaign_status_history: columns are %', got;
 END IF;
 IF pg_get_expr((SELECT adbin FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
   WHERE d.adrelid = tbl AND a.attname = 'created_at'), tbl) IS DISTINCT FROM 'clock_timestamp()' THEN
  RAISE EXCEPTION 'campaign_status_history: created_at default differs';
 END IF;

 FOR r IN SELECT * FROM (VALUES
  ('campaign_status_history_pkey', 'PRIMARY KEY (id)'),
  ('campaign_status_history_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('campaign_status_history_campaign_fk', 'FOREIGN KEY (tenant_id, campaign_id) REFERENCES campaigns(tenant_id, id)'),
  ('campaign_status_history_actor_fk', 'FOREIGN KEY (tenant_id, actor_user_id) REFERENCES users(tenant_id, id)'),
  ('campaign_status_history_from_status', 'CHECK ((from_status = ANY (ARRAY[''draft''::text, ''pending_approval''::text, ''scheduled''::text, ''running''::text, ''paused''::text, ''auto_paused''::text, ''completed''::text, ''cancelled''::text, ''rejected''::text])))'),
  ('campaign_status_history_to_status', 'CHECK ((to_status = ANY (ARRAY[''draft''::text, ''pending_approval''::text, ''scheduled''::text, ''running''::text, ''paused''::text, ''auto_paused''::text, ''completed''::text, ''cancelled''::text, ''rejected''::text])))'),
  ('campaign_status_history_reason_code_format', 'CHECK ((reason_code ~ ''^[a-z][a-z0-9_]{0,39}$''::text))')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint WHERE conrelid = tbl AND conname = r.name;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 IF (SELECT count(*) FROM pg_constraint WHERE conrelid = tbl) <> 7 THEN
  RAISE EXCEPTION 'campaign_status_history: unexpected constraint count';
 END IF;

 IF (SELECT count(*) FROM pg_index WHERE indrelid = tbl) <> 4 THEN
  RAISE EXCEPTION 'campaign_status_history: expected two key indexes and two lookup indexes';
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('campaign_status_history_campaign_idx', 'CREATE INDEX campaign_status_history_campaign_idx ON public.campaign_status_history USING btree (tenant_id, campaign_id, created_at, id)'),
  ('campaign_status_history_actor_idx', 'CREATE INDEX campaign_status_history_actor_idx ON public.campaign_status_history USING btree (tenant_id, actor_user_id) WHERE (actor_user_id IS NOT NULL)')
 ) AS v(name, def) LOOP
  SELECT pg_get_indexdef(c.oid) INTO got FROM pg_class c WHERE c.relname = r.name AND c.relnamespace = 'public'::regnamespace;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: index is %', r.name, got; END IF;
 END LOOP;

 -- Triggers: append_only (row, UPDATE/DELETE) and no_truncate (statement).
 SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") INTO got
  FROM pg_trigger WHERE tgrelid = tbl AND NOT tgisinternal AND tgenabled = 'O';
 IF got IS DISTINCT FROM 'append_only,no_truncate' THEN
  RAISE EXCEPTION 'campaign_status_history: triggers are %', got;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = tbl AND t.tgname = 'append_only'
  AND pg_get_triggerdef(t.oid) LIKE 'CREATE TRIGGER append_only BEFORE DELETE OR UPDATE ON public.campaign_status_history FOR EACH ROW EXECUTE FUNCTION %refuse_update_delete()') THEN
  RAISE EXCEPTION 'campaign_status_history: append_only definition differs';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = tbl AND t.tgname = 'no_truncate'
  AND pg_get_triggerdef(t.oid) LIKE 'CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.campaign_status_history FOR EACH STATEMENT EXECUTE FUNCTION %refuse_truncate()') THEN
  RAISE EXCEPTION 'campaign_status_history: no_truncate definition differs';
 END IF;

 -- Fixture: two tenants (owner is still subject to FORCE RLS: set the tenant each time).
 PERFORM set_config('app.tenant_id', other::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (other,other,'Other','s-' || replace(other::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (other_branch,other,'Other branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (other_user,other,'Other','other-marketer@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (other_account,other,other_branch,'zalo_personal');
 INSERT INTO segments (id,tenant_id,branch_id,name,filter,filter_version,created_by)
  VALUES (other_segment,other,other_branch,'VIP','{}',1,other_user);
 INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,segment_id,template,created_by)
  VALUES (other_campaign,other,other_branch,other_account,'Other',other_segment,'Hi',other_user);
 INSERT INTO campaign_status_history (id,tenant_id,campaign_id,from_status,to_status)
  VALUES (gen_random_uuid(),other,other_campaign,NULL,'draft');

 PERFORM set_config('app.tenant_id', tenant::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (tenant,tenant,'Test','s-' || replace(tenant::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (branch,tenant,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (marketer,tenant,'Marketer','marketer@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (account,tenant,branch,'zalo_personal');
 INSERT INTO segments (id,tenant_id,branch_id,name,filter,filter_version,created_by)
  VALUES (segment,tenant,branch,'VIP','{}',1,marketer);
 INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,segment_id,template,created_by)
  VALUES (campaign,tenant,branch,account,'Campaign',segment,'Hello',marketer);

 -- Empty history for a campaign reads as no rows.
 IF EXISTS (SELECT 1 FROM campaign_status_history WHERE campaign_id = campaign) THEN
  RAISE EXCEPTION 'campaign_status_history: expected no rows yet';
 END IF;

 -- Creation row (system actor), then a user transition: ordered by (created_at, id).
 INSERT INTO campaign_status_history (id,tenant_id,campaign_id,from_status,to_status)
  VALUES (first_id,tenant,campaign,NULL,'draft');
 INSERT INTO campaign_status_history (id,tenant_id,campaign_id,from_status,to_status,actor_user_id,reason_code)
  VALUES (second_id,tenant,campaign,'draft','pending_approval',marketer,'edited');
 SELECT string_agg(id::text || ':' || coalesce(from_status,'-') || '>' || to_status, ',' ORDER BY created_at, id) INTO got
  FROM campaign_status_history WHERE campaign_id = campaign;
 IF got IS DISTINCT FROM first_id::text || ':->draft,' || second_id::text || ':draft>pending_approval' THEN
  RAISE EXCEPTION 'campaign_status_history: ordered rows are %', got;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM campaign_status_history WHERE id = first_id AND actor_user_id IS NULL
  AND reason_code IS NULL AND created_at IS NOT NULL) THEN
  RAISE EXCEPTION 'campaign_status_history: creation row differs';
 END IF;

 -- RLS: tenant only sees its own rows, never the other tenant's.
 IF (SELECT count(*) FROM campaign_status_history) <> 2
  OR EXISTS (SELECT 1 FROM campaign_status_history WHERE tenant_id = other) THEN
  RAISE EXCEPTION 'campaign_status_history: tenant isolation differs';
 END IF;
 -- WITH CHECK: a row of the other tenant cannot be written under this tenant.
 BEGIN
  INSERT INTO campaign_status_history (id,tenant_id,campaign_id,to_status)
   VALUES (gen_random_uuid(),other,other_campaign,'draft');
  RAISE EXCEPTION 'expected RLS WITH CHECK rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;

 -- Foreign keys: campaign or actor of another tenant.
 FOR r IN SELECT * FROM (VALUES
  (other_campaign, NULL::uuid, 'campaign_status_history_campaign_fk'),
  (campaign, other_user, 'campaign_status_history_actor_fk')
 ) AS v(c, actor, name) LOOP
  BEGIN
   INSERT INTO campaign_status_history (id,tenant_id,campaign_id,to_status,actor_user_id)
    VALUES (gen_random_uuid(),tenant,r.c,'draft',r.actor);
   RAISE EXCEPTION 'expected foreign_key_violation %', r.name;
  EXCEPTION WHEN foreign_key_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got IS DISTINCT FROM r.name THEN RAISE EXCEPTION 'expected %, got %', r.name, got; END IF;
  END;
 END LOOP;

 -- Checks: statuses outside the nine codes, reason_code outside the shared regex.
 FOR r IN SELECT * FROM (VALUES
  (NULL::text, 'bogus', NULL::text, 'campaign_status_history_to_status'),
  ('bogus', 'draft', NULL, 'campaign_status_history_from_status'),
  ('draft', 'scheduled', 'Bad Code', 'campaign_status_history_reason_code_format'),
  ('draft', 'scheduled', '9manual', 'campaign_status_history_reason_code_format'),
  ('draft', 'scheduled', 'a' || repeat('b', 40), 'campaign_status_history_reason_code_format')
 ) AS v(f, t, code, name) LOOP
  BEGIN
   INSERT INTO campaign_status_history (id,tenant_id,campaign_id,from_status,to_status,reason_code)
    VALUES (gen_random_uuid(),tenant,campaign,r.f,r.t,r.code);
   RAISE EXCEPTION 'expected check_violation %', r.name;
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got IS DISTINCT FROM r.name THEN RAISE EXCEPTION 'expected %, got %', r.name, got; END IF;
  END;
 END LOOP;
 -- to_status is required.
 BEGIN
  INSERT INTO campaign_status_history (id,tenant_id,campaign_id) VALUES (gen_random_uuid(),tenant,campaign);
  RAISE EXCEPTION 'expected not_null_violation';
 EXCEPTION WHEN not_null_violation THEN NULL;
 END;
 -- Every one of the nine codes is accepted on both sides.
 INSERT INTO campaign_status_history (id,tenant_id,campaign_id,from_status,to_status,reason_code)
  SELECT gen_random_uuid(), tenant, campaign, s, s, 'manual'
  FROM unnest(ARRAY['draft','pending_approval','scheduled','running','paused','auto_paused','completed','cancelled','rejected']) AS s;

 -- Append-only: the owner is refused by the triggers too.
 BEGIN
  UPDATE campaign_status_history SET to_status = 'running' WHERE id = first_id;
  RAISE EXCEPTION 'expected append-only UPDATE rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  DELETE FROM campaign_status_history WHERE id = first_id;
  RAISE EXCEPTION 'expected append-only DELETE rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  TRUNCATE campaign_status_history;
  RAISE EXCEPTION 'expected no_truncate rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 IF (SELECT count(*) FROM campaign_status_history WHERE campaign_id = campaign) <> 11 THEN
  RAISE EXCEPTION 'campaign_status_history: rows changed after refused writes';
 END IF;
END
$suite$;

-- Without a tenant context the policy errors instead of returning nothing.
DO $no_tenant$
BEGIN
 PERFORM set_config('app.tenant_id', '', true);
 BEGIN
  PERFORM count(*) FROM campaign_status_history;
  RAISE EXCEPTION 'expected an error without app.tenant_id';
 EXCEPTION WHEN invalid_text_representation THEN NULL;
 END;
END
$no_tenant$;
ROLLBACK;
