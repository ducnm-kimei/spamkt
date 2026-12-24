-- S8-04b migration 0082: append-only stock ledger lines and deferred transfer pairing.
-- Run as spa_migrator in one transaction and always roll back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 sa uuid := gen_random_uuid(); sb uuid := gen_random_uuid();
 pa uuid := gen_random_uuid(); pa2 uuid := gen_random_uuid(); pb uuid := gen_random_uuid();
 wa uuid := gen_random_uuid(); wa2 uuid := gen_random_uuid(); wb uuid := gen_random_uuid();
 appt uuid := gen_random_uuid(); apptb uuid := gen_random_uuid();
 doc uuid := gen_random_uuid(); transfer_doc uuid := gen_random_uuid(); docb uuid := gen_random_uuid();
 issue uuid := gen_random_uuid(); issueb uuid := gen_random_uuid();
 movement uuid := gen_random_uuid(); reversal_target uuid := gen_random_uuid();
 base jsonb; patch jsonb; r record; got text; n int; code text; cname text; stmt text; role_name text; privilege_name text; expected_constraint text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Exact owner, forced RLS, policy, columns, ACL, INSERT columns, checks, indexes and triggers.
 SELECT count(*) INTO n FROM pg_class
  WHERE oid = 'public.stock_movements'::regclass AND relrowsecurity AND relforcerowsecurity
   AND pg_get_userbyid(relowner) = 'spa_migrator';
 IF n <> 1 THEN RAISE EXCEPTION 'stock_movements owner or ENABLE/FORCE RLS differs'; END IF;
 SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
  polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
  INTO got FROM pg_policy WHERE polrelid = 'public.stock_movements'::regclass;
 IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION 'stock_movements policies are %', got; END IF;
 SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
  WHERE attrelid = 'public.stock_movements'::regclass AND attnum > 0 AND NOT attisdropped;
 IF got IS DISTINCT FROM 'id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,appointment_id,pending_issue_id,reverses_movement_id,created_by,created_at,purchase_order_line_id,unit_cost_vnd,supplier_lot_code' THEN
  RAISE EXCEPTION 'stock_movements columns are %', got;
 END IF;
 SELECT string_agg(pg_get_userbyid(x.grantee) || ':' || x.privilege_type, ',' ORDER BY pg_get_userbyid(x.grantee) || ':' || x.privilege_type)
  INTO got FROM pg_class c, aclexplode(c.relacl) x
  WHERE c.oid = 'public.stock_movements'::regclass AND x.grantee <> c.relowner;
 IF got IS DISTINCT FROM 'spa_app:SELECT' THEN RAISE EXCEPTION 'stock_movements table ACL is %', got; END IF;
 SELECT string_agg(col.attname || ':' || pg_get_userbyid(x.grantee) || ':' || x.privilege_type, ','
   ORDER BY col.attname || ':' || pg_get_userbyid(x.grantee) || ':' || x.privilege_type)
  INTO got FROM pg_attribute col, aclexplode(col.attacl) x
  WHERE col.attrelid = 'public.stock_movements'::regclass;
 IF got IS DISTINCT FROM 'appointment_id:spa_app:INSERT,counted_quantity:spa_app:INSERT,created_by:spa_app:INSERT,document_id:spa_app:INSERT,entered_quantity:spa_app:INSERT,entered_unit:spa_app:INSERT,expiry_date:spa_app:INSERT,id:spa_app:INSERT,kind:spa_app:INSERT,line_no:spa_app:INSERT,lot_code:spa_app:INSERT,pending_issue_id:spa_app:INSERT,product_id:spa_app:INSERT,purchase_order_line_id:spa_app:INSERT,quantity:spa_app:INSERT,reverses_movement_id:spa_app:INSERT,source:spa_app:INSERT,supplier_lot_code:spa_app:INSERT,tenant_id:spa_app:INSERT,unit_cost_vnd:spa_app:INSERT,unit_factor:spa_app:INSERT,warehouse_id:spa_app:INSERT' THEN
  RAISE EXCEPTION 'stock_movements column ACL is %', got;
 END IF;
 SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got
  FROM pg_constraint WHERE conrelid = 'public.stock_movements'::regclass;
 IF got IS DISTINCT FROM 'stock_movements_auto_source,stock_movements_counted_nonneg,stock_movements_counted_rule,stock_movements_created_by_fk,stock_movements_document_fk,stock_movements_document_line_key,stock_movements_entered_unit_length,stock_movements_expiry_needs_lot,stock_movements_kind,stock_movements_line_no_range,stock_movements_lot_code_length,stock_movements_pending_issue_fk,stock_movements_pending_issue_source,stock_movements_pkey,stock_movements_product_fk,stock_movements_purchase_link_source,stock_movements_purchase_order_line_fk,stock_movements_purchase_receipt_link,stock_movements_quantity_sign,stock_movements_receipt_lot_meta,stock_movements_reversal_rule,stock_movements_reverses_fk,stock_movements_source,stock_movements_supplier_lot_code_length,stock_movements_tenant_id_id_key,stock_movements_unit_cost_range,stock_movements_unit_factor_positive,stock_movements_warehouse_fk,transfer_pair' THEN
  RAISE EXCEPTION 'stock_movements constraints are %', got;
 END IF;
 SELECT count(*) INTO n FROM pg_index WHERE indrelid = 'public.stock_movements'::regclass;
 IF n <> 11 THEN RAISE EXCEPTION 'stock_movements has % indexes, expected 11', n; END IF;
 SELECT string_agg(i.relname, ',' ORDER BY i.relname COLLATE "C") INTO got
  FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
  WHERE x.indrelid = 'public.stock_movements'::regclass;
 IF got IS DISTINCT FROM 'stock_movements_auto_deduct_key,stock_movements_document_line_key,stock_movements_kind_idx,stock_movements_pkey,stock_movements_product_idx,stock_movements_purchase_order_line_idx,stock_movements_retry_key,stock_movements_reverses_key,stock_movements_stocktake_key,stock_movements_tenant_id_id_key,stock_movements_warehouse_idx' THEN
  RAISE EXCEPTION 'stock_movements indexes are %',got;
 END IF;
 SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") INTO got FROM pg_trigger
  WHERE tgrelid = 'public.stock_movements'::regclass AND NOT tgisinternal AND tgenabled = 'O';
  IF got IS DISTINCT FROM 'append_only,apply,no_truncate,prepare,product_lock,reversal_guard,sale_return_guard,transfer_pair' THEN RAISE EXCEPTION 'stock_movements triggers are %', got; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.products'::regclass AND tgname = 'base_unit_guard' AND tgenabled = 'O') THEN
  RAISE EXCEPTION 'products base_unit_guard trigger missing';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.products'::regclass AND tgname = 'base_unit_guard'
   AND tgfoid = 'public.products_base_unit_guard()'::regprocedure) THEN
  RAISE EXCEPTION 'products base_unit_guard function differs';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.stock_movements'::regclass AND tgname = 'product_lock'
   AND tgfoid = 'public.stock_movements_product_lock()'::regprocedure) OR
    NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.stock_movements'::regclass AND tgname = 'reversal_guard'
   AND tgfoid = 'public.stock_movements_reversal_guard()'::regprocedure) THEN
  RAISE EXCEPTION 'stock movement BEFORE INSERT trigger functions differ';
 END IF;
 FOR r IN SELECT p.proname, p.prosecdef, p.proconfig FROM pg_proc p
  WHERE p.oid IN ('public.stock_transfer_pair_check()'::regprocedure, 'public.products_base_unit_guard()'::regprocedure,
   'public.stock_movements_reversal_guard()'::regprocedure, 'public.stock_movements_product_lock()'::regprocedure,
   'public.stock_movements_sale_return_guard()'::regprocedure)
 LOOP
  IF r.prosecdef OR r.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[] THEN
   RAISE EXCEPTION '% function security/config differs: %, %', r.proname, r.prosecdef, r.proconfig;
  END IF;
 END LOOP;
 FOREACH role_name IN ARRAY ARRAY['spa_app','spa_gateway','spa_platform','spa_relay'] LOOP
  IF has_function_privilege(role_name,'public.stock_transfer_pair_check()','EXECUTE') OR
     has_function_privilege(role_name,'public.products_base_unit_guard()','EXECUTE') OR
     has_function_privilege(role_name,'public.stock_movements_reversal_guard()','EXECUTE') OR
     has_function_privilege(role_name,'public.stock_movements_product_lock()','EXECUTE') OR
     has_function_privilege(role_name,'public.stock_movements_sale_return_guard()','EXECUTE') THEN
   RAISE EXCEPTION 'trigger functions have runtime EXECUTE for %',role_name;
  END IF;
 END LOOP;
 IF has_table_privilege('spa_app','public.stock_movements','UPDATE') OR
    has_table_privilege('spa_app','public.stock_movements','DELETE') OR
    has_column_privilege('spa_app','public.stock_movements','created_at','INSERT') THEN
  RAISE EXCEPTION 'stock_movements append-only grants differ';
 END IF;
 FOREACH role_name IN ARRAY ARRAY['spa_gateway','spa_platform','spa_relay'] LOOP
  FOREACH privilege_name IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
   IF has_table_privilege(role_name,'public.stock_movements',privilege_name) OR
      (privilege_name IN ('SELECT','INSERT','UPDATE','REFERENCES') AND
       has_any_column_privilege(role_name,'public.stock_movements',privilege_name)) THEN
    RAISE EXCEPTION 'stock_movements grants % to %',privilege_name,role_name;
   END IF;
  END LOOP;
 END LOOP;

 -- Fixture parents in each tenant, including a real pending issue for the composite FK probes.
 PERFORM set_config('app.tenant_id',b::text,true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Movement B','m-' || replace(b::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Movement User B','movement-' || b || '@example.test');
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Movement Branch B');
 INSERT INTO customers (id,tenant_id,source) VALUES (cb,b,'manual');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (sb,b,'Movement Service B',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (b,bb,sb);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (b,bb,ub);
 INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (apptb,b,cb,bb,sb,ub,'2030-01-07 03:00+00','2030-01-07 04:00+00','2030-01-07 04:15+00','completed','staff',ub);
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by) VALUES (pb,b,'MB','Movement B','consumable','hop',ub);
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wb,b,'Movement Warehouse B');
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
  VALUES (docb,b,'PN-20300107-0001','receipt','manual',wb,'user',ub);
 INSERT INTO stock_pending_issues (id,tenant_id,appointment_id,product_id,warehouse_id,shortage_quantity,reason_code,source_document_id)
  VALUES (issueb,b,apptb,pb,wb,1,'insufficient_stock',docb);

 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Movement A','m-' || replace(a::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'Movement User A','movement-' || a || '@example.test');
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Movement Branch A');
 INSERT INTO customers (id,tenant_id,source) VALUES (ca,a,'manual');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (sa,a,'Movement Service A',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (a,ba,sa);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (a,ba,ua);
 INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (appt,a,ca,ba,sa,ua,'2030-01-07 03:00+00','2030-01-07 04:00+00','2030-01-07 04:15+00','completed','staff',ua);
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
  VALUES (pa,a,'MA','Movement A','consumable','hop',ua),(pa2,a,'MA2','Movement A2','consumable','hop',ua);
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wa,a,'Movement Warehouse A'),(wa2,a,'Movement Warehouse A2');
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
  VALUES (doc,a,'PN-20300107-0001','receipt','manual',wa,'user',ua);
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,dest_warehouse_id,actor_kind,created_by)
  VALUES (transfer_doc,a,'CK-20300107-0001','transfer','manual',wa,wa2,'user',ua);
 INSERT INTO stock_pending_issues (id,tenant_id,appointment_id,product_id,warehouse_id,shortage_quantity,reason_code,source_document_id)
  VALUES (issue,a,appt,pa,wa,1,'insufficient_stock',doc);

 -- Sign rules: positive receipts and consumption/disposal negatives are legal; the five listed cases fail.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by)
   VALUES (gen_random_uuid(),a,doc,1,wa,pa,'receipt','manual',0.001,'hop',0.001,1,ua);
 -- Seed the no-lot stocktake key, outgoing auto-deduct lots and transfer source lot.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,doc,4,wa,pa,'receipt','manual',100,'',NULL,'hop',100,1,ua),
   (gen_random_uuid(),a,doc,5,wa,pa,'receipt','manual',5,'LOT','2032-01-01','hop',5,1,ua),
   (gen_random_uuid(),a,doc,6,wa,pa,'receipt','manual',10,'X',NULL,'hop',10,1,ua),
   (gen_random_uuid(),a,doc,7,wa,pa,'receipt','manual',10,'Y',NULL,'hop',10,1,ua),
   (gen_random_uuid(),a,doc,8,wa,pa,'receipt','manual',10,'Z',NULL,'hop',10,1,ua);
 FOR patch, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('quantity',-0.001),'stock_movements_quantity_sign'),
  (jsonb_build_object('kind','transfer_in','quantity',-1),'stock_movements_quantity_sign'),
  (jsonb_build_object('kind','consumption','quantity',1),'stock_movements_quantity_sign'),
  (jsonb_build_object('kind','disposal','quantity',1),'stock_movements_quantity_sign'),
  (jsonb_build_object('quantity',0),'stock_movements_quantity_sign')
 ) AS cases(p,c) LOOP
  base := jsonb_build_object('id',gen_random_uuid(),'tenant_id',a,'document_id',doc,'line_no',100,
   'warehouse_id',wa,'product_id',pa,'kind','receipt','source','manual','quantity',1,
   'counted_quantity',NULL,'lot_code','','expiry_date',NULL,'entered_unit','hop',
   'entered_quantity',1,'unit_factor',1,'appointment_id',NULL,'pending_issue_id',NULL,
   'reverses_movement_id',NULL,'created_by',ua,'created_at',clock_timestamp());
  BEGIN
   INSERT INTO stock_movements SELECT (jsonb_populate_record(NULL::stock_movements,base || patch)).*;
   RAISE EXCEPTION 'expected 23514 %', cname;
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got IS DISTINCT FROM cname THEN RAISE EXCEPTION 'expected %, got %',cname,got; END IF;
  END;
 END LOOP;

 -- Counted values, reversal pairing and field boundaries.
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('counted_quantity',1),'23514','stock_movements_counted_rule'),
  (jsonb_build_object('kind','stocktake','counted_quantity',NULL),'23514','stock_movements_counted_rule'),
  (jsonb_build_object('kind','stocktake','counted_quantity',-0.001),'23514','stock_movements_counted_nonneg'),
  (jsonb_build_object('kind','reversal'),'23514','stock_movements_reversal_rule'),
  (jsonb_build_object('line_no',0),'23514','stock_movements_line_no_range'),
  (jsonb_build_object('line_no',201),'23514','stock_movements_line_no_range'),
  (jsonb_build_object('lot_code',repeat('x',41)),'23514','stock_movements_lot_code_length'),
  (jsonb_build_object('expiry_date','2031-01-01'),'23514','stock_movements_expiry_needs_lot'),
  (jsonb_build_object('unit_factor',0),'23514','stock_movements_unit_factor_positive'),
  (jsonb_build_object('entered_unit',''),'23514','stock_movements_entered_unit_length'),
  (jsonb_build_object('kind','bogus'),'23514','stock_movements_kind'),
  (jsonb_build_object('source','bogus'),'23514','stock_movements_source'),
  (jsonb_build_object('source','auto_deduct','kind','receipt','appointment_id',appt),'23514','stock_movements_auto_source'),
  (jsonb_build_object('pending_issue_id',issue),'23514','stock_movements_pending_issue_source'),
  (jsonb_build_object('source','auto_retry','kind','consumption','appointment_id',appt),'23514','stock_movements_pending_issue_source')
 ) AS cases(p,c,k) LOOP
  base := jsonb_build_object('id',gen_random_uuid(),'tenant_id',a,'document_id',doc,'line_no',100,
   'warehouse_id',wa,'product_id',pa,'kind','receipt','source','manual','quantity',1,
   'counted_quantity',NULL,'lot_code','','expiry_date',NULL,'entered_unit','hop',
   'entered_quantity',1,'unit_factor',1,'appointment_id',NULL,'pending_issue_id',NULL,
   'reverses_movement_id',NULL,'created_by',ua,'created_at',clock_timestamp());
  BEGIN
   INSERT INTO stock_movements SELECT (jsonb_populate_record(NULL::stock_movements,base || patch)).*;
   RAISE EXCEPTION 'expected %/% for %',code,cname,patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code OR got IS DISTINCT FROM cname THEN RAISE EXCEPTION 'expected %/% got %/%',code,cname,SQLSTATE,got; END IF;
  END;
 END LOOP;
 -- Inclusive line and lot limits, a valid counted stocktake, and the permitted entered precision.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,doc,3,wa,pa,'receipt','manual',1,NULL,repeat('x',40),repeat('u',20),1,1,ua),
   (gen_random_uuid(),a,doc,200,wa,pa,'stocktake','manual',1,1,repeat('y',40),'hop',1,1,ua);
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,doc,2,wa,pa,'stocktake','manual',1,1,'hop',1,1,ua);

 -- Partial unique keys distinguish auto-deduct lots, retry issue/lots, and reversals.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,appointment_id,created_by)
  VALUES (gen_random_uuid(),a,doc,10,wa,pa,'consumption','auto_deduct',-1,'X','hop',1,1,appt,ua);
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,appointment_id,created_by)
   VALUES (gen_random_uuid(),a,doc,11,wa,pa,'consumption','auto_deduct',-1,'X','hop',1,1,appt,ua);
  RAISE EXCEPTION 'expected duplicate auto_deduct key';
  EXCEPTION WHEN unique_violation THEN GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME; IF got <> 'stock_movements_auto_deduct_key' THEN RAISE EXCEPTION 'expected stock_movements_auto_deduct_key, got %',got; END IF; END;
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,appointment_id,created_by)
  VALUES (gen_random_uuid(),a,doc,12,wa,pa,'consumption','auto_deduct',-1,'Y','hop',1,1,appt,ua);
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,appointment_id,pending_issue_id,created_by)
  VALUES (gen_random_uuid(),a,doc,13,wa,pa,'consumption','auto_retry',-1,'X','hop',1,1,appt,issue,ua);
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,appointment_id,pending_issue_id,created_by)
   VALUES (gen_random_uuid(),a,doc,14,wa,pa,'consumption','auto_retry',-1,'X','hop',1,1,appt,issue,ua);
  RAISE EXCEPTION 'expected duplicate retry key';
  EXCEPTION WHEN unique_violation THEN GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME; IF got <> 'stock_movements_retry_key' THEN RAISE EXCEPTION 'expected stock_movements_retry_key, got %',got; END IF; END;
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,appointment_id,pending_issue_id,created_by)
  VALUES (gen_random_uuid(),a,doc,15,wa,pa,'consumption','auto_retry',-1,'Y','hop',1,1,appt,issue,ua);
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,appointment_id,created_by)
  VALUES (gen_random_uuid(),a,doc,16,wa,pa,'consumption','auto_deduct',-1,'Z','hop',1,1,appt,ua);
 -- Retry and auto_deduct with the same appointment/product/lot are independent keys.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,appointment_id,pending_issue_id,created_by)
  VALUES (gen_random_uuid(),a,doc,17,wa,pa,'consumption','auto_retry',-1,'Z','hop',1,1,appt,issue,ua);
  movement := gen_random_uuid();
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
   VALUES (movement,a,doc,20,wa,pa,'receipt','manual',1,'ORIG','2030-01-01','hop',1,1,ua);
  reversal_target := gen_random_uuid();
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,reverses_movement_id,created_by)
   VALUES (reversal_target,a,doc,21,wa,pa,'reversal','manual',-1,'ORIG','2030-01-01','hop',1,1,movement,ua);
  FOR patch IN SELECT p FROM (VALUES
   (jsonb_build_object('product_id',pa2)),
   (jsonb_build_object('warehouse_id',wa2)),
   (jsonb_build_object('lot_code','OTHER')),
   (jsonb_build_object('expiry_date','2032-01-01')),
   (jsonb_build_object('quantity',-2)),
   (jsonb_build_object('quantity',1,'reverses_movement_id',reversal_target))
  ) AS cases(p) LOOP
   base := jsonb_build_object('id',gen_random_uuid(),'tenant_id',a,'document_id',doc,'line_no',30,
    'warehouse_id',wa,'product_id',pa,'kind','reversal','source','manual','quantity',-1,
    'counted_quantity',NULL,'lot_code','ORIG','expiry_date','2030-01-01','entered_unit','hop',
    'entered_quantity',1,'unit_factor',1,'appointment_id',NULL,'pending_issue_id',NULL,
    'reverses_movement_id',movement,'created_by',ua,'created_at',clock_timestamp());
   BEGIN
    INSERT INTO stock_movements SELECT (jsonb_populate_record(NULL::stock_movements,base || patch)).*;
    RAISE EXCEPTION 'expected stock_movements_reversal_match for %',patch;
   EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
    IF got IS DISTINCT FROM 'stock_movements_reversal_match' THEN RAISE EXCEPTION 'expected stock_movements_reversal_match, got %',got; END IF;
   END;
  END LOOP;
  BEGIN
   INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,reverses_movement_id,created_by)
    VALUES (gen_random_uuid(),a,doc,22,wa,pa,'reversal','manual',-1,'ORIG','2030-01-01','hop',1,1,movement,ua);
   RAISE EXCEPTION 'expected duplicate reversal key';
  EXCEPTION WHEN unique_violation THEN GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME; IF got <> 'stock_movements_reverses_key' THEN RAISE EXCEPTION 'expected stock_movements_reverses_key, got %',got; END IF; END;

  -- Deferred transfer pair validity; SET CONSTRAINTS forces the deferred trigger inside each savepoint.
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
   SELECT gen_random_uuid(),a,transfer_doc,1,v.warehouse_id,pa,v.kind,'manual',v.quantity,'LOT','2032-01-01','hop',5,1,ua
    FROM (VALUES (wa,'transfer_out'::text,-5::numeric),(wa2,'transfer_in',5)) v(warehouse_id,kind,quantity)
    ORDER BY v.warehouse_id,v.kind;
  SET CONSTRAINTS transfer_pair IMMEDIATE;
  SET CONSTRAINTS transfer_pair DEFERRED;
  -- Restore source stock and seed the no-lot key for the deliberate invalid-pair probes.
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
   VALUES (gen_random_uuid(),a,doc,10,wa,pa,'receipt','manual',5,'',NULL,'hop',5,1,ua),
    (gen_random_uuid(),a,doc,9,wa,pa,'receipt','manual',5,'LOT','2032-01-01','hop',5,1,ua);
  FOR r IN SELECT * FROM (VALUES ('only_out'),('unequal'),('different_lot'),('different_product'),
   ('different_expiry'),('same_warehouse'),('receipt_document')) AS cases(kind) LOOP
  BEGIN
   IF r.kind = 'only_out' THEN
    INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by)
     VALUES (gen_random_uuid(),a,transfer_doc,2,wa,pa,'transfer_out','manual',-5,'hop',5,1,ua);
   ELSE
     INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
      SELECT gen_random_uuid(),a,CASE WHEN r.kind='receipt_document' THEN doc ELSE transfer_doc END,
       CASE r.kind WHEN 'unequal' THEN 3 WHEN 'different_lot' THEN 4 WHEN 'different_product' THEN 5 WHEN 'different_expiry' THEN 6 WHEN 'same_warehouse' THEN 7 ELSE 8 END,
       v.warehouse_id,v.product_id,v.kind,'manual',v.quantity,v.lot_code,v.expiry_date,'hop',5,1,ua
      FROM (VALUES
       (wa,pa,'transfer_out'::text,-5::numeric,'LOT'::text,'2032-01-01'::date),
       (CASE WHEN r.kind='same_warehouse' THEN wa ELSE wa2 END,
        CASE WHEN r.kind='different_product' THEN pa2 ELSE pa END,'transfer_in',
        CASE WHEN r.kind='unequal' THEN 4::numeric ELSE 5::numeric END,
        CASE WHEN r.kind='different_lot' THEN 'OTHER' ELSE 'LOT' END,
        CASE WHEN r.kind='different_expiry' THEN '2033-01-01'::date ELSE '2032-01-01'::date END)
      ) v(warehouse_id,product_id,kind,quantity,lot_code,expiry_date)
      ORDER BY v.warehouse_id,v.product_id,v.lot_code,v.kind;
   END IF;
   SET CONSTRAINTS transfer_pair IMMEDIATE;
   RAISE EXCEPTION 'expected invalid transfer pair %',r.kind;
   EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
    expected_constraint := CASE WHEN r.kind='different_expiry' THEN 'stock_lots_expiry_match' ELSE 'stock_movements_transfer_pair' END;
    IF got IS DISTINCT FROM expected_constraint THEN
     RAISE EXCEPTION 'unexpected invalid transfer constraint for %: %',r.kind,got;
    END IF;
  END;
  SET CONSTRAINTS transfer_pair DEFERRED;
 END LOOP;

 -- Tenant-leading references reject every foreign tenant parent; appointment_id intentionally has no FK.
 FOR patch, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('document_id',docb),'stock_movements_document_fk'),
  (jsonb_build_object('warehouse_id',wb),'stock_movements_warehouse_fk'),
  (jsonb_build_object('product_id',pb),'stock_movements_product_fk'),
  (jsonb_build_object('pending_issue_id',issueb,'source','auto_retry','kind','consumption','appointment_id',appt,'quantity',-1),'stock_movements_pending_issue_fk')
 ) AS cases(p,c) LOOP
  base := jsonb_build_object('id',gen_random_uuid(),'tenant_id',a,'document_id',doc,'line_no',100,
   'warehouse_id',wa,'product_id',pa,'kind','receipt','source','manual','quantity',1,
   'counted_quantity',NULL,'lot_code','','expiry_date',NULL,'entered_unit','hop',
   'entered_quantity',1,'unit_factor',1,'appointment_id',NULL,'pending_issue_id',NULL,
   'reverses_movement_id',NULL,'created_by',ua,'created_at',clock_timestamp());
  BEGIN
   INSERT INTO stock_movements SELECT (jsonb_populate_record(NULL::stock_movements,base || patch)).*;
   RAISE EXCEPTION 'expected cross-tenant FK %',cname;
  EXCEPTION WHEN foreign_key_violation THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF got IS DISTINCT FROM cname THEN RAISE EXCEPTION 'expected %, got %',cname,got; END IF;
  END;
 END LOOP;

 -- Base-unit guard allows unchanged values and products without a ledger line, but freezes a used product.
 UPDATE products SET base_unit = 'ml' WHERE id = pa2;
 UPDATE products SET base_unit = 'hop' WHERE id = pa;
 BEGIN
  UPDATE products SET base_unit = 'ml' WHERE id = pa;
  RAISE EXCEPTION 'expected base unit lock';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
  IF got <> 'products_base_unit_locked' THEN RAISE EXCEPTION 'expected products_base_unit_locked, got %',got; END IF;
 END;

 -- UPDATE/DELETE are denied even after a runtime grant; TRUNCATE is blocked for every role.
 GRANT UPDATE, DELETE ON stock_movements TO spa_app;
 FOREACH stmt IN ARRAY ARRAY[
  'UPDATE stock_movements SET lot_code = ''changed'' WHERE id = ' || quote_literal(movement::text),
  'DELETE FROM stock_movements WHERE id = ' || quote_literal(movement::text)
 ] LOOP
  BEGIN
   EXECUTE stmt;
   RAISE EXCEPTION 'expected append-only rejection: %',stmt;
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 END LOOP;
 BEGIN
  TRUNCATE stock_movements;
  RAISE EXCEPTION 'expected no_truncate rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;

 -- Forced tenant isolation and missing-context fail-closed behavior.
 PERFORM set_config('app.tenant_id',b::text,true);
 SELECT count(*) INTO n FROM stock_movements WHERE tenant_id = a;
 IF n <> 0 THEN RAISE EXCEPTION 'tenant B sees tenant A movements'; END IF;
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor)
   VALUES (gen_random_uuid(),a,doc,150,wa,pa,'receipt','manual',1,'hop',1,1);
  RAISE EXCEPTION 'expected tenant INSERT rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('app.tenant_id','',true);
 BEGIN
  PERFORM count(*) FROM stock_movements;
  RAISE EXCEPTION 'expected missing tenant context error';
 EXCEPTION WHEN invalid_text_representation THEN NULL; END;
END
$suite$;
ROLLBACK;
