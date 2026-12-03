-- S8-03b migration 0080: catalog, constraints, grants and tenant isolation for inventory catalogs.
-- Run as spa_migrator in one transaction and always roll back.
\set ON_ERROR_STOP 1
BEGIN;

DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 sa uuid := gen_random_uuid(); sa2 uuid := gen_random_uuid(); sb uuid := gen_random_uuid();
 pa uuid := gen_random_uuid(); pa2 uuid := gen_random_uuid(); pb uuid := gen_random_uuid();
 wa uuid := gen_random_uuid(); wb uuid := gen_random_uuid();
 wa_branch uuid := gen_random_uuid(); wa_default uuid := gen_random_uuid();
 r record; got text; n int; role text; priv text; stmt text; code text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.warehouses'::regclass,
  'public.service_material_norm_sets'::regclass, 'public.service_material_norms'::regclass,
  'public.inventory_settings'::regclass, 'public.stock_min_levels'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Exact catalog contract: owner, ENABLE/FORCE RLS, sole tenant policy, columns, ACLs,
 -- constraints, index counts and truncate guard for all five tables.
 FOR r IN SELECT * FROM (VALUES
  ('public.warehouses'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,branch_id,name,is_default,status,archived_at,version,created_at,updated_at',
   'archived_at:spa_app:UPDATE,is_default:spa_app:UPDATE,name:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE',
   'warehouses_archived_at_matches_status,warehouses_branch_fk,warehouses_default_rule,warehouses_name_length,warehouses_pkey,warehouses_status,warehouses_tenant_id_id_key',
   4),
  ('public.service_material_norm_sets'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'tenant_id,service_id,version,updated_by,created_at,updated_at',
   'updated_at:spa_app:UPDATE,updated_by:spa_app:UPDATE,version:spa_app:UPDATE',
   'service_material_norm_sets_pkey,service_material_norm_sets_service_fk,service_material_norm_sets_updated_by_fk', 1),
  ('public.service_material_norms'::regclass, 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,service_id,product_id,quantity,created_at,updated_at', '',
   'service_material_norms_pkey,service_material_norms_product_fk,service_material_norms_quantity_positive,service_material_norms_service_fk,service_material_norms_service_product_key,service_material_norms_tenant_id_id_key', 3),
  ('public.inventory_settings'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'tenant_id,auto_deduct_enabled,auto_deduct_enabled_at,expiry_alert_days,require_second_approver,version,updated_by,created_at,updated_at',
   'auto_deduct_enabled:spa_app:UPDATE,auto_deduct_enabled_at:spa_app:UPDATE,expiry_alert_days:spa_app:UPDATE,require_second_approver:spa_app:UPDATE,updated_at:spa_app:UPDATE,updated_by:spa_app:UPDATE,version:spa_app:UPDATE',
   'inventory_settings_auto_deduct_enabled_at,inventory_settings_expiry_alert_days,inventory_settings_pkey,inventory_settings_updated_by_fk', 1),
  ('public.stock_min_levels'::regclass, 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT',
   'tenant_id,warehouse_id,product_id,min_quantity,updated_by,version,created_at,updated_at',
   'min_quantity:spa_app:UPDATE,updated_at:spa_app:UPDATE,updated_by:spa_app:UPDATE,version:spa_app:UPDATE',
   'stock_min_levels_min_quantity_nonnegative,stock_min_levels_pkey,stock_min_levels_product_fk,stock_min_levels_updated_by_fk,stock_min_levels_warehouse_fk', 1)
 ) AS v(tbl, acl, cols, colacl, cons, idx) LOOP
  SELECT count(*) INTO n FROM pg_class
   WHERE oid = r.tbl AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner) = 'spa_migrator';
  IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', r.tbl; END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = r.tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', r.tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT (CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END)
     || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = r.tbl AND x.grantee <> c.relowner) acl;
  IF got IS DISTINCT FROM r.acl THEN RAISE EXCEPTION '%: table ACL is %', r.tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = r.tbl AND attnum > 0 AND NOT attisdropped;
  IF got IS DISTINCT FROM r.cols THEN RAISE EXCEPTION '%: columns are %', r.tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' ||
     CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END || ':' ||
     x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = r.tbl) acl;
  IF coalesce(got, '') IS DISTINCT FROM r.colacl THEN RAISE EXCEPTION '%: column ACL is %', r.tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = r.tbl;
  IF got IS DISTINCT FROM r.cons THEN RAISE EXCEPTION '%: constraints are %', r.tbl, got; END IF;
  SELECT count(*) INTO n FROM pg_index WHERE indrelid = r.tbl;
  IF n <> r.idx THEN RAISE EXCEPTION '%: % indexes, expected %', r.tbl, n, r.idx; END IF;
  SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") INTO got
   FROM pg_trigger WHERE tgrelid = r.tbl AND NOT tgisinternal AND tgenabled = 'O';
  IF got IS DISTINCT FROM 'no_truncate' THEN RAISE EXCEPTION '%: triggers are %', r.tbl, got; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = r.tbl AND t.tgname = 'no_truncate'
   AND pg_get_triggerdef(t.oid) LIKE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.%s FOR EACH STATEMENT EXECUTE FUNCTION %%refuse_truncate()', (SELECT relname FROM pg_class WHERE oid = r.tbl))) THEN
   RAISE EXCEPTION '%: no_truncate definition differs', r.tbl;
  END IF;
  FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_gateway', 'spa_relay'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege(role, r.tbl, priv) OR
     (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') AND has_any_column_privilege(role, r.tbl, priv)) THEN
     RAISE EXCEPTION '%: % has %', r.tbl, role, priv;
    END IF;
   END LOOP;
  END LOOP;
 END LOOP;

 -- Tenant-leading foreign keys and stable named indexes.
 FOR r IN SELECT * FROM (VALUES
  ('warehouses_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id) ON DELETE RESTRICT'),
  ('service_material_norm_sets_service_fk', 'FOREIGN KEY (tenant_id, service_id) REFERENCES services(tenant_id, id) ON DELETE RESTRICT'),
  ('service_material_norm_sets_updated_by_fk', 'FOREIGN KEY (tenant_id, updated_by) REFERENCES users(tenant_id, id) ON DELETE RESTRICT'),
  ('service_material_norms_service_fk', 'FOREIGN KEY (tenant_id, service_id) REFERENCES service_material_norm_sets(tenant_id, service_id) ON DELETE RESTRICT'),
  ('service_material_norms_product_fk', 'FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id) ON DELETE RESTRICT'),
  ('inventory_settings_updated_by_fk', 'FOREIGN KEY (tenant_id, updated_by) REFERENCES users(tenant_id, id) ON DELETE RESTRICT'),
  ('stock_min_levels_warehouse_fk', 'FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses(tenant_id, id) ON DELETE RESTRICT'),
  ('stock_min_levels_product_fk', 'FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id) ON DELETE RESTRICT'),
  ('stock_min_levels_updated_by_fk', 'FOREIGN KEY (tenant_id, updated_by) REFERENCES users(tenant_id, id) ON DELETE RESTRICT')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint WHERE conname = r.name AND conrelid = ANY(tables);
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '% definition differs: %', r.name, got; END IF;
 END LOOP;
 IF pg_get_indexdef('public.warehouses_default_key'::regclass) NOT LIKE
   'CREATE UNIQUE INDEX warehouses_default_key ON public.warehouses USING btree (tenant_id, branch_id) WHERE is_default%' THEN
  RAISE EXCEPTION 'warehouses_default_key definition differs';
 END IF;
 IF pg_get_indexdef('public.warehouses_name_key'::regclass) NOT LIKE
   '%(tenant_id, COALESCE(branch_id, ''00000000-0000-0000-0000-000000000000''::uuid), lower(name))%' THEN
  RAISE EXCEPTION 'warehouses_name_key definition differs: %', pg_get_indexdef('public.warehouses_name_key'::regclass);
 END IF;

 -- Minimal fixtures copied from booking-config and the S8-03a product suite.
 PERFORM set_config('app.test_tenant_a', a::text, true);
 PERFORM set_config('app.test_tenant_b', b::text, true);
 PERFORM set_config('app.test_user_a', ua::text, true);
 PERFORM set_config('app.test_user_b', ub::text, true);
 PERFORM set_config('app.test_branch_a', ba::text, true);
 PERFORM set_config('app.test_branch_a2', ba2::text, true);
 PERFORM set_config('app.test_branch_b', bb::text, true);
 PERFORM set_config('app.test_service_a', sa::text, true);
 PERFORM set_config('app.test_service_b', sb::text, true);
 PERFORM set_config('app.test_product_a', pa::text, true);
 PERFORM set_config('app.test_product_b', pb::text, true);
 PERFORM set_config('app.test_warehouse_a', wa::text, true);
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b,b,'Inventory B','s-' || replace(b::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Staff B','inv-' || b || '@example.test');
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch B');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (sb,b,'Service B',60);
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by) VALUES (pb,b,'B1','Product B','consumable','hop',ub);
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wb,b,'Warehouse B');
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (a,a,'Inventory A','s-' || replace(a::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'Staff A','inv-' || a || '@example.test');
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch A'),(ba2,a,'Branch A2');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (sa,a,'Service A',60);
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (sa2,a,'Service A2',60);
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
  VALUES (pa,a,'A1','Product A','consumable','hop',ua),(pa2,a,'A2','Product A2','consumable','hop',ua);

 -- Warehouse defaults, null-branch name uniqueness and immutable branch assignment.
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wa,a,'Central');
 INSERT INTO warehouses (id,tenant_id,branch_id,name) VALUES (wa_branch,a,ba,'Kho');
	INSERT INTO warehouses (id,tenant_id,branch_id,name,is_default) VALUES (wa_default,a,ba,'Kho mac dinh',true);
 INSERT INTO warehouses (id,tenant_id,branch_id,name,is_default) VALUES (gen_random_uuid(),a,ba2,'Kho',true);
 IF (SELECT version FROM warehouses WHERE id = wa) <> 1 OR
    (SELECT status FROM warehouses WHERE id = wa) <> 'active' OR
    (SELECT created_at IS NULL OR updated_at IS NULL FROM warehouses WHERE id = wa) THEN
  RAISE EXCEPTION 'warehouse defaults differ';
 END IF;
 FOR stmt, code IN SELECT * FROM (VALUES
  ('INSERT INTO warehouses (id,tenant_id,name) VALUES (gen_random_uuid(),$1,''central'')', '23505'),
  ('INSERT INTO warehouses (id,tenant_id,branch_id,name) VALUES (gen_random_uuid(),$1,$2,''KHO'')', '23505'),
  ('INSERT INTO warehouses (id,tenant_id,branch_id,name,is_default) VALUES (gen_random_uuid(),$1,NULL,''Bad'',true)', '23514'),
  ('INSERT INTO warehouses (id,tenant_id,branch_id,name,status,archived_at,is_default) VALUES (gen_random_uuid(),$1,$2,''Archived default'',''archived'',now(),true)', '23514'),
  ('INSERT INTO warehouses (id,tenant_id,branch_id,name) VALUES (gen_random_uuid(),$1,$3,''Foreign branch'')', '23503'),
  ('INSERT INTO warehouses (id,tenant_id,name) VALUES (gen_random_uuid(),$1,repeat(''x'',101))', '23514'),
  ('INSERT INTO warehouses (id,tenant_id,name,status) VALUES (gen_random_uuid(),$1,''Bad status'',''deleted'')', '23514'),
  ('INSERT INTO warehouses (id,tenant_id,name,status) VALUES (gen_random_uuid(),$1,''Bad archived'',''archived'')', '23514'),
  ('INSERT INTO warehouses (id,tenant_id,name,archived_at) VALUES (gen_random_uuid(),$1,''Bad timestamp'',now())', '23514'),
  ('INSERT INTO warehouses (id,tenant_id,branch_id,name,is_default) VALUES (gen_random_uuid(),$1,$2,''Second default'',true)', '23505')
 ) AS v(s,c) LOOP
  BEGIN
   EXECUTE stmt USING a,ba,bb;
   RAISE EXCEPTION 'expected %, statement: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, stmt; END IF;
  END;
 END LOOP;

 -- Service norm set and child rows: server/API owns consumable+active and row-count validation.
 INSERT INTO service_material_norm_sets (tenant_id,service_id,updated_by) VALUES (a,sa,ua);
 IF (SELECT version FROM service_material_norm_sets WHERE tenant_id=a AND service_id=sa) <> 1 THEN
  RAISE EXCEPTION 'norm set version default differs';
 END IF;
 INSERT INTO service_material_norms (id,tenant_id,service_id,product_id,quantity)
  VALUES (gen_random_uuid(),a,sa,pa,0.001);
 FOR r IN SELECT * FROM (VALUES
  ('set_duplicate', 'INSERT INTO service_material_norm_sets (tenant_id,service_id,updated_by) VALUES ($1,$2,$3)', '23505'),
  ('set_cross_service', 'INSERT INTO service_material_norm_sets (tenant_id,service_id,updated_by) VALUES ($1,$2,$3)', '23503'),
   ('set_cross_user', 'INSERT INTO service_material_norm_sets (tenant_id,service_id,updated_by) VALUES ($1,$2,$3)', '23503'),
  ('quantity_zero', 'INSERT INTO service_material_norms (id,tenant_id,service_id,product_id,quantity) VALUES (gen_random_uuid(),$1,$2,$3,0)', '23514'),
  ('quantity_negative', 'INSERT INTO service_material_norms (id,tenant_id,service_id,product_id,quantity) VALUES (gen_random_uuid(),$1,$2,$3,-1)', '23514'),
  ('norm_duplicate', 'INSERT INTO service_material_norms (id,tenant_id,service_id,product_id,quantity) VALUES (gen_random_uuid(),$1,$2,$3,1)', '23505'),
  ('norm_cross_service', 'INSERT INTO service_material_norms (id,tenant_id,service_id,product_id,quantity) VALUES (gen_random_uuid(),$1,$2,$3,1)', '23503'),
  ('norm_cross_product', 'INSERT INTO service_material_norms (id,tenant_id,service_id,product_id,quantity) VALUES (gen_random_uuid(),$1,$2,$3,1)', '23503')
 ) AS v(case_id,s,c) LOOP
  stmt := r.s; code := r.c;
  BEGIN
   IF r.case_id = 'set_duplicate' THEN EXECUTE stmt USING a,sa,ua;
   ELSIF r.case_id = 'set_cross_service' THEN EXECUTE stmt USING a,sb,ua;
   ELSIF r.case_id = 'set_cross_user' THEN EXECUTE stmt USING a,sa2,ub;
   ELSIF r.case_id IN ('quantity_zero','quantity_negative') THEN EXECUTE stmt USING a,sa,pa;
   ELSIF r.case_id = 'norm_duplicate' THEN EXECUTE stmt USING a,sa,pa;
   ELSIF r.case_id = 'norm_cross_service' THEN EXECUTE stmt USING a,sb,pa;
   ELSE
    EXECUTE stmt USING a,sa,pb;
   END IF;
   RAISE EXCEPTION 'expected %, statement: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, stmt; END IF;
  END;
 END LOOP;

 -- Inventory settings ranges, activation timestamp, single row per tenant and defaults.
 INSERT INTO inventory_settings (tenant_id,updated_by) VALUES (a,ua);
 IF (SELECT expiry_alert_days <> 30 OR auto_deduct_enabled OR require_second_approver OR version <> 1 OR
    created_at IS NULL OR updated_at IS NULL FROM inventory_settings WHERE tenant_id=a) THEN
  RAISE EXCEPTION 'inventory settings defaults differ';
 END IF;
 UPDATE inventory_settings SET expiry_alert_days=7 WHERE tenant_id=a;
 UPDATE inventory_settings SET expiry_alert_days=180 WHERE tenant_id=a;
 FOR r IN SELECT * FROM (VALUES
  ('expiry_low', 'INSERT INTO inventory_settings (tenant_id,updated_by,expiry_alert_days) VALUES ($1,$2,$3)', '23514'),
  ('expiry_high', 'INSERT INTO inventory_settings (tenant_id,updated_by,expiry_alert_days) VALUES ($1,$2,$3)', '23514'),
  ('enabled_without_timestamp', 'INSERT INTO inventory_settings (tenant_id,updated_by,auto_deduct_enabled) VALUES ($1,$2,true)', '23514'),
  ('settings_duplicate', 'INSERT INTO inventory_settings (tenant_id,updated_by) VALUES ($1,$2)', '23505'),
  ('settings_cross_user', 'UPDATE inventory_settings SET updated_by=$1 WHERE tenant_id=$2', '23503')
 ) AS v(case_id,s,c) LOOP
  stmt := r.s; code := r.c;
  BEGIN
   IF r.case_id = 'expiry_low' THEN EXECUTE stmt USING a,ua,6;
   ELSIF r.case_id = 'expiry_high' THEN EXECUTE stmt USING a,ua,181;
   ELSIF r.case_id IN ('enabled_without_timestamp','settings_duplicate') THEN EXECUTE stmt USING a,ua;
   ELSE EXECUTE stmt USING ub,a; END IF;
   RAISE EXCEPTION 'expected %, statement: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, stmt; END IF;
  END;
 END LOOP;

 -- Minimum stock levels accept zero only as the lower boundary and use tenant-scoped references.
 INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by)
  VALUES (a,wa,pa,0,ua);
 IF (SELECT version <> 1 OR created_at IS NULL OR updated_at IS NULL FROM stock_min_levels
     WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa) THEN
  RAISE EXCEPTION 'stock minimum defaults differ';
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('minimum_negative', 'INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by) VALUES ($1,$2,$3,-0.001,$4)', '23514'),
  ('minimum_duplicate', 'INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by) VALUES ($1,$2,$3,1,$4)', '23505'),
  ('minimum_cross_warehouse', 'INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by) VALUES ($1,$2,$3,1,$4)', '23503'),
  ('minimum_cross_product', 'INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by) VALUES ($1,$2,$3,1,$4)', '23503'),
   ('minimum_cross_user', 'INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by) VALUES ($1,$2,$3,1,$4)', '23503')
 ) AS v(case_id,s,c) LOOP
  stmt := r.s; code := r.c;
  BEGIN
   IF r.case_id IN ('minimum_negative','minimum_duplicate') THEN EXECUTE stmt USING a,wa,pa,ua;
   ELSIF r.case_id = 'minimum_cross_warehouse' THEN EXECUTE stmt USING a,wb,pa,ua;
   ELSIF r.case_id = 'minimum_cross_product' THEN EXECUTE stmt USING a,wa,pb,ua;
   ELSE EXECUTE stmt USING a,wa_branch,pa,ub; END IF;
   RAISE EXCEPTION 'expected %, statement: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, stmt; END IF;
  END;
 END LOOP;

 -- Directly verify the application role's column/table ACLs independently of the owner fixtures.
 IF has_column_privilege('spa_app','public.warehouses','branch_id','UPDATE') OR
    has_table_privilege('spa_app','public.warehouses','DELETE') OR
    has_table_privilege('spa_app','public.service_material_norm_sets','DELETE') OR
    has_table_privilege('spa_app','public.inventory_settings','DELETE') OR
    has_table_privilege('spa_app','public.service_material_norms','DELETE') IS DISTINCT FROM true OR
    has_table_privilege('spa_app','public.stock_min_levels','DELETE') IS DISTINCT FROM true THEN
  RAISE EXCEPTION 'spa_app table/column privileges differ';
 END IF;

 -- Forced tenant isolation: tenant B cannot observe/change A rows; writes naming A fail WITH CHECK.
 PERFORM set_config('app.tenant_id',b::text,true);
 FOR r IN SELECT * FROM (VALUES ('warehouses'),('service_material_norm_sets'),('service_material_norms'),
  ('inventory_settings'),('stock_min_levels')) AS v(t) LOOP
  EXECUTE format('SELECT count(*) FROM public.%I WHERE tenant_id = $1',r.t) INTO n USING a;
  IF n <> 0 THEN RAISE EXCEPTION 'tenant B can see rows of A in %', r.t; END IF;
  EXECUTE format('UPDATE public.%I SET updated_at=now() WHERE tenant_id = $1',r.t) USING a;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'tenant B updated rows of A in %', r.t; END IF;
  EXECUTE format('DELETE FROM public.%I WHERE tenant_id = $1',r.t) USING a;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'tenant B deleted rows of A in %', r.t; END IF;
 END LOOP;
 FOR stmt IN SELECT * FROM (VALUES
  ('INSERT INTO warehouses (id,tenant_id,name) VALUES (gen_random_uuid(),$1,''Cross tenant'')'),
  ('INSERT INTO service_material_norm_sets (tenant_id,service_id,updated_by) VALUES ($1,$2,$3)'),
  ('INSERT INTO service_material_norms (id,tenant_id,service_id,product_id,quantity) VALUES (gen_random_uuid(),$1,$2,$3,1)'),
  ('INSERT INTO inventory_settings (tenant_id,updated_by) VALUES ($1,$2)'),
  ('INSERT INTO stock_min_levels (tenant_id,warehouse_id,product_id,min_quantity,updated_by) VALUES ($1,$2,$3,1,$4)')
 ) AS v(s) LOOP
  BEGIN
   IF stmt LIKE '%warehouses%' THEN EXECUTE stmt USING a;
   ELSIF stmt LIKE '%norm_sets%' THEN EXECUTE stmt USING a,sa,ua;
   ELSIF stmt LIKE '%service_material_norms%' THEN EXECUTE stmt USING a,sa,pa;
   ELSIF stmt LIKE '%inventory_settings%' THEN EXECUTE stmt USING a,ua;
   ELSE EXECUTE stmt USING a,wa,pa,ua; END IF;
   RAISE EXCEPTION 'expected RLS insert rejection: %', stmt;
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 END LOOP;
 PERFORM set_config('app.tenant_id',a::text,true);

 -- TRUNCATE is blocked by the explicit trigger, even for the table owner.
 BEGIN
  TRUNCATE purchase_order_lines, purchase_orders, warehouses, service_material_norm_sets, service_material_norms, inventory_settings, stock_min_levels, stock_documents, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, stock_balances;
  RAISE EXCEPTION 'expected no_truncate rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;

 -- Missing tenant context fails closed rather than acting as a broad empty query.
 PERFORM set_config('app.tenant_id','',true);
 FOR r IN SELECT * FROM (VALUES ('warehouses'),('service_material_norm_sets'),('service_material_norms'),
  ('inventory_settings'),('stock_min_levels')) AS v(t) LOOP
  BEGIN
   EXECUTE format('SELECT count(*) FROM public.%I',r.t);
   RAISE EXCEPTION 'expected missing tenant context error on %',r.t;
  EXCEPTION WHEN invalid_text_representation THEN NULL; END;
 END LOOP;
END
$suite$;

ROLLBACK;
