-- S33-03a (migration 0140): stock kind 'sale_return' (order link, sign, catalog) and the guard
-- stock_movements_sale_return_guard. Run as spa_migrator in one transaction and always roll back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 br_a uuid := gen_random_uuid(); br_b uuid := gen_random_uuid();
 cu_a uuid := gen_random_uuid(); cu_b uuid := gen_random_uuid();
 ord_a uuid := gen_random_uuid(); ord_cancel uuid := gen_random_uuid();
 ord_rev uuid := gen_random_uuid(); ord_b uuid := gen_random_uuid();
 wa uuid := gen_random_uuid(); wa2 uuid := gen_random_uuid();
 pa uuid := gen_random_uuid(); pa2 uuid := gen_random_uuid();
 doc_receipt uuid := gen_random_uuid(); doc_receipt2 uuid := gen_random_uuid();
 doc_sale uuid := gen_random_uuid(); doc_sale_cancel uuid := gen_random_uuid(); doc_sale_rev uuid := gen_random_uuid();
 ret1 uuid := gen_random_uuid(); ret2 uuid := gen_random_uuid(); ret_cancel uuid := gen_random_uuid();
 rev_sale uuid := gen_random_uuid(); rev_receipt uuid := gen_random_uuid();
 mv_sale_rev uuid := gen_random_uuid(); mv_receipt2 uuid := gen_random_uuid();
 r record; got text; state text; constraint_name text; row_count int; before_qty numeric; after_qty numeric;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Catalog: AFTER INSERT FOR EACH ROW (tgtype 5) with a WHEN clause, invoker function, no PUBLIC ACL.
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.stock_movements'::regclass
   AND tgname='sale_return_guard' AND tgtype=5 AND tgenabled='O' AND tgqual IS NOT NULL
   AND tgfoid=to_regprocedure('public.stock_movements_sale_return_guard()')) THEN
  RAISE EXCEPTION 'sale_return_guard is not AFTER INSERT FOR EACH ROW with a WHEN clause';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid=to_regprocedure('public.stock_movements_sale_return_guard()')
   AND NOT p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp']::text[]
   AND p.proacl IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee=0)) THEN
  RAISE EXCEPTION 'function stock_movements_sale_return_guard differs';
 END IF;
 SELECT pg_get_indexdef(to_regclass('public.stock_documents_sale_return_idx')) INTO got;
 IF got IS NULL OR got NOT LIKE '%(tenant_id, customer_order_id) WHERE (kind = ''sale_return''::text)' OR got LIKE 'CREATE UNIQUE%' THEN
  RAISE EXCEPTION 'stock_documents_sale_return_idx is %', got;
 END IF;

 -- Tenant B: one order.
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'SaleReturn B','s-'||replace(b::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Return User B','return-b-'||b||'@example.test');
 INSERT INTO branches (id,tenant_id,name) VALUES (br_b,b,'Branch B');
 INSERT INTO customers (id,tenant_id,source) VALUES (cu_b,b,'manual');
 INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by) VALUES (ord_b,b,cu_b,br_b,ub);

 -- Tenant A: stock L1 10 and L2 10 of product pa; ord_a sold L1 2 and L2 1.
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'SaleReturn A','s-'||replace(a::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'Return User A','return-a-'||a||'@example.test');
 INSERT INTO branches (id,tenant_id,name) VALUES (br_a,a,'Branch A');
 INSERT INTO customers (id,tenant_id,source) VALUES (cu_a,a,'manual');
 INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by) VALUES
  (ord_a,a,cu_a,br_a,ua),(ord_cancel,a,cu_a,br_a,ua),(ord_rev,a,cu_a,br_a,ua);
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by) VALUES
  (pa,a,'SR1','Return product 1','retail','ea',ua),(pa2,a,'SR2','Return product 2','retail','ea',ua);
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wa,a,'Return Warehouse 1'),(wa2,a,'Return Warehouse 2');
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,customer_order_id) VALUES
  (doc_receipt,a,'SR-R1','receipt','manual',wa,'user',ua,NULL),
  (doc_receipt2,a,'SR-R2','receipt','manual',wa,'user',ua,NULL),
  (doc_sale,a,'SR-S1','sale_issue','manual',wa,'user',ua,ord_a),
  (doc_sale_cancel,a,'SR-S2','sale_issue','manual',wa,'user',ua,ord_cancel),
  (doc_sale_rev,a,'SR-S3','sale_issue','manual',wa,'user',ua,ord_rev);
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by) VALUES
  (gen_random_uuid(),a,doc_receipt,1,wa,pa,'receipt','manual',10,'L1','ea',10,1,ua),
  (gen_random_uuid(),a,doc_receipt,2,wa,pa,'receipt','manual',10,'L2','ea',10,1,ua),
  (mv_receipt2,a,doc_receipt2,1,wa,pa2,'receipt','manual',5,'L1','ea',5,1,ua);
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by) VALUES
  (gen_random_uuid(),a,doc_sale,1,wa,pa,'sale_issue','manual',-2,'L1','ea',2,1,ua),
  (gen_random_uuid(),a,doc_sale,2,wa,pa,'sale_issue','manual',-1,'L2','ea',1,1,ua),
  (gen_random_uuid(),a,doc_sale_cancel,1,wa,pa,'sale_issue','manual',-1,'L1','ea',1,1,ua),
  (mv_sale_rev,a,doc_sale_rev,1,wa,pa,'sale_issue','manual',-1,'L1','ea',1,1,ua);

 -- An order takes any number of sale_return documents.
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,reason_code,customer_order_id) VALUES
  (ret1,a,'SR-T1','sale_return','manual',wa,'user',ua,'customer_return',ord_a),
  (ret2,a,'SR-T2','sale_return','manual',wa,'user',ua,'customer_return',ord_a),
  (ret_cancel,a,'SR-T3','sale_return','manual',wa,'user',ua,'customer_return',ord_cancel);

 -- The order link: required on a sale_return, refused on a receipt, never another tenant's order.
 FOR r IN SELECT * FROM (VALUES
  ('sale_return without order','sale_return',NULL::uuid,'23514','stock_documents_sale_order_rule'),
  ('receipt with order','receipt',ord_a,'23514','stock_documents_sale_order_rule'),
  ('sale_return of another tenant''s order','sale_return',ord_b,'23503','stock_documents_customer_order_fk')
 ) AS v(label,kind,order_id,expected_state,expected_constraint) LOOP
  state := NULL; constraint_name := NULL;
  BEGIN
   INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,customer_order_id)
    VALUES (gen_random_uuid(),a,'SR-X1',r.kind,'manual',wa,'user',ua,r.order_id);
  EXCEPTION WHEN check_violation OR foreign_key_violation THEN
   GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  END;
  IF state IS DISTINCT FROM r.expected_state OR constraint_name IS DISTINCT FROM r.expected_constraint THEN
   RAISE EXCEPTION '%: got %, %', r.label, state, constraint_name;
  END IF;
 END LOOP;

 SELECT quantity INTO before_qty FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='L1';

 -- One statement whose lines are each within the sale but together exceed it (1 + 2 > 2).
 state := NULL; constraint_name := NULL;
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by) VALUES
   (gen_random_uuid(),a,ret1,1,wa,pa,'sale_return','manual',1,'L1','ea',1,1,ua),
   (gen_random_uuid(),a,ret1,2,wa,pa,'sale_return','manual',2,'L1','ea',2,1,ua);
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
 END;
 IF state IS DISTINCT FROM '23514' OR constraint_name IS DISTINCT FROM 'stock_movements_sale_return_exceeded' THEN
  RAISE EXCEPTION 'one statement over the sold quantity: got %, %', state, constraint_name;
 END IF;

 -- L1 1, then L1 1 on the second document: everything sold from L1 is back, nothing more.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,ret1,1,wa,pa,'sale_return','manual',1,'L1','ea',1,1,ua);
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,ret2,1,wa,pa,'sale_return','manual',1,'L1','ea',1,1,ua);
 SELECT quantity INTO after_qty FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='L1';
 IF after_qty IS DISTINCT FROM before_qty + 2 THEN
  RAISE EXCEPTION 'L1 balance went from % to %, expected +2', before_qty, after_qty;
 END IF;

 UPDATE customer_orders SET status='cancelled', cancel_reason='Test cancel' WHERE tenant_id=a AND id=ord_cancel;

 -- Refused lines. L2 still has 1 returnable, so only the named rule can fail in the L2 rows.
 FOR r IN SELECT * FROM (VALUES
  ('L1 over the sold quantity',ret2,wa,pa,'L1',1::numeric,NULL::bigint,'stock_movements_sale_return_exceeded'),
  ('L2 over the sold quantity',ret2,wa,pa,'L2',1.001,NULL,'stock_movements_sale_return_exceeded'),
  ('lot not sold',ret2,wa,pa,'L9',1,NULL,'stock_movements_sale_return_exceeded'),
  ('no lot',ret2,wa,pa,'',1,NULL,'stock_movements_sale_return_exceeded'),
  ('other warehouse',ret2,wa2,pa,'L2',1,NULL,'stock_movements_sale_return_exceeded'),
  ('product not sold',ret2,wa,pa2,'L1',1,NULL,'stock_movements_sale_return_exceeded'),
  ('negative quantity',ret2,wa,pa,'L2',-1,NULL,'stock_movements_quantity_sign'),
  ('zero quantity',ret2,wa,pa,'L2',0,NULL,'stock_movements_quantity_sign'),
  ('line on a receipt document',doc_receipt,wa,pa,'L2',1,NULL,'stock_movements_sale_return_document'),
  ('line on the sale document',doc_sale,wa,pa,'L2',1,NULL,'stock_movements_sale_return_document'),
  ('line with a cost',ret2,wa,pa,'L2',1,1000,'stock_movements_receipt_lot_meta'),
  ('cancelled order',ret_cancel,wa,pa,'L1',1,NULL,'stock_movements_sale_return_order_active')
 ) AS v(label,document_id,warehouse_id,product_id,lot_code,quantity,cost,expected_constraint) LOOP
  state := NULL; constraint_name := NULL;
  BEGIN
   INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,unit_cost_vnd,created_by)
    VALUES (gen_random_uuid(),a,r.document_id,50,r.warehouse_id,r.product_id,'sale_return','manual',r.quantity,r.lot_code,'ea',1,1,r.cost,ua);
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  END;
  IF state IS DISTINCT FROM '23514' OR constraint_name IS DISTINCT FROM r.expected_constraint THEN
   RAISE EXCEPTION '%: got %, %', r.label, state, constraint_name;
  END IF;
 END LOOP;
 SELECT count(*) INTO row_count FROM stock_movements WHERE tenant_id=a AND kind='sale_return';
 IF row_count <> 2 THEN RAISE EXCEPTION 'refused returns left rows: %', row_count; END IF;

 -- The other lot of the same order still takes its own return.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,ret2,2,wa,pa,'sale_return','manual',1,'L2','ea',1,1,ua);

 -- Reversals are untouched by the guard: a sale of an order without returns, and a receipt.
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,reverses_document_id) VALUES
  (rev_sale,a,'SR-V1','reversal','manual',wa,'user',ua,doc_sale_rev),
  (rev_receipt,a,'SR-V2','reversal','manual',wa,'user',ua,doc_receipt2);
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,reverses_movement_id,created_by) VALUES
  (gen_random_uuid(),a,rev_sale,1,wa,pa,'reversal','manual',1,'L1','ea',1,1,mv_sale_rev,ua),
  (gen_random_uuid(),a,rev_receipt,1,wa,pa2,'reversal','manual',-5,'L1','ea',5,1,mv_receipt2,ua);
 SELECT count(*) INTO row_count FROM stock_movements WHERE tenant_id=a AND kind='reversal';
 IF row_count <> 2 THEN RAISE EXCEPTION 'expected two reversal lines, got %', row_count; END IF;
END
$suite$;
ROLLBACK;
