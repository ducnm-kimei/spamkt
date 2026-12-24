-- S8-03a: catalog, constraints, grants and tenant isolation for products, product_units and
-- suppliers (migration 0079). Run as spa_migrator and always roll back.
\set ON_ERROR_STOP 1
BEGIN;

DO $catalog$
DECLARE
 r record; got text; n int; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Exact relation owner, RLS, policy, privileges, columns, constraints, indexes and triggers.
 FOR r IN SELECT * FROM (VALUES
  ('public.products'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,code,name,category,kind,base_unit,status,archived_at,version,created_by,created_at,updated_at,sale_price_vnd,image_key',
   'archived_at:spa_app:UPDATE,base_unit:spa_app:UPDATE,category:spa_app:UPDATE,code:spa_app:UPDATE,image_key:spa_app:UPDATE,name:spa_app:UPDATE,sale_price_vnd:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE',
    'products_archived_at_matches_status,products_base_unit_length,products_category_length,products_code_length,products_created_by_fk,products_image_key_format,products_kind,products_name_length,products_pkey,products_sale_price_range,products_sale_price_retail_only,products_status,products_tenant_id_id_key',
    4, 'base_unit_guard,no_truncate'),
  ('public.product_units'::regclass, 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,product_id,name,factor,created_at,updated_at', '',
   'product_units_factor_positive,product_units_name_length,product_units_pkey,product_units_product_fk,product_units_tenant_id_id_key',
   3, 'no_truncate'),
  ('public.suppliers'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,name,contact_name,phone_e164,email,note,status,archived_at,version,created_at,updated_at',
   'archived_at:spa_app:UPDATE,contact_name:spa_app:UPDATE,email:spa_app:UPDATE,name:spa_app:UPDATE,note:spa_app:UPDATE,phone_e164:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE',
   'suppliers_archived_at_matches_status,suppliers_contact_name_length,suppliers_email_length,suppliers_name_length,suppliers_note_length,suppliers_phone_format,suppliers_pkey,suppliers_status,suppliers_tenant_id_id_key',
   2, 'no_truncate')
 ) AS v(tbl, acl, cols, colacl, cons, idx, triggers) LOOP
  SELECT count(*) INTO n FROM pg_class
   WHERE oid = r.tbl AND relrowsecurity AND relforcerowsecurity
    AND pg_get_userbyid(relowner) = 'spa_migrator';
  IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', r.tbl; END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = r.tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', r.tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT pg_get_userbyid(x.grantee) || ':' || x.privilege_type AS e
    FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = r.tbl AND x.grantee <> c.relowner) acl;
  IF got IS DISTINCT FROM r.acl THEN RAISE EXCEPTION '%: table ACL is %', r.tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = r.tbl AND attnum > 0 AND NOT attisdropped;
  IF got IS DISTINCT FROM r.cols THEN RAISE EXCEPTION '%: columns are %', r.tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || pg_get_userbyid(x.grantee) || ':' || x.privilege_type AS e
    FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = r.tbl) acl;
  IF coalesce(got, '') IS DISTINCT FROM r.colacl THEN RAISE EXCEPTION '%: column ACL is %', r.tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got
   FROM pg_constraint WHERE conrelid = r.tbl;
  IF got IS DISTINCT FROM r.cons THEN RAISE EXCEPTION '%: constraints are %', r.tbl, got; END IF;
  SELECT count(*) INTO n FROM pg_index WHERE indrelid = r.tbl;
  IF n <> r.idx THEN RAISE EXCEPTION '%: % indexes, expected %', r.tbl, n, r.idx; END IF;
  SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") INTO got
   FROM pg_trigger WHERE tgrelid = r.tbl AND NOT tgisinternal AND tgenabled = 'O';
  IF got IS DISTINCT FROM r.triggers THEN RAISE EXCEPTION '%: triggers are %', r.tbl, got; END IF;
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

 -- Composite foreign keys and the functional/lookup indexes are tenant-leading.
 FOR r IN SELECT * FROM (VALUES
   ('products_created_by_fk', 'FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id) ON DELETE RESTRICT'),
   ('product_units_product_fk', 'FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id) ON DELETE RESTRICT')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conname = r.name AND conrelid IN ('public.products'::regclass, 'public.product_units'::regclass);
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 IF pg_get_indexdef('public.products_tenant_code_key'::regclass) IS DISTINCT FROM
    'CREATE UNIQUE INDEX products_tenant_code_key ON public.products USING btree (tenant_id, lower(code))' THEN
  RAISE EXCEPTION 'products_tenant_code_key differs: %', pg_get_indexdef('public.products_tenant_code_key'::regclass);
 END IF;
 IF pg_get_indexdef('public.products_status_name_idx'::regclass) IS DISTINCT FROM
    'CREATE INDEX products_status_name_idx ON public.products USING btree (tenant_id, status, lower(name))' THEN
  RAISE EXCEPTION 'products_status_name_idx differs: %', pg_get_indexdef('public.products_status_name_idx'::regclass);
 END IF;
 IF pg_get_indexdef('public.product_units_product_name_key'::regclass) IS DISTINCT FROM
    'CREATE UNIQUE INDEX product_units_product_name_key ON public.product_units USING btree (tenant_id, product_id, lower(name))' THEN
  RAISE EXCEPTION 'product_units_product_name_key differs: %', pg_get_indexdef('public.product_units_product_name_key'::regclass);
 END IF;
END
$catalog$;

-- Runtime probes as spa_app (isolation, constraints, grants) live in inventory-catalog-products.test.ts.
ROLLBACK;
