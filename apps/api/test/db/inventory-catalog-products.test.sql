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
   'id,tenant_id,code,name,category,kind,base_unit,status,archived_at,version,created_by,created_at,updated_at',
   'archived_at:spa_app:UPDATE,base_unit:spa_app:UPDATE,category:spa_app:UPDATE,code:spa_app:UPDATE,name:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE',
    'products_archived_at_matches_status,products_base_unit_length,products_category_length,products_code_length,products_created_by_fk,products_kind,products_name_length,products_pkey,products_status,products_tenant_id_id_key',
   4, 'no_truncate'),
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

DO $fixtures$
DECLARE
 tenant_a uuid := gen_random_uuid();
 tenant_b uuid := gen_random_uuid();
 user_a uuid := gen_random_uuid();
 user_b uuid := gen_random_uuid();
 product_a uuid := gen_random_uuid();
 product_a2 uuid := gen_random_uuid();
 product_b uuid := gen_random_uuid();
BEGIN
 PERFORM set_config('app.tenant_id', tenant_b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (tenant_b,tenant_b,'Other','s-' || replace(tenant_b::text,'-',''));
 PERFORM set_config('app.tenant_id', tenant_b::text, true);
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (user_b,tenant_b,'Other','inventory-b@example.test');
 PERFORM set_config('app.tenant_id', tenant_a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (tenant_a,tenant_a,'Test','s-' || replace(tenant_a::text,'-',''));
 PERFORM set_config('app.tenant_id', tenant_a::text, true);
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (user_a,tenant_a,'Owner','inventory-a@example.test');
 PERFORM set_config('app.tenant_id', tenant_a::text, true);
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
  VALUES (product_a,tenant_a,'SP01','Serum','retail','chai',user_a);
 PERFORM set_config('app.tenant_id', tenant_a::text, true);
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
  VALUES (product_a2,tenant_a,'SP02','Mask','consumable','hop',user_a);
 PERFORM set_config('app.tenant_id', tenant_b::text, true);
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
  VALUES (product_b,tenant_b,'SP01','Other serum','retail','chai',user_b);
 PERFORM set_config('app.tenant_id', tenant_a::text, true);
 INSERT INTO product_units (id,tenant_id,product_id,name,factor)
  VALUES (gen_random_uuid(),tenant_a,product_a,'Hop',1);
 PERFORM set_config('app.tenant_id', tenant_a::text, true);
 INSERT INTO suppliers (id,tenant_id,name,phone_e164)
  VALUES (gen_random_uuid(),tenant_a,'Supplier','+84912345678');

 PERFORM set_config('app.test_tenant_a', tenant_a::text, true);
 PERFORM set_config('app.test_tenant_b', tenant_b::text, true);
 PERFORM set_config('app.test_user_a', user_a::text, true);
 PERFORM set_config('app.test_user_b', user_b::text, true);
 PERFORM set_config('app.test_product_a', product_a::text, true);
 PERFORM set_config('app.test_product_a2', product_a2::text, true);
 PERFORM set_config('app.test_product_b', product_b::text, true);
END
$fixtures$;

-- Temporarily grant TRUNCATE inside this rolled-back transaction to prove the trigger, not just ACL,
-- refuses it. Runtime roles never retain this grant.
GRANT TRUNCATE ON TABLE public.products, public.product_units, public.suppliers TO spa_app;
SET LOCAL ROLE spa_app;
DO $runtime$
DECLARE
 f record; got text; text_var text; n int; id1 uuid; factor_value numeric; r record;
BEGIN
 SELECT current_setting('app.test_tenant_a')::uuid AS tenant_a,
        current_setting('app.test_tenant_b')::uuid AS tenant_b,
        current_setting('app.test_user_a')::uuid AS user_a,
        current_setting('app.test_user_b')::uuid AS user_b,
        current_setting('app.test_product_a')::uuid AS product_a,
        current_setting('app.test_product_a2')::uuid AS product_a2,
        current_setting('app.test_product_b')::uuid AS product_b
 INTO f;

 -- Tenant B cannot read, insert into, update or delete tenant A's rows.
 PERFORM set_config('app.tenant_id', f.tenant_b::text, true);
 SELECT count(*) INTO n FROM products WHERE id = f.product_a;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B can see tenant A product'; END IF;
 SELECT count(*) INTO n FROM product_units WHERE tenant_id = f.tenant_a;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B can see tenant A product unit'; END IF;
 SELECT count(*) INTO n FROM suppliers WHERE tenant_id = f.tenant_a;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B can see tenant A supplier'; END IF;
 BEGIN
  INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
   VALUES (gen_random_uuid(),f.tenant_a,'CROSS','Cross','retail','chai',f.user_a);
  RAISE EXCEPTION 'expected tenant RLS INSERT rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE products SET name = 'Changed' WHERE id = f.product_a;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B updated tenant A product'; END IF;
 UPDATE suppliers SET name = 'Changed' WHERE name = 'Supplier';
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B updated tenant A supplier'; END IF;
 DELETE FROM product_units WHERE tenant_id = f.tenant_a AND product_id = f.product_a;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B deleted tenant A product unit'; END IF;
 -- A different tenant may reuse the same case-insensitive code.
 IF NOT EXISTS (SELECT 1 FROM products WHERE id = f.product_b AND code = 'SP01') THEN
  RAISE EXCEPTION 'tenant B product code was not isolated';
 END IF;

 PERFORM set_config('app.tenant_id', f.tenant_a::text, true);
 BEGIN
  INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
   VALUES (gen_random_uuid(),f.tenant_a,'sp01','Duplicate','retail','chai',f.user_a);
  RAISE EXCEPTION 'expected case-insensitive product code violation';
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
  IF got <> 'products_tenant_code_key' THEN RAISE EXCEPTION 'expected products_tenant_code_key, got %', got; END IF;
 END;

 -- Constraint violations preserve their named catalogue contract.
 FOR r IN SELECT * FROM (VALUES
  ('code_empty', 'products_code_length'),
  ('code_long', 'products_code_length'),
  ('kind', 'products_kind'),
  ('status', 'products_status'),
  ('archive_without_timestamp', 'products_archived_at_matches_status'),
  ('timestamp_without_archive_status', 'products_archived_at_matches_status')
 ) AS cases(input, expected) LOOP
  id1 := gen_random_uuid();
  got := r.expected;
  BEGIN
   IF r.input = 'code_empty' THEN
    INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
     VALUES (id1,f.tenant_a,'','Invalid','retail','chai',f.user_a);
   ELSIF r.input = 'code_long' THEN
    INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
     VALUES (id1,f.tenant_a,repeat('x',41),'Invalid','retail','chai',f.user_a);
   ELSIF r.input = 'kind' THEN
    INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
     VALUES (id1,f.tenant_a,'BADKIND','Invalid','x','chai',f.user_a);
   ELSIF r.input = 'status' THEN
    INSERT INTO products (id,tenant_id,code,name,kind,base_unit,status,created_by)
     VALUES (id1,f.tenant_a,'BADSTATUS','Invalid','retail','chai','deleted',f.user_a);
   ELSIF r.input = 'archive_without_timestamp' THEN
    INSERT INTO products (id,tenant_id,code,name,kind,base_unit,status,created_by)
     VALUES (id1,f.tenant_a,'BADARCHIVE1','Invalid','retail','chai','archived',f.user_a);
   ELSE
    INSERT INTO products (id,tenant_id,code,name,kind,base_unit,archived_at,created_by)
     VALUES (id1,f.tenant_a,'BADARCHIVE2','Invalid','retail','chai',now(),f.user_a);
   END IF;
   RAISE EXCEPTION 'expected check violation %', got;
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS text_var = CONSTRAINT_NAME;
   IF text_var <> r.expected THEN RAISE EXCEPTION 'expected %, got %', r.expected, text_var; END IF;
  END;
 END LOOP;

 -- Missing/foreign composite FK parents are rejected even when the referenced id exists elsewhere.
  BEGIN
   INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
    VALUES (gen_random_uuid(),f.tenant_a,'BADUSER','Bad user','retail','chai',f.user_b);
   RAISE EXCEPTION 'expected tenant-scoped created_by FK violation';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
    IF got <> 'products_created_by_fk' THEN RAISE EXCEPTION 'expected products_created_by_fk, got %', got; END IF;
  END;
  PERFORM set_config('app.tenant_id', f.tenant_b::text, true);
  BEGIN
   INSERT INTO product_units (id,tenant_id,product_id,name,factor)
    VALUES (gen_random_uuid(),f.tenant_b,f.product_a,'Foreign product',1);
   RAISE EXCEPTION 'expected tenant-scoped product FK violation';
  EXCEPTION WHEN foreign_key_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got <> 'product_units_product_fk' THEN RAISE EXCEPTION 'expected product_units_product_fk, got %', got; END IF;
  END;
  PERFORM set_config('app.tenant_id', f.tenant_a::text, true);

 -- Unit names are case-insensitive per product; another product may use that name.
 BEGIN
  INSERT INTO product_units (id,tenant_id,product_id,name,factor)
   VALUES (gen_random_uuid(),f.tenant_a,f.product_a,'HOP',1);
  RAISE EXCEPTION 'expected duplicate unit name violation';
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
  IF got <> 'product_units_product_name_key' THEN RAISE EXCEPTION 'expected product_units_product_name_key, got %', got; END IF;
 END;
 INSERT INTO product_units (id,tenant_id,product_id,name,factor)
  VALUES (gen_random_uuid(),f.tenant_a,f.product_a2,'Hop',0.000001);
 FOR factor_value IN SELECT value FROM (VALUES (0::numeric), (-1::numeric)) factors(value) LOOP
  BEGIN
   INSERT INTO product_units (id,tenant_id,product_id,name,factor)
    VALUES (gen_random_uuid(),f.tenant_a,f.product_a,left(gen_random_uuid()::text,16),factor_value);
   RAISE EXCEPTION 'expected positive factor violation';
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS text_var = CONSTRAINT_NAME;
   IF text_var <> 'product_units_factor_positive' THEN
    RAISE EXCEPTION 'expected product_units_factor_positive, got %', text_var;
   END IF;
  END;
 END LOOP;

  BEGIN
   INSERT INTO suppliers (id,tenant_id,name,phone_e164)
    VALUES (gen_random_uuid(),f.tenant_a,'Bad phone','abc');
   RAISE EXCEPTION 'expected suppliers_phone_format violation';
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got <> 'suppliers_phone_format' THEN RAISE EXCEPTION 'expected suppliers_phone_format, got %', got; END IF;
  END;
  FOR r IN SELECT * FROM (VALUES
   ('status', 'suppliers_status'),
   ('archive_without_timestamp', 'suppliers_archived_at_matches_status'),
   ('timestamp_without_archive_status', 'suppliers_archived_at_matches_status')
  ) AS cases(input, expected) LOOP
   BEGIN
    IF r.input = 'status' THEN
     INSERT INTO suppliers (id,tenant_id,name,status)
      VALUES (gen_random_uuid(),f.tenant_a,'Invalid status','deleted');
    ELSIF r.input = 'archive_without_timestamp' THEN
     INSERT INTO suppliers (id,tenant_id,name,status)
      VALUES (gen_random_uuid(),f.tenant_a,'Invalid archive','archived');
    ELSE
     INSERT INTO suppliers (id,tenant_id,name,archived_at)
      VALUES (gen_random_uuid(),f.tenant_a,'Invalid timestamp',now());
    END IF;
    RAISE EXCEPTION 'expected supplier check violation %', r.expected;
   EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
    IF got <> r.expected THEN RAISE EXCEPTION 'expected %, got %', r.expected, got; END IF;
   END;
  END LOOP;

  -- The app role cannot update immutable columns or delete products/suppliers, and cannot update units.
 FOREACH got IN ARRAY ARRAY[
  'UPDATE products SET kind = ''consumable'' WHERE id = ' || quote_literal(f.product_a::text),
  'UPDATE products SET created_by = ' || quote_literal(f.user_b::text) || ' WHERE id = ' || quote_literal(f.product_a::text),
  'DELETE FROM products WHERE id = ' || quote_literal(f.product_a::text),
  'DELETE FROM suppliers WHERE name = ''Supplier''',
  'UPDATE product_units SET name = ''Each'' WHERE product_id = ' || quote_literal(f.product_a::text)
 ] LOOP
  BEGIN
   EXECUTE got;
   RAISE EXCEPTION 'expected column/table privilege rejection: %', got;
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 END LOOP;

  -- Include the child relation so PostgreSQL's FK truncate check does not mask the trigger.
  BEGIN
   TRUNCATE products, product_units, suppliers;
   RAISE EXCEPTION 'expected no_truncate rejection';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;

 -- Empty tenant context errors rather than silently returning no rows or accepting a write.
 PERFORM set_config('app.tenant_id', '', true);
 BEGIN
  PERFORM count(*) FROM products;
  RAISE EXCEPTION 'expected missing tenant context error on SELECT';
 EXCEPTION WHEN invalid_text_representation THEN NULL; END;
 BEGIN
  INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
   VALUES (gen_random_uuid(),f.tenant_a,'NOCTX','No context','retail','chai',f.user_a);
  RAISE EXCEPTION 'expected missing tenant context error on INSERT';
 EXCEPTION WHEN invalid_text_representation THEN NULL; END;
END
$runtime$;
RESET ROLE;
ROLLBACK;
