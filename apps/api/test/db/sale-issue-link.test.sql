-- S25-03a (migration 0116): stock_documents.customer_order_id (sale_issue <-> order link) and
-- customer_orders.idempotency_key / request_hash. Run as spa_migrator in one transaction and always
-- roll back. spa_migrator cannot SET ROLE spa_app, so the spa_app column grants are asserted from the
-- catalog (has_column_privilege), as in inventory-sale-price-lot-cost.test.sql.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ua2 uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 br_a uuid := gen_random_uuid(); br_b uuid := gen_random_uuid();
 cu_a uuid := gen_random_uuid(); cu_b uuid := gen_random_uuid();
 ord_a uuid := gen_random_uuid(); ord_a2 uuid := gen_random_uuid(); ord_b uuid := gen_random_uuid();
 wa uuid := gen_random_uuid(); wb uuid := gen_random_uuid();
 doc_receipt uuid := gen_random_uuid(); doc_sale uuid := gen_random_uuid();
 got text; state text; constraint_name text; row_count int;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Catalog grants: both new column sets are INSERT-only for spa_app.
 IF NOT has_column_privilege('spa_app','public.stock_documents','customer_order_id','INSERT') OR
    has_column_privilege('spa_app','public.stock_documents','customer_order_id','UPDATE') THEN
  RAISE EXCEPTION 'stock_documents.customer_order_id grants differ';
 END IF;
 IF NOT has_column_privilege('spa_app','public.customer_orders','idempotency_key','INSERT') OR
    NOT has_column_privilege('spa_app','public.customer_orders','request_hash','INSERT') OR
    has_column_privilege('spa_app','public.customer_orders','idempotency_key','UPDATE') OR
    has_column_privilege('spa_app','public.customer_orders','request_hash','UPDATE') THEN
  RAISE EXCEPTION 'customer_orders idempotency column grants differ';
 END IF;

 -- Tenant B: one order and a warehouse.
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'SaleLink B','s-'||replace(b::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Link User B','link-b-'||b||'@example.test');
 INSERT INTO branches (id,tenant_id,name) VALUES (br_b,b,'Branch B');
 INSERT INTO customers (id,tenant_id,source) VALUES (cu_b,b,'manual');
 INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by) VALUES (ord_b,b,cu_b,br_b,ub);
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wb,b,'Link Warehouse B');

 -- Tenant A: two users, two orders, a warehouse and a receipt document.
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'SaleLink A','s-'||replace(a::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES
  (ua,a,'Link User A','link-a-'||a||'@example.test'),
  (ua2,a,'Link User A2','link-a2-'||a||'@example.test');
 INSERT INTO branches (id,tenant_id,name) VALUES (br_a,a,'Branch A');
 INSERT INTO customers (id,tenant_id,source) VALUES (cu_a,a,'manual');
 INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by) VALUES
  (ord_a,a,cu_a,br_a,ua),(ord_a2,a,cu_a,br_a,ua);
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wa,a,'Link Warehouse A');
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
  VALUES (doc_receipt,a,'SL-R1','receipt','manual',wa,'user',ua);

 -- A sale_issue document without an order is refused.
 BEGIN
  INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
   VALUES (gen_random_uuid(),a,'SL-X1','sale_issue','manual',wa,'user',ua);
  RAISE EXCEPTION 'expected sale_issue without order rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'stock_documents_sale_order_rule' THEN
   RAISE EXCEPTION 'sale_issue without order diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- A receipt document with an order is refused.
 BEGIN
  INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,customer_order_id)
   VALUES (gen_random_uuid(),a,'SL-X2','receipt','manual',wa,'user',ua,ord_a);
  RAISE EXCEPTION 'expected receipt with order rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'stock_documents_sale_order_rule' THEN
   RAISE EXCEPTION 'receipt with order diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- A reversal document with an order is refused (its reverses_document_id is set, so only the
 -- sale_order_rule can fail).
 BEGIN
  INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,reverses_document_id,customer_order_id)
   VALUES (gen_random_uuid(),a,'SL-X3','reversal','manual',wa,'user',ua,doc_receipt,ord_a);
  RAISE EXCEPTION 'expected reversal with order rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'stock_documents_sale_order_rule' THEN
   RAISE EXCEPTION 'reversal with order diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- A valid sale_issue document for the order.
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,customer_order_id)
  VALUES (doc_sale,a,'SL-S1','sale_issue','manual',wa,'user',ua,ord_a);
 SELECT count(*) INTO row_count FROM stock_documents WHERE tenant_id=a AND customer_order_id=ord_a AND kind='sale_issue';
 IF row_count <> 1 THEN RAISE EXCEPTION 'expected one sale_issue document, got %', row_count; END IF;

 -- A second sale_issue document for the same order is refused.
 BEGIN
  INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,customer_order_id)
   VALUES (gen_random_uuid(),a,'SL-S2','sale_issue','manual',wa,'user',ua,ord_a);
  RAISE EXCEPTION 'expected duplicate sale_issue rejection';
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23505' OR constraint_name<>'stock_documents_sale_order_key' THEN
   RAISE EXCEPTION 'duplicate sale_issue diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- A different order of the same tenant still takes its own sale_issue document.
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,customer_order_id)
  VALUES (gen_random_uuid(),a,'SL-S3','sale_issue','manual',wa,'user',ua,ord_a2);

 -- A tenant A document cannot point at tenant B's order.
 BEGIN
  INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,customer_order_id)
   VALUES (gen_random_uuid(),a,'SL-S4','sale_issue','manual',wa,'user',ua,ord_b);
  RAISE EXCEPTION 'expected cross-tenant order rejection';
 EXCEPTION WHEN foreign_key_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23503' OR constraint_name<>'stock_documents_customer_order_fk' THEN
   RAISE EXCEPTION 'cross-tenant order diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- The order that has a sale_issue document cannot be deleted (RESTRICT; the order is not deletable
 -- by spa_app anyway, the FK is the second line of defence).
 BEGIN
  DELETE FROM customer_orders WHERE tenant_id=a AND id=ord_a;
  RAISE EXCEPTION 'expected order delete rejection';
 EXCEPTION WHEN foreign_key_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23503' THEN
   RAISE EXCEPTION 'order delete diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- idempotency_key without request_hash (and the reverse) breaks the pair CHECK.
 BEGIN
  INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by,idempotency_key)
   VALUES (gen_random_uuid(),a,cu_a,br_a,ua,'key-only');
  RAISE EXCEPTION 'expected key without hash rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'customer_orders_idempotency_pair' THEN
   RAISE EXCEPTION 'key without hash diagnostics are %, %', state, constraint_name;
  END IF;
 END;
 BEGIN
  INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by,request_hash)
   VALUES (gen_random_uuid(),a,cu_a,br_a,ua,'hash-only');
  RAISE EXCEPTION 'expected hash without key rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'customer_orders_idempotency_pair' THEN
   RAISE EXCEPTION 'hash without key diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- A 101-character key, a 101-character hash and an empty key break the length CHECKs.
 BEGIN
  INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by,idempotency_key,request_hash)
   VALUES (gen_random_uuid(),a,cu_a,br_a,ua,repeat('k',101),'h');
  RAISE EXCEPTION 'expected long key rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'customer_orders_idempotency_key_length' THEN
   RAISE EXCEPTION 'long key diagnostics are %, %', state, constraint_name;
  END IF;
 END;
 BEGIN
  INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by,idempotency_key,request_hash)
   VALUES (gen_random_uuid(),a,cu_a,br_a,ua,'k',repeat('h',101));
  RAISE EXCEPTION 'expected long hash rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'customer_orders_request_hash_length' THEN
   RAISE EXCEPTION 'long hash diagnostics are %, %', state, constraint_name;
  END IF;
 END;
 BEGIN
  INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by,idempotency_key,request_hash)
   VALUES (gen_random_uuid(),a,cu_a,br_a,ua,'','h');
  RAISE EXCEPTION 'expected empty key rejection';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23514' OR constraint_name<>'customer_orders_idempotency_key_length' THEN
   RAISE EXCEPTION 'empty key diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- A 100-character key is accepted; the same key by the same user is a unique violation.
 INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by,idempotency_key,request_hash)
  VALUES (gen_random_uuid(),a,cu_a,br_a,ua,repeat('k',100),'h1');
 BEGIN
  INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by,idempotency_key,request_hash)
   VALUES (gen_random_uuid(),a,cu_a,br_a,ua,repeat('k',100),'h2');
  RAISE EXCEPTION 'expected duplicate key rejection';
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME;
  IF state<>'23505' OR constraint_name<>'customer_orders_idempotency_key' THEN
   RAISE EXCEPTION 'duplicate key diagnostics are %, %', state, constraint_name;
  END IF;
 END;

 -- The same key by another user of the tenant is fine; null keys repeat freely.
 INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by,idempotency_key,request_hash)
  VALUES (gen_random_uuid(),a,cu_a,br_a,ua2,repeat('k',100),'h3');
 INSERT INTO customer_orders (id,tenant_id,customer_id,branch_id,created_by) VALUES
  (gen_random_uuid(),a,cu_a,br_a,ua),(gen_random_uuid(),a,cu_a,br_a,ua);
 SELECT count(*) INTO row_count FROM customer_orders WHERE tenant_id=a AND created_by=ua AND idempotency_key IS NULL;
 IF row_count < 2 THEN RAISE EXCEPTION 'null idempotency keys must repeat, got %', row_count; END IF;
END
$suite$;
ROLLBACK;
