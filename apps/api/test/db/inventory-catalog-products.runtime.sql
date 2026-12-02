-- S8-03a runtime probe body: executed as spa_app by inventory-catalog-products.test.ts (spa_migrator cannot SET ROLE spa_app).
-- Expects app.test_* settings; see the Vitest file.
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
    TRUNCATE products, product_units, suppliers, service_material_norms, stock_min_levels, stock_pending_issues, stock_movements;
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
