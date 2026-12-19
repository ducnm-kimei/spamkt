-- S25-01a (migration 0114): products.sale_price_vnd and lot cost columns on stock_lots and
-- stock_movements (Q-89, Q-95, permissions.md §2/§7.10). Run as spa_migrator in one transaction and
-- always roll back. spa_migrator cannot SET ROLE spa_app (see inventory-catalog-products.test.ts),
-- so the spa_app column/table grants behind the 42501 probes are asserted from the catalog.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 p_retail uuid := gen_random_uuid(); pb uuid := gen_random_uuid();
 wa uuid := gen_random_uuid(); wa2 uuid := gen_random_uuid();
 doc_receipt uuid := gen_random_uuid(); doc_receipt2 uuid := gen_random_uuid();
 doc_transfer uuid := gen_random_uuid(); doc_disposal uuid := gen_random_uuid();
 got text; state text; constraint_name text; row_count int;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Catalog grants: products.sale_price_vnd is UPDATE-able; the two movement cost columns are
 -- INSERT-able; stock_lots stays SELECT-only (UPDATE/INSERT would fail with 42501 for spa_app).
 IF NOT has_column_privilege('spa_app','public.products','sale_price_vnd','UPDATE') THEN
  RAISE EXCEPTION 'spa_app cannot UPDATE products.sale_price_vnd';
 END IF;
 IF NOT has_column_privilege('spa_app','public.stock_movements','unit_cost_vnd','INSERT') OR
    NOT has_column_privilege('spa_app','public.stock_movements','supplier_lot_code','INSERT') OR
    has_column_privilege('spa_app','public.stock_movements','unit_cost_vnd','UPDATE') OR
    has_column_privilege('spa_app','public.stock_movements','supplier_lot_code','UPDATE') THEN
  RAISE EXCEPTION 'stock_movements cost column grants differ';
 END IF;
 IF NOT has_table_privilege('spa_app','public.stock_lots','SELECT') OR
    has_table_privilege('spa_app','public.stock_lots','INSERT') OR
    has_table_privilege('spa_app','public.stock_lots','UPDATE') OR
    has_table_privilege('spa_app','public.stock_lots','DELETE') OR
    has_column_privilege('spa_app','public.stock_lots','unit_cost_vnd','INSERT') OR
    has_column_privilege('spa_app','public.stock_lots','unit_cost_vnd','UPDATE') OR
    has_column_privilege('spa_app','public.stock_lots','supplier_lot_code','INSERT') OR
    has_column_privilege('spa_app','public.stock_lots','supplier_lot_code','UPDATE') THEN
  RAISE EXCEPTION 'stock_lots spa_app grants differ';
 END IF;

 -- Tenant B has a retail product with a valid price; tenant A cannot see it.
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Sale B','s-'||replace(b::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Sale User B','sale-b-'||b||'@example.test');
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,sale_price_vnd,created_by)
  VALUES (pb,b,'PB','Retail B','retail','ea',99000,ub);

 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Sale A','s-'||replace(a::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'Sale User A','sale-a-'||a||'@example.test');

 -- Consumables never carry a sale price.
 BEGIN
  INSERT INTO products (id,tenant_id,code,name,kind,base_unit,sale_price_vnd,created_by)
   VALUES (gen_random_uuid(),a,'CONS1','Consumable','consumable','ea',100,ua);
  RAISE EXCEPTION 'expected consumable sale price rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'products_sale_price_retail_only' THEN
   RAISE EXCEPTION 'consumable price diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- Sale price range is 0..2147483647.
 FOREACH got IN ARRAY ARRAY['-1','2147483648'] LOOP
  BEGIN
   INSERT INTO products (id,tenant_id,code,name,kind,base_unit,sale_price_vnd,created_by)
    VALUES (gen_random_uuid(),a,'RANGE'||got,'Out of range','retail','ea',got::bigint,ua);
   RAISE EXCEPTION 'expected sale price range rejection for %', got;
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
   IF state<>'23514' OR constraint_name<>'products_sale_price_range' THEN
    RAISE EXCEPTION 'range diagnostics for % are %, %', got, state, constraint_name;
   END IF;
  END;
 END LOOP;

 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,sale_price_vnd,created_by)
  VALUES (p_retail,a,'RETAIL1','Retail A','retail','ea',50000,ua);
 IF EXISTS (SELECT 1 FROM products WHERE id=pb) THEN
  RAISE EXCEPTION 'tenant A sees tenant B product';
 END IF;

 -- Tenant B cannot see or update tenant A's product price, even as the forced-RLS owner.
 PERFORM set_config('app.tenant_id', b::text, true);
 SELECT count(*) INTO row_count FROM products WHERE id=p_retail;
 IF row_count<>0 THEN RAISE EXCEPTION 'tenant B sees tenant A product'; END IF;
 UPDATE products SET sale_price_vnd=60000 WHERE id=p_retail;
 GET DIAGNOSTICS row_count=ROW_COUNT;
 IF row_count<>0 THEN RAISE EXCEPTION 'tenant B updated tenant A product price'; END IF;
 PERFORM set_config('app.tenant_id', a::text, true);
 IF (SELECT sale_price_vnd FROM products WHERE id=p_retail) IS DISTINCT FROM 50000 THEN
  RAISE EXCEPTION 'tenant A sale price changed from another tenant';
 END IF;

 INSERT INTO warehouses (id,tenant_id,name) VALUES (wa,a,'Sale Warehouse A1'),(wa2,a,'Sale Warehouse A2');
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,dest_warehouse_id,actor_kind,created_by) VALUES
  (doc_receipt,a,'RS-1','receipt','manual',wa,NULL,'user',ua),
  (doc_receipt2,a,'RS-2','receipt','manual',wa,NULL,'user',ua),
  (doc_transfer,a,'RS-3','transfer','manual',wa,wa2,'user',ua),
  (doc_disposal,a,'RS-4','disposal','manual',wa,NULL,'user',ua);

 -- A receipt with a cost creates the lot with its immutable cost and supplier lot code.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,
   quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,unit_cost_vnd,supplier_lot_code,created_by)
  VALUES (gen_random_uuid(),a,doc_receipt,1,wa,p_retail,'receipt','manual',
   5,'LC1','2031-06-01','ea',5,1,12000,'SUP-1',ua);
 IF NOT EXISTS (SELECT 1 FROM stock_lots WHERE tenant_id=a AND product_id=p_retail AND lot_code='LC1'
   AND expiry_date='2031-06-01' AND unit_cost_vnd=12000 AND supplier_lot_code='SUP-1') THEN
  RAISE EXCEPTION 'receipt did not create the lot with cost and supplier lot code';
 END IF;

 -- A second receipt for the same lot with a different cost is refused by stock_lots_cost_match.
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,
    quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,unit_cost_vnd,supplier_lot_code,created_by)
   VALUES (gen_random_uuid(),a,doc_receipt2,1,wa,p_retail,'receipt','manual',
    1,'LC1','2031-06-01','ea',1,1,13000,'SUP-1',ua);
  RAISE EXCEPTION 'expected lot cost mismatch';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'stock_lots_cost_match' THEN
   RAISE EXCEPTION 'lot cost mismatch diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- A receipt without cost into an existing lot that has a cost is rejected (null versus value).
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,
    quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
   VALUES (gen_random_uuid(),a,doc_receipt,4,wa,p_retail,'receipt','manual',
    1,'LC1','2031-06-01','ea',1,1,ua);
  RAISE EXCEPTION 'expected costless receipt into costed lot rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'stock_lots_cost_match' THEN
   RAISE EXCEPTION 'costless receipt into costed lot diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- A costless receipt creates a lot with null cost; a receipt with a cost into it is rejected (value versus null).
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,
   quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,doc_receipt,5,wa,p_retail,'receipt','manual',
   1,'LC0','2031-06-01','ea',1,1,ua);
 IF (SELECT unit_cost_vnd FROM stock_lots WHERE tenant_id=a AND product_id=p_retail AND lot_code='LC0') IS NOT NULL THEN
  RAISE EXCEPTION 'costless receipt did not leave the lot cost null';
 END IF;
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,
    quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,unit_cost_vnd,supplier_lot_code,created_by)
   VALUES (gen_random_uuid(),a,doc_receipt,6,wa,p_retail,'receipt','manual',
    1,'LC0','2031-06-01','ea',1,1,12000,'SUP-1',ua);
  RAISE EXCEPTION 'expected costed receipt into costless lot rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'stock_lots_cost_match' THEN
   RAISE EXCEPTION 'costed receipt into costless lot diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- The same lot with the same cost is accepted and leaves the stored cost unchanged.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,
   quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,unit_cost_vnd,supplier_lot_code,created_by)
  VALUES (gen_random_uuid(),a,doc_receipt2,2,wa,p_retail,'receipt','manual',
   1,'LC1','2031-06-01','ea',1,1,12000,'SUP-1',ua);
 IF (SELECT unit_cost_vnd FROM stock_lots WHERE tenant_id=a AND product_id=p_retail AND lot_code='LC1') IS DISTINCT FROM 12000 THEN
  RAISE EXCEPTION 'same-cost receipt changed the lot cost';
 END IF;

 -- A transfer keeps one lot row across warehouses with the same cost (transfer rows carry no cost).
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,
   quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  SELECT gen_random_uuid(),a,doc_transfer,1,v.warehouse_id,p_retail,v.kind,'manual',
   v.quantity,'LC1','2031-06-01','ea',abs(v.quantity),1,ua
   FROM (VALUES (wa,'transfer_out'::text,-2::numeric),(wa2,'transfer_in',2)) v(warehouse_id,kind,quantity)
   ORDER BY v.warehouse_id,v.kind;
 SELECT count(*) INTO row_count FROM stock_lots WHERE tenant_id=a AND product_id=p_retail AND lot_code='LC1';
 IF row_count<>1 THEN RAISE EXCEPTION 'transfer produced % lot rows', row_count; END IF;
 IF (SELECT unit_cost_vnd FROM stock_lots WHERE tenant_id=a AND product_id=p_retail AND lot_code='LC1') IS DISTINCT FROM 12000 OR
    (SELECT supplier_lot_code FROM stock_lots WHERE tenant_id=a AND product_id=p_retail AND lot_code='LC1') IS DISTINCT FROM 'SUP-1' THEN
  RAISE EXCEPTION 'transfer_in changed the lot cost or supplier lot code';
 END IF;

 -- Cost or supplier lot code only belongs to a receipt that names a lot.
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,
    quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,unit_cost_vnd,created_by)
   VALUES (gen_random_uuid(),a,doc_disposal,1,wa,p_retail,'disposal','manual',
    -1,'LC1','2031-06-01','ea',1,1,100,ua);
  RAISE EXCEPTION 'expected disposal cost rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'stock_movements_receipt_lot_meta' THEN
   RAISE EXCEPTION 'disposal cost diagnostics are %, %', state, constraint_name;
  END IF;
 END;
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,
    quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,unit_cost_vnd,created_by)
   VALUES (gen_random_uuid(),a,doc_receipt,3,wa,p_retail,'receipt','manual',
    1,'',NULL,'ea',1,1,100,ua);
  RAISE EXCEPTION 'expected lotless receipt cost rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'stock_movements_receipt_lot_meta' THEN
   RAISE EXCEPTION 'lotless receipt cost diagnostics are %, %', state, constraint_name;
  END IF;
 END;
END
$suite$;
ROLLBACK;
