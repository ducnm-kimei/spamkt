-- S8-05 migration 0084: tenant-scoped purchase orders and insert-only ledger links. Run as spa_migrator and roll back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 sa uuid := gen_random_uuid(); sb uuid := gen_random_uuid(); wa uuid := gen_random_uuid(); wa2 uuid := gen_random_uuid(); wb uuid := gen_random_uuid();
 pa uuid := gen_random_uuid(); pa2 uuid := gen_random_uuid(); pa3 uuid := gen_random_uuid(); pa4 uuid := gen_random_uuid(); pb uuid := gen_random_uuid();
 order_a uuid := gen_random_uuid(); order_b uuid := gen_random_uuid(); order_other uuid := gen_random_uuid();
 line_a uuid := gen_random_uuid(); line_a2 uuid := gen_random_uuid(); line_b uuid := gen_random_uuid(); line_other_product uuid := gen_random_uuid(); line_other_warehouse uuid := gen_random_uuid();
 doc_manual uuid := gen_random_uuid(); doc_purchase uuid := gen_random_uuid(); doc_purchase2 uuid := gen_random_uuid(); doc_stocktake uuid := gen_random_uuid(); doc_reversal uuid := gen_random_uuid(); original_movement uuid := gen_random_uuid();
 row_count int; got text; state text; constraint_name text; role_name text; privilege_name text; table_name text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 expected_columns text;
 expected_updates text;
 order_insert text;
 valid_line_id uuid := gen_random_uuid();
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 IF to_regclass('public.purchase_orders') IS NULL THEN RAISE EXCEPTION 'public.purchase_orders does not exist'; END IF;

 -- Catalog: exact ownership, RLS, policy, ordered columns, ACLs, constraints, indexes and truncate trigger.
 FOREACH table_name IN ARRAY ARRAY['purchase_orders','purchase_order_lines'] LOOP
  SELECT count(*) INTO row_count FROM pg_class WHERE oid=to_regclass('public.'||table_name)
   AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner)='spa_migrator';
  IF row_count<>1 THEN RAISE EXCEPTION '% owner or forced RLS differs',table_name; END IF;
  SELECT string_agg(polname||':'||polcmd::text||':'||polpermissive::text||':'||polroles::regrole[]::text||':'||pg_get_expr(polqual,polrelid)||':'||pg_get_expr(polwithcheck,polrelid),';')
   INTO got FROM pg_policy WHERE polrelid=to_regclass('public.'||table_name);
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '% policy is %',table_name,got; END IF;
  SELECT string_agg(attname,',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid=to_regclass('public.'||table_name) AND attnum>0 AND NOT attisdropped;
  expected_columns := CASE table_name WHEN 'purchase_orders' THEN 'id,tenant_id,code,supplier_id,warehouse_id,status,note,created_by,approved_by,approved_at,cancelled_by,cancelled_at,cancel_reason,closed_short,close_reason,completed_at,version,created_at,updated_at'
   ELSE 'id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity,received_quantity,created_at,updated_at' END;
  IF got IS DISTINCT FROM expected_columns THEN RAISE EXCEPTION '% columns are %',table_name,got; END IF;
  SELECT string_agg(pg_get_userbyid(x.grantee)||':'||x.privilege_type,',' ORDER BY pg_get_userbyid(x.grantee)||':'||x.privilege_type)
   INTO got FROM pg_class c,aclexplode(c.relacl) x WHERE c.oid=to_regclass('public.'||table_name) AND x.grantee<>c.relowner;
  expected_updates := CASE table_name WHEN 'purchase_orders' THEN 'spa_app:INSERT,spa_app:SELECT' ELSE 'spa_app:DELETE,spa_app:INSERT,spa_app:SELECT' END;
  IF got IS DISTINCT FROM expected_updates THEN RAISE EXCEPTION '% table ACL is %',table_name,got; END IF;
  SELECT string_agg(col.attname||':'||pg_get_userbyid(x.grantee)||':'||x.privilege_type,',' ORDER BY col.attname||':'||pg_get_userbyid(x.grantee)||':'||x.privilege_type)
   INTO got FROM pg_attribute col,aclexplode(col.attacl) x WHERE col.attrelid=to_regclass('public.'||table_name);
  expected_updates := CASE table_name WHEN 'purchase_orders' THEN 'approved_at:spa_app:UPDATE,approved_by:spa_app:UPDATE,cancel_reason:spa_app:UPDATE,cancelled_at:spa_app:UPDATE,cancelled_by:spa_app:UPDATE,close_reason:spa_app:UPDATE,closed_short:spa_app:UPDATE,completed_at:spa_app:UPDATE,note:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE'
   ELSE 'ordered_entered_quantity:spa_app:UPDATE,ordered_quantity:spa_app:UPDATE,ordered_unit:spa_app:UPDATE,ordered_unit_factor:spa_app:UPDATE,received_quantity:spa_app:UPDATE,updated_at:spa_app:UPDATE' END;
  IF got IS DISTINCT FROM expected_updates THEN RAISE EXCEPTION '% column ACL is %',table_name,got; END IF;
  SELECT string_agg(conname,',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid=to_regclass('public.'||table_name);
  expected_updates := CASE table_name WHEN 'purchase_orders' THEN 'purchase_orders_approved_by_fk,purchase_orders_approved_pair,purchase_orders_approved_status,purchase_orders_cancel_reason_length,purchase_orders_cancelled_at_matches_status,purchase_orders_cancelled_by_fk,purchase_orders_cancelled_fields,purchase_orders_close_reason_length,purchase_orders_closed_short_rule,purchase_orders_code_key,purchase_orders_code_length,purchase_orders_completed_at_matches_status,purchase_orders_created_by_fk,purchase_orders_id_warehouse_key,purchase_orders_note_length,purchase_orders_pkey,purchase_orders_status,purchase_orders_supplier_fk,purchase_orders_tenant_id_id_key,purchase_orders_warehouse_fk'
   ELSE 'purchase_order_lines_id_product_warehouse_key,purchase_order_lines_line_no_key,purchase_order_lines_line_no_range,purchase_order_lines_order_fk,purchase_order_lines_ordered_entered_quantity_positive,purchase_order_lines_ordered_quantity_positive,purchase_order_lines_ordered_unit_factor_positive,purchase_order_lines_ordered_unit_length,purchase_order_lines_pkey,purchase_order_lines_product_fk,purchase_order_lines_product_key,purchase_order_lines_received_quantity_range,purchase_order_lines_tenant_id_id_key' END;
  IF got IS DISTINCT FROM expected_updates THEN RAISE EXCEPTION '% constraints are %',table_name,got; END IF;
  SELECT string_agg(i.relname,',' ORDER BY i.relname COLLATE "C") INTO got FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid WHERE x.indrelid=to_regclass('public.'||table_name);
  expected_updates := CASE table_name WHEN 'purchase_orders' THEN 'purchase_orders_code_key,purchase_orders_id_warehouse_key,purchase_orders_pkey,purchase_orders_status_idx,purchase_orders_supplier_idx,purchase_orders_tenant_id_id_key,purchase_orders_warehouse_idx'
   ELSE 'purchase_order_lines_id_product_warehouse_key,purchase_order_lines_line_no_key,purchase_order_lines_pkey,purchase_order_lines_product_idx,purchase_order_lines_product_key,purchase_order_lines_tenant_id_id_key' END;
  IF got IS DISTINCT FROM expected_updates THEN RAISE EXCEPTION '% indexes are %',table_name,got; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid=to_regclass('public.'||table_name) AND t.tgname='no_truncate' AND t.tgenabled='O' AND pg_get_triggerdef(t.oid) LIKE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.%s FOR EACH STATEMENT EXECUTE FUNCTION %%refuse_truncate()',table_name)) THEN
   RAISE EXCEPTION '% no_truncate trigger differs',table_name;
  END IF;
 END LOOP;
 IF has_table_privilege('spa_app','public.purchase_orders','TRUNCATE') OR has_table_privilege('spa_app','public.purchase_orders','DELETE') OR has_table_privilege('spa_app','public.purchase_orders','UPDATE') OR
    has_table_privilege('spa_app','public.purchase_order_lines','TRUNCATE') THEN RAISE EXCEPTION 'spa_app table-level grants differ'; END IF;
 IF has_column_privilege('spa_app','public.stock_movements','purchase_order_line_id','INSERT') IS DISTINCT FROM true OR has_column_privilege('spa_app','public.stock_movements','purchase_order_line_id','UPDATE') THEN RAISE EXCEPTION 'ledger link grants differ'; END IF;
 FOREACH role_name IN ARRAY ARRAY['spa_gateway','spa_platform','spa_relay'] LOOP
  FOREACH table_name IN ARRAY ARRAY['purchase_orders','purchase_order_lines'] LOOP
   FOREACH privilege_name IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege(role_name,'public.'||table_name,privilege_name) THEN RAISE EXCEPTION '% has % on %',role_name,privilege_name,table_name; END IF;
   END LOOP;
   FOREACH privilege_name IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
    IF has_any_column_privilege(role_name,'public.'||table_name,privilege_name) THEN RAISE EXCEPTION '% has column % on %',role_name,privilege_name,table_name; END IF;
   END LOOP;
  END LOOP;
  FOREACH privilege_name IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
   IF has_column_privilege(role_name,'public.stock_movements','purchase_order_line_id',privilege_name) THEN RAISE EXCEPTION '% has % on ledger link',role_name,privilege_name; END IF;
  END LOOP;
 END LOOP;

 -- Tenant B fixtures first, then tenant A and same-tenant inventory fixtures.
 PERFORM set_config('app.tenant_id',b::text,true);
 INSERT INTO tenants(id,tenant_id,name,slug) VALUES(b,b,'Purchase B','p-'||replace(b::text,'-',''));
 INSERT INTO users(id,tenant_id,full_name,email) VALUES(ub,b,'Purchase User B','purchase-'||b||'@example.test');
 INSERT INTO suppliers(id,tenant_id,name) VALUES(sb,b,'Supplier B');
 INSERT INTO warehouses(id,tenant_id,name) VALUES(wb,b,'Warehouse B');
 INSERT INTO products(id,tenant_id,code,name,kind,base_unit,created_by) VALUES(pb,b,'POB','Product B','consumable','ea',ub);
 INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by) VALUES(order_b,b,'SAME-CODE',sb,wb,ub);
 INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(line_b,b,order_b,wb,1,pb,'ea',1,1,1);
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants(id,tenant_id,name,slug) VALUES(a,a,'Purchase A','p-'||replace(a::text,'-',''));
 INSERT INTO users(id,tenant_id,full_name,email) VALUES(ua,a,'Purchase User A','purchase-'||a||'@example.test');
 INSERT INTO suppliers(id,tenant_id,name) VALUES(sa,a,'Supplier A');
 INSERT INTO warehouses(id,tenant_id,name) VALUES(wa,a,'Warehouse A'),(wa2,a,'Warehouse A2');
 INSERT INTO products(id,tenant_id,code,name,kind,base_unit,created_by) VALUES
  (pa,a,'POA','Product A','consumable','ea',ua),(pa2,a,'POA2','Product A2','consumable','ea',ua),
  (pa3,a,'POA3','Product A3','consumable','ea',ua),(pa4,a,'POA4','Product A4','consumable','ea',ua);
 INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by) VALUES
  (order_a,a,'SAME-CODE',sa,wa,ua),(order_other,a,'OTHER',sa,wa2,ua);
 INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES
  (line_a,a,order_a,wa,1,pa,'ea',1,5,5),(line_a2,a,order_a,wa,2,pa2,'ea',1,4,4),
  (line_other_product,a,order_other,wa2,1,pa2,'ea',1,1,1),(line_other_warehouse,a,order_other,wa2,2,pa,'ea',1,1,1);
 INSERT INTO stock_documents(id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by) VALUES
  (doc_manual,a,'MANUAL-PO','receipt','manual',wa,'user',ua),(doc_purchase,a,'PURCHASE-PO','receipt','purchase_receipt',wa,'user',ua),
  (doc_purchase2,a,'PURCHASE-PO2','receipt','purchase_receipt',wa,'user',ua),(doc_stocktake,a,'STOCKTAKE-PO','stocktake','manual',wa,'user',ua);
 INSERT INTO stock_documents(id,tenant_id,code,kind,source,warehouse_id,reverses_document_id,actor_kind,created_by)
  VALUES(doc_reversal,a,'REVERSAL-PO','reversal','manual',wa,doc_manual,'user',ua);

 -- RLS, cross-tenant references and fail-closed missing context.
 PERFORM set_config('app.tenant_id',a::text,true);
 IF (SELECT count(*) FROM purchase_orders WHERE tenant_id=b)<>0 OR (SELECT count(*) FROM purchase_order_lines WHERE tenant_id=b)<>0 THEN RAISE EXCEPTION 'cross-tenant rows visible'; END IF;
 BEGIN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by) VALUES(gen_random_uuid(),b,'BAD',sb,wb,ub); RAISE EXCEPTION 'expected tenant WITH CHECK'; EXCEPTION WHEN insufficient_privilege THEN GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE; IF state<>'42501' THEN RAISE; END IF; END;
 FOR got IN SELECT v FROM (VALUES ('supplier'),('warehouse'),('created_by'),('approved_by'),('cancelled_by')) q(v) LOOP
  BEGIN
   IF got='supplier' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by) VALUES(gen_random_uuid(),a,'FK-SUP',sb,wa,ua);
   ELSIF got='warehouse' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by) VALUES(gen_random_uuid(),a,'FK-WH',sa,wb,ua);
   ELSIF got='approved_by' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,approved_by,approved_at,status) VALUES(gen_random_uuid(),a,'FK-APP',sa,wa,ua,ub,now(),'approved');
   ELSIF got='cancelled_by' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,cancelled_by,cancelled_at,cancel_reason,status) VALUES(gen_random_uuid(),a,'FK-CAN',sa,wa,ua,ub,now(),'cancel','cancelled');
   ELSE INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by) VALUES(gen_random_uuid(),a,'FK-CRE',sa,wa,ub); END IF;
   RAISE EXCEPTION 'expected order FK for %',got;
  EXCEPTION WHEN foreign_key_violation THEN GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE; IF state<>'23503' THEN RAISE; END IF; END;
 END LOOP;
 BEGIN INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(gen_random_uuid(),a,order_a,wa,9,pb,'ea',1,1,1); RAISE EXCEPTION 'expected product FK'; EXCEPTION WHEN foreign_key_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'purchase_order_lines_product_fk' THEN RAISE; END IF; END;
 BEGIN INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(gen_random_uuid(),a,order_b,wb,9,pa,'ea',1,1,1); RAISE EXCEPTION 'expected order FK'; EXCEPTION WHEN foreign_key_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'purchase_order_lines_order_fk' THEN RAISE; END IF; END;
 PERFORM set_config('app.tenant_id','',true);
 BEGIN PERFORM count(*) FROM purchase_orders; RAISE EXCEPTION 'expected missing tenant id'; EXCEPTION WHEN invalid_text_representation OR undefined_object THEN NULL; END;
 BEGIN PERFORM count(*) FROM purchase_order_lines; RAISE EXCEPTION 'expected missing tenant id'; EXCEPTION WHEN invalid_text_representation OR undefined_object THEN NULL; END;
 PERFORM set_config('app.tenant_id',a::text,true);

 -- Order defaults, uniqueness, shape and lifecycle checks.
 INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by) VALUES(valid_line_id,a,'DEFAULTS',sa,wa,ua);
 IF (SELECT status FROM purchase_orders WHERE id=valid_line_id)<>'draft' OR (SELECT version FROM purchase_orders WHERE id=valid_line_id)<>1 OR (SELECT closed_short FROM purchase_orders WHERE id=valid_line_id) THEN RAISE EXCEPTION 'purchase order defaults differ'; END IF;
 FOR got, constraint_name IN SELECT * FROM (VALUES
  ('status','purchase_orders_status'),('code-empty','purchase_orders_code_length'),('code-long','purchase_orders_code_length'),('note-long','purchase_orders_note_length'),
  ('approved-pair','purchase_orders_approved_pair'),('approved-status','purchase_orders_approved_status'),('cancelled-status','purchase_orders_cancelled_at_matches_status'),
  ('cancelled-draft','purchase_orders_cancelled_at_matches_status'),('cancelled-reason','purchase_orders_cancelled_fields'),('cancelled-user','purchase_orders_cancelled_fields'),
  ('cancel-reason-long','purchase_orders_cancel_reason_length'),('closed-approved','purchase_orders_closed_short_rule'),('closed-no-reason','purchase_orders_closed_short_rule'),
  ('close-reason-long','purchase_orders_close_reason_length'),('completed-missing-time','purchase_orders_completed_at_matches_status'),('completed-wrong-status','purchase_orders_completed_at_matches_status')
 ) cases(k,c) LOOP
  BEGIN
   IF got='status' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,approved_by,approved_at) VALUES(gen_random_uuid(),a,'BAD-STATUS',sa,wa,ua,'other',ua,now());
   ELSIF got='code-empty' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by) VALUES(gen_random_uuid(),a,'',sa,wa,ua);
   ELSIF got='code-long' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by) VALUES(gen_random_uuid(),a,repeat('x',31),sa,wa,ua);
   ELSIF got='note-long' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,note) VALUES(gen_random_uuid(),a,'BAD-NOTE',sa,wa,ua,repeat('x',1001));
   ELSIF got='approved-pair' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,approved_by) VALUES(gen_random_uuid(),a,'BAD-PAIR',sa,wa,ua,ua);
   ELSIF got='approved-status' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status) VALUES(gen_random_uuid(),a,'BAD-APPROVED',sa,wa,ua,'approved');
   ELSIF got='cancelled-status' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,cancelled_by,cancel_reason) VALUES(gen_random_uuid(),a,'BAD-CANCEL1',sa,wa,ua,'cancelled',ua,'x');
   ELSIF got='cancelled-draft' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,cancelled_at,cancelled_by,cancel_reason) VALUES(gen_random_uuid(),a,'BAD-CANCEL2',sa,wa,ua,now(),ua,'x');
   ELSIF got='cancelled-reason' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,cancelled_at,cancelled_by) VALUES(gen_random_uuid(),a,'BAD-CANCEL3',sa,wa,ua,'cancelled',now(),ua);
   ELSIF got='cancelled-user' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,cancelled_at,cancel_reason) VALUES(gen_random_uuid(),a,'BAD-CANCEL4',sa,wa,ua,'cancelled',now(),'x');
   ELSIF got='cancel-reason-long' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,cancelled_at,cancelled_by,cancel_reason) VALUES(gen_random_uuid(),a,'BAD-CANCEL5',sa,wa,ua,'cancelled',now(),ua,repeat('x',501));
   ELSIF got='closed-approved' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,approved_by,approved_at,closed_short,close_reason) VALUES(gen_random_uuid(),a,'BAD-CLOSE1',sa,wa,ua,'approved',ua,now(),true,'x');
   ELSIF got='closed-no-reason' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,approved_by,approved_at,completed_at,closed_short) VALUES(gen_random_uuid(),a,'BAD-CLOSE2',sa,wa,ua,'completed',ua,now(),now(),true);
   ELSIF got='close-reason-long' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,approved_by,approved_at,completed_at,closed_short,close_reason) VALUES(gen_random_uuid(),a,'BAD-CLOSE3',sa,wa,ua,'completed',ua,now(),now(),true,repeat('x',501));
   ELSIF got='completed-missing-time' THEN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,approved_by,approved_at) VALUES(gen_random_uuid(),a,'BAD-DONE1',sa,wa,ua,'completed',ua,now());
   ELSE INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,completed_at) VALUES(gen_random_uuid(),a,'BAD-DONE2',sa,wa,ua,now()); END IF;
   RAISE EXCEPTION 'expected order check %',constraint_name;
  EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS got=CONSTRAINT_NAME; IF got IS DISTINCT FROM constraint_name THEN RAISE EXCEPTION 'expected %, got %',constraint_name,got; END IF; END;
 END LOOP;
 BEGIN INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by) VALUES(gen_random_uuid(),a,'SAME-CODE',sa,wa,ua); RAISE EXCEPTION 'expected order code duplicate'; EXCEPTION WHEN unique_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'purchase_orders_code_key' THEN RAISE; END IF; END;
 INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,approved_by,approved_at,completed_at,closed_short,close_reason) VALUES
  (gen_random_uuid(),a,'LIFE-APP',sa,wa,ua,'approved',ua,now(),NULL,false,NULL),
  (gen_random_uuid(),a,'LIFE-PART',sa,wa,ua,'partially_received',ua,now(),NULL,false,NULL),
  (gen_random_uuid(),a,'LIFE-DONE',sa,wa,ua,'completed',ua,now(),now(),false,NULL),
  (gen_random_uuid(),a,'LIFE-SHORT',sa,wa,ua,'completed',ua,now(),now(),true,'short');
 INSERT INTO purchase_orders(id,tenant_id,code,supplier_id,warehouse_id,created_by,status,approved_by,approved_at,cancelled_by,cancelled_at,cancel_reason)
  VALUES(gen_random_uuid(),a,'LIFE-CANCEL',sa,wa,ua,'cancelled',ua,now(),ua,now(),'cancelled');

 -- Lines quantity/shape checks, unique keys, matching order warehouse, and allowed received equality.
  INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(valid_line_id,a,order_a,wa,10,pa4,'ea',1,5,5);
 UPDATE purchase_order_lines SET received_quantity=5 WHERE id=valid_line_id;
 FOR got, constraint_name IN SELECT * FROM (VALUES
  ('qty-zero','purchase_order_lines_ordered_quantity_positive'),('qty-negative','purchase_order_lines_ordered_quantity_positive'),
  ('entered-zero','purchase_order_lines_ordered_entered_quantity_positive'),('factor-zero','purchase_order_lines_ordered_unit_factor_positive'),
  ('received-negative','purchase_order_lines_received_quantity_range'),('received-high','purchase_order_lines_received_quantity_range'),
  ('line-zero','purchase_order_lines_line_no_range'),('line-high','purchase_order_lines_line_no_range'),
  ('unit-empty','purchase_order_lines_ordered_unit_length'),('unit-long','purchase_order_lines_ordered_unit_length')
 ) cases(k,c) LOOP
  BEGIN
   IF got IN ('qty-zero','qty-negative') THEN INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(gen_random_uuid(),a,order_a,wa,20,pa2,'ea',1,1,CASE got WHEN 'qty-zero' THEN 0 ELSE -1 END);
   ELSIF got='entered-zero' THEN INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(gen_random_uuid(),a,order_a,wa,20,pa2,'ea',1,0,1);
   ELSIF got='factor-zero' THEN INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(gen_random_uuid(),a,order_a,wa,20,pa2,'ea',0,1,1);
   ELSIF got IN ('received-negative','received-high') THEN INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity,received_quantity) VALUES(gen_random_uuid(),a,order_a,wa,20,pa2,'ea',1,1,1,CASE got WHEN 'received-negative' THEN -0.001 ELSE 1.001 END);
   ELSIF got IN ('line-zero','line-high') THEN INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(gen_random_uuid(),a,order_a,wa,CASE got WHEN 'line-zero' THEN 0 ELSE 101 END,pa3,'ea',1,1,1);
   ELSE INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(gen_random_uuid(),a,order_a,wa,20,pa2,CASE got WHEN 'unit-empty' THEN '' ELSE repeat('x',21) END,1,1,1); END IF;
   RAISE EXCEPTION 'expected line check %',constraint_name;
  EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS got=CONSTRAINT_NAME; IF got IS DISTINCT FROM constraint_name THEN RAISE EXCEPTION 'expected %, got %',constraint_name,got; END IF; END;
 END LOOP;
 BEGIN INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(gen_random_uuid(),a,order_a,wa,1,pa3,'ea',1,1,1); RAISE EXCEPTION 'expected duplicate line_no'; EXCEPTION WHEN unique_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'purchase_order_lines_line_no_key' THEN RAISE; END IF; END;
 BEGIN INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(gen_random_uuid(),a,order_a,wa,11,pa,'ea',1,1,1); RAISE EXCEPTION 'expected duplicate product'; EXCEPTION WHEN unique_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'purchase_order_lines_product_key' THEN RAISE; END IF; END;
 BEGIN INSERT INTO purchase_order_lines(id,tenant_id,purchase_order_id,warehouse_id,line_no,product_id,ordered_unit,ordered_unit_factor,ordered_entered_quantity,ordered_quantity) VALUES(gen_random_uuid(),a,order_a,wa2,30,pa3,'ea',1,1,1); RAISE EXCEPTION 'expected line order warehouse FK'; EXCEPTION WHEN foreign_key_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'purchase_order_lines_order_fk' THEN RAISE; END IF; END;

 -- Purchase receipt linkage is insert-only, matches product/warehouse, and updates the projection.
 INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by)
  VALUES(gen_random_uuid(),a,doc_purchase,1,wa,pa,'receipt','purchase_receipt',2,'ea',2,1,line_a,ua);
 IF (SELECT quantity FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='')<>2 THEN RAISE EXCEPTION 'purchase receipt did not update balance'; END IF;
 FOR got, constraint_name IN SELECT * FROM (VALUES
  ('manual-link','stock_movements_purchase_link_source'),('receipt-null','stock_movements_purchase_receipt_link'),
  ('stocktake-link','stock_movements_purchase_link_source'),('transfer-in-link','stock_movements_purchase_link_source')
 ) cases(k,c) LOOP
  BEGIN
   IF got='manual-link' THEN INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by) VALUES(gen_random_uuid(),a,doc_manual,2,wa,pa,'receipt','manual',1,'ea',1,1,line_a,ua);
   ELSIF got='receipt-null' THEN INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by) VALUES(gen_random_uuid(),a,doc_purchase2,1,wa,pa,'receipt','purchase_receipt',1,'ea',1,1,ua);
   ELSIF got='stocktake-link' THEN INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by) VALUES(gen_random_uuid(),a,doc_stocktake,1,wa,pa,'stocktake','manual',1,1,'ea',1,1,line_a,ua);
   ELSE INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by) VALUES(gen_random_uuid(),a,doc_manual,5,wa,pa,'transfer_in','manual',1,'ea',1,1,line_a,ua); END IF;
   RAISE EXCEPTION 'expected ledger link check %',constraint_name;
   EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS got=CONSTRAINT_NAME; IF got IS DISTINCT FROM constraint_name THEN RAISE EXCEPTION 'expected %, got %',constraint_name,got; END IF; END;
 END LOOP;
 BEGIN INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by) VALUES(gen_random_uuid(),a,doc_purchase2,2,wa,pa,'consumption','purchase_receipt',-1,'ea',1,1,line_a,ua); RAISE EXCEPTION 'expected purchase receipt consumption rejection'; EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name NOT IN ('stock_movements_purchase_link_source','stock_movements_purchase_receipt_link') THEN RAISE; END IF; END;
  BEGIN INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by) VALUES(gen_random_uuid(),a,doc_purchase2,2,wa,pa,'receipt','purchase_receipt',1,'ea',1,1,line_a2,ua); RAISE EXCEPTION 'expected linked product mismatch'; EXCEPTION WHEN foreign_key_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'stock_movements_purchase_order_line_fk' THEN RAISE; END IF; END;
 BEGIN INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by) VALUES(gen_random_uuid(),a,doc_purchase2,3,wa,pa,'receipt','purchase_receipt',1,'ea',1,1,line_other_warehouse,ua); RAISE EXCEPTION 'expected linked warehouse mismatch'; EXCEPTION WHEN foreign_key_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'stock_movements_purchase_order_line_fk' THEN RAISE; END IF; END;
  original_movement := gen_random_uuid();
  INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by) VALUES(original_movement,a,doc_manual,7,wa,pa,'receipt','manual',1,'ea',1,1,ua);
  IF (SELECT purchase_order_line_id FROM stock_movements WHERE document_id=doc_manual AND line_no=7) IS NOT NULL THEN RAISE EXCEPTION 'old-shape movement did not retain a NULL link'; END IF;
  BEGIN INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,reverses_movement_id,purchase_order_line_id,created_by) VALUES(gen_random_uuid(),a,doc_reversal,1,wa,pa,'reversal','manual',-1,'ea',1,1,original_movement,line_a,ua); RAISE EXCEPTION 'expected linked reversal rejection'; EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'stock_movements_purchase_link_source' THEN RAISE; END IF; END;
 BEGIN INSERT INTO stock_movements(id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,purchase_order_line_id,created_by) VALUES(gen_random_uuid(),a,doc_purchase2,4,wa,pa,'receipt','purchase_receipt',1,'ea',1,1,line_b,ua); RAISE EXCEPTION 'expected cross-tenant line FK'; EXCEPTION WHEN foreign_key_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'stock_movements_purchase_order_line_fk' THEN RAISE; END IF; END;
  BEGIN UPDATE stock_movements SET purchase_order_line_id=line_a WHERE tenant_id=a; RAISE EXCEPTION 'expected append-only update trigger'; EXCEPTION WHEN insufficient_privilege THEN GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE; IF state<>'42501' THEN RAISE; END IF; END;
  BEGIN DELETE FROM stock_movements WHERE tenant_id=a; RAISE EXCEPTION 'expected append-only delete trigger'; EXCEPTION WHEN insufficient_privilege THEN GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE; IF state<>'42501' THEN RAISE; END IF; END;
 IF (SELECT count(*) FROM pg_trigger WHERE tgrelid='public.stock_movements'::regclass AND NOT tgisinternal AND tgenabled='O')<>8 THEN RAISE EXCEPTION 'stock movement trigger set changed'; END IF;
 SELECT string_agg(tgname,',' ORDER BY tgname COLLATE "C") INTO got FROM pg_trigger WHERE tgrelid='public.stock_movements'::regclass AND NOT tgisinternal AND tgenabled='O';
 IF got<>'append_only,apply,no_truncate,prepare,product_lock,reversal_guard,sale_return_guard,transfer_pair' THEN RAISE EXCEPTION 'stock movement triggers are %',got; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid='public.stock_movements_purchase_order_line_idx'::regclass AND indpred IS NOT NULL AND pg_get_expr(indpred,indrelid) LIKE '%purchase_order_line_id IS NOT NULL%') THEN RAISE EXCEPTION 'purchase link index is not partial'; END IF;
 IF (SELECT count(*) FROM pg_constraint WHERE conrelid='public.stock_movements'::regclass AND conname IN ('stock_movements_purchase_order_line_fk','stock_movements_purchase_receipt_link','stock_movements_purchase_link_source') AND convalidated)<>3 THEN RAISE EXCEPTION 'purchase constraints are not validated'; END IF;

 -- Notification CHECK additions preserve all prior kinds and reject unknown values.
 INSERT INTO notifications(id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key) VALUES(gen_random_uuid(),a,ua,'inventory_alert',NULL,NULL,'inventory_alert:2030-01-07');
 BEGIN INSERT INTO notifications(id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key) VALUES(gen_random_uuid(),a,ua,'inventory_alert',NULL,NULL,'inventory_alert:2030-01-07'); RAISE EXCEPTION 'expected notification dedupe'; EXCEPTION WHEN unique_violation THEN NULL; END;
 FOREACH got IN ARRAY ARRAY['mention','assigned','queue','sla','appointment_pending','appointment_pending_overdue','appointment_assigned','appointment_proposal_failed','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused','campaign_ending','campaign_ended'] LOOP
  INSERT INTO notifications(id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key) VALUES(gen_random_uuid(),a,ua,got,NULL,NULL,'old:'||got);
 END LOOP;
 BEGIN INSERT INTO notifications(id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key) VALUES(gen_random_uuid(),a,ua,'inventory_other',NULL,NULL,'bad-kind'); RAISE EXCEPTION 'expected unknown notification kind'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO user_notification_settings(tenant_id,user_id,kinds_disabled) VALUES(a,ua,ARRAY['inventory_alert']);
 IF (SELECT kinds_disabled FROM user_notification_settings WHERE tenant_id=a AND user_id=ua)<>ARRAY['inventory_alert']::text[] THEN RAISE EXCEPTION 'inventory_alert setting was not stored'; END IF;
 BEGIN UPDATE user_notification_settings SET kinds_disabled=ARRAY['inventory_other'] WHERE tenant_id=a AND user_id=ua; RAISE EXCEPTION 'expected unknown disabled kind'; EXCEPTION WHEN check_violation THEN NULL; END;
END
$suite$;
ROLLBACK;
