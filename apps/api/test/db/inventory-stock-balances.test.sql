-- S8-04c migration 0083: trigger-maintained stock lots and balances. Run as spa_migrator and roll back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 pa uuid := gen_random_uuid(); pb uuid := gen_random_uuid(); wa uuid := gen_random_uuid(); wa2 uuid := gen_random_uuid(); wb uuid := gen_random_uuid();
 receipt uuid := gen_random_uuid(); issue uuid := gen_random_uuid(); transfer uuid := gen_random_uuid(); reversal uuid := gen_random_uuid(); disposal uuid := gen_random_uuid();
 take1 uuid := gen_random_uuid(); take2 uuid := gen_random_uuid(); take_zero uuid := gen_random_uuid(); take3 uuid := gen_random_uuid();
 take_empty_lot uuid := gen_random_uuid(); take_duplicate uuid := gen_random_uuid(); lot_receipt uuid := gen_random_uuid(); unknown_doc uuid := gen_random_uuid(); bad_document uuid := gen_random_uuid();
 unknown_doc_b uuid := gen_random_uuid();
 issue_movement uuid := gen_random_uuid(); row_count int; got text; detail text; state text; constraint_name text; role_name text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 FOR role_name IN SELECT unnest(ARRAY['stock_lots','stock_balances']) LOOP
  EXECUTE format('SELECT count(*) FROM pg_class WHERE oid = %L::regclass AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner) = ''spa_migrator''', 'public.' || role_name) INTO row_count;
  IF row_count <> 1 THEN RAISE EXCEPTION '% owner or RLS differs', role_name; END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' || polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
    INTO got FROM pg_policy WHERE polrelid = to_regclass('public.' || role_name);
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '% policy is %', role_name, got; END IF;
  SELECT string_agg(pg_get_userbyid(x.grantee) || ':' || x.privilege_type, ',' ORDER BY pg_get_userbyid(x.grantee) || ':' || x.privilege_type)
   INTO got FROM pg_class c, aclexplode(c.relacl) x
   WHERE c.oid=to_regclass('public.' || role_name) AND x.grantee<>c.relowner;
  IF got IS DISTINCT FROM 'spa_app:SELECT' THEN RAISE EXCEPTION '% ACL is %',role_name,got; END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute col, aclexplode(col.attacl) x
    WHERE col.attrelid=to_regclass('public.' || role_name)) THEN
   RAISE EXCEPTION '% has unexpected column ACLs',role_name;
  END IF;
  IF NOT has_table_privilege('spa_app', 'public.' || role_name, 'SELECT') OR
     has_table_privilege('spa_app', 'public.' || role_name, 'INSERT') OR
     has_table_privilege('spa_app', 'public.' || role_name, 'UPDATE') OR
     has_table_privilege('spa_app', 'public.' || role_name, 'DELETE') OR
     has_table_privilege('spa_app', 'public.' || role_name, 'TRUNCATE') THEN
   RAISE EXCEPTION '% spa_app ACL differs', role_name;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = to_regclass('public.' || role_name)
    AND t.tgname = 'no_truncate' AND t.tgenabled = 'O'
    AND pg_get_triggerdef(t.oid) LIKE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.%s FOR EACH STATEMENT EXECUTE FUNCTION %%refuse_truncate()',role_name)) THEN
   RAISE EXCEPTION '% no_truncate missing', role_name;
  END IF;
  SELECT string_agg(attname,',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid=to_regclass('public.' || role_name) AND attnum>0 AND NOT attisdropped;
  IF role_name='stock_lots' AND got IS DISTINCT FROM 'tenant_id,product_id,lot_code,expiry_date,created_at,unit_cost_vnd,supplier_lot_code' OR
     role_name='stock_balances' AND got IS DISTINCT FROM 'tenant_id,warehouse_id,product_id,lot_code,quantity,last_movement_id,updated_at' THEN
   RAISE EXCEPTION '% columns are %',role_name,got;
  END IF;
  SELECT string_agg(conname,',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint
   WHERE conrelid=to_regclass('public.' || role_name);
  IF role_name='stock_lots' AND got IS DISTINCT FROM 'stock_lots_lot_code_nonempty,stock_lots_pkey,stock_lots_product_fk,stock_lots_supplier_lot_code_length,stock_lots_unit_cost_range' OR
     role_name='stock_balances' AND got IS DISTINCT FROM 'stock_balances_pkey,stock_balances_product_fk,stock_balances_quantity_nonneg,stock_balances_warehouse_fk' THEN
   RAISE EXCEPTION '% constraints are %',role_name,got;
  END IF;
  SELECT string_agg(i.relname,',' ORDER BY i.relname COLLATE "C") INTO got
   FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid WHERE x.indrelid=to_regclass('public.' || role_name);
  IF role_name='stock_lots' AND got IS DISTINCT FROM 'stock_lots_expiry_idx,stock_lots_pkey' OR
     role_name='stock_balances' AND got IS DISTINCT FROM 'stock_balances_pkey,stock_balances_product_idx' THEN
   RAISE EXCEPTION '% indexes are %',role_name,got;
  END IF;
 END LOOP;
 SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") INTO got FROM pg_trigger
  WHERE tgrelid='public.stock_movements'::regclass AND NOT tgisinternal AND tgenabled='O';
 IF got IS DISTINCT FROM 'append_only,apply,no_truncate,prepare,product_lock,reversal_guard,sale_return_guard,transfer_pair' THEN
  RAISE EXCEPTION 'stock movement triggers are %', got;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.stock_movements'::regclass
   AND tgname='prepare' AND tgfoid='public.stock_movements_prepare()'::regprocedure) OR
    NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.stock_movements'::regclass
   AND tgname='apply' AND tgfoid='public.stock_movements_apply()'::regprocedure) THEN
  RAISE EXCEPTION 'stock movement balance triggers differ';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid='public.stock_movements_stocktake_key'::regclass
   AND indisunique AND pg_get_expr(indpred,indrelid) LIKE '%kind = ''stocktake''::text%'
   AND pg_get_indexdef(indexrelid) LIKE '%(tenant_id, document_id, warehouse_id, product_id, lot_code)%') THEN
  RAISE EXCEPTION 'stocktake key index differs';
 END IF;
 FOR role_name IN SELECT unnest(ARRAY['public.stock_movements_prepare()','public.stock_movements_apply()']) LOOP
  SELECT count(*) INTO row_count FROM pg_proc p WHERE p.oid=role_name::regprocedure AND p.prosecdef
    AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp']::text[] AND pg_get_userbyid(p.proowner)='spa_migrator';
  IF row_count <> 1 THEN RAISE EXCEPTION '% definer metadata differs', role_name; END IF;
   IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
     WHERE p.oid=role_name::regprocedure AND x.grantee<>p.proowner AND x.privilege_type='EXECUTE') THEN
    RAISE EXCEPTION '% has a non-owner EXECUTE grant', role_name;
  END IF;
  FOREACH got IN ARRAY ARRAY['spa_app','spa_platform','spa_gateway','spa_relay'] LOOP
   IF has_function_privilege(got,role_name,'EXECUTE') THEN RAISE EXCEPTION '% executable by %',role_name,got; END IF;
  END LOOP;
 END LOOP;

 PERFORM set_config('app.tenant_id',b::text,true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Stock B','s-'||replace(b::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Stock User B','stock-b-'||b||'@example.test');
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by) VALUES (pb,b,'SB','Stock B','consumable','ea',ub);
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wb,b,'Stock B');
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
  VALUES (unknown_doc_b,b,'SB-1','receipt','manual',wb,'user',ub);

 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Stock A','s-'||replace(a::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'Stock User A','stock-a-'||a||'@example.test');
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by) VALUES (pa,a,'SA','Stock A','consumable','ea',ua);
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wa,a,'Stock A1'),(wa2,a,'Stock A2');
  INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,dest_warehouse_id,reverses_document_id,actor_kind,created_by) VALUES
  (receipt,a,'SA-1','receipt','manual',wa,NULL,NULL,'user',ua), (issue,a,'SA-2','consumption','manual',wa,NULL,NULL,'user',ua),
  (transfer,a,'SA-3','transfer','manual',wa,wa2,NULL,'user',ua),
  (reversal,a,'SA-4','reversal','manual',wa,NULL,issue,'user',ua),
  (disposal,a,'SA-5','disposal','manual',wa,NULL,NULL,'user',ua), (take1,a,'SA-6','stocktake','manual',wa,NULL,NULL,'user',ua),
  (take2,a,'SA-7','stocktake','manual',wa,NULL,NULL,'user',ua), (take3,a,'SA-8','stocktake','manual',wa,NULL,NULL,'user',ua),
  (unknown_doc,a,'SA-9','consumption','manual',wa,NULL,NULL,'user',ua),
  (take_zero,a,'SA-10','stocktake','manual',wa,NULL,NULL,'user',ua),
  (take_empty_lot,a,'SA-11','stocktake','manual',wa,NULL,NULL,'user',ua),
   (take_duplicate,a,'SA-12','stocktake','manual',wa,NULL,NULL,'user',ua),
   (lot_receipt,a,'SA-13','receipt','manual',wa,NULL,NULL,'user',ua);

  -- Zero-delta stocktakes must still satisfy the movement checks and document FK before balance preparation.
  BEGIN
   INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by)
    VALUES (gen_random_uuid(),a,take_empty_lot,1,wa,pa,'stocktake','manual',99,0,repeat('L',41),'ea',0,1,ua);
   RAISE EXCEPTION 'expected stocktake lot length check';
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME;
   IF constraint_name<>'stock_movements_lot_code_length' THEN RAISE EXCEPTION 'long zero-delta lot constraint is %',constraint_name; END IF;
  END;
  IF EXISTS (SELECT 1 FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code=repeat('L',41)) THEN
   RAISE EXCEPTION 'long zero-delta lot left a balance row';
  END IF;
  BEGIN
   INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by)
    VALUES (gen_random_uuid(),a,take_empty_lot,0,wa,pa,'stocktake','manual',99,0,'BAD-LINE','ea',0,1,ua);
   RAISE EXCEPTION 'expected stocktake line number check';
  EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME;
   IF constraint_name<>'stock_movements_line_no_range' THEN RAISE EXCEPTION 'zero-delta line number constraint is %',constraint_name; END IF;
  END;
  IF EXISTS (SELECT 1 FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='BAD-LINE') THEN
   RAISE EXCEPTION 'invalid zero-delta line left a balance row';
  END IF;
  BEGIN
   INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by)
    VALUES (gen_random_uuid(),a,bad_document,1,wa,pa,'stocktake','manual',99,0,'BAD-DOC','ea',0,1,ua);
   RAISE EXCEPTION 'expected stocktake document foreign key';
  EXCEPTION WHEN foreign_key_violation THEN
   GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME;
   IF constraint_name<>'stock_movements_document_fk' THEN RAISE EXCEPTION 'zero-delta document FK is %',constraint_name; END IF;
  END;
  IF EXISTS (SELECT 1 FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='BAD-DOC') THEN
   RAISE EXCEPTION 'invalid zero-delta document left a balance row';
  END IF;

  BEGIN
   INSERT INTO stock_lots (tenant_id,product_id,lot_code) VALUES (a,pa,'');
   RAISE EXCEPTION 'expected empty lot rejection';
  EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'stock_lots_lot_code_nonempty' THEN RAISE; END IF; END;
  BEGIN
   INSERT INTO stock_balances (tenant_id,warehouse_id,product_id,lot_code,quantity)
    VALUES (a,wa,pa,'',-1);
   RAISE EXCEPTION 'expected negative balance rejection';
  EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'stock_balances_quantity_nonneg' THEN RAISE; END IF; END;

 -- One INSERT per document; the transfer rows use the global warehouse/product/lot/kind lock order.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,receipt,1,wa,pa,'receipt','manual',10,'L','2031-06-01','ea',10,1,ua);
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,issue,1,wa,pa,'consumption','manual',-4,'L','2031-06-01','ea',4,1,ua);
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  SELECT gen_random_uuid(),a,transfer,1,v.warehouse_id,pa,v.kind,'manual',v.quantity,'L','2031-06-01','ea',abs(v.quantity),1,ua
   FROM (VALUES (wa,'transfer_out'::text,-3::numeric),(wa2,'transfer_in',3)) v(warehouse_id,kind,quantity)
   ORDER BY v.warehouse_id,v.kind;
 SELECT id INTO issue_movement FROM stock_movements WHERE document_id=issue;
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,counted_quantity,entered_unit,entered_quantity,unit_factor,reverses_movement_id,created_by)
  VALUES (gen_random_uuid(),a,reversal,1,wa,pa,'reversal','manual',4,'L','2031-06-01',NULL,'ea',4,1,issue_movement,ua);
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,disposal,1,wa,pa,'disposal','manual',-1,'L','2031-06-01','ea',1,1,ua);
 SELECT count(*) INTO row_count FROM (
  SELECT s.tenant_id,s.warehouse_id,s.product_id,s.lot_code FROM stock_balances s
   LEFT JOIN stock_movements m USING (tenant_id,warehouse_id,product_id,lot_code)
   WHERE s.tenant_id=a GROUP BY s.tenant_id,s.warehouse_id,s.product_id,s.lot_code,s.quantity
   HAVING coalesce(sum(m.quantity),0)<>s.quantity
 ) diffs;
 IF row_count <> 0 THEN RAISE EXCEPTION 'balances differ from ledger'; END IF;
 IF (SELECT quantity FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='L')<>6 OR
    (SELECT quantity FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa2 AND product_id=pa AND lot_code='L')<>3 THEN
  RAISE EXCEPTION 'receipt/issue/transfer/reversal/disposal balances differ';
 END IF;

 -- Stocktake overwrites caller quantity, supports a zero delta, and initializes a new balance/lot.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,take1,1,wa,pa,'stocktake','manual',99,2,'L','2031-06-01','ea',2,1,ua);
 IF (SELECT quantity FROM stock_movements WHERE document_id=take1)<>-4 THEN RAISE EXCEPTION 'stocktake delta not calculated'; END IF;
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,take2,1,wa,pa,'stocktake','manual',99,6,'L','2031-06-01','ea',6,1,ua);
 IF (SELECT quantity FROM stock_movements WHERE document_id=take2)<>4 THEN RAISE EXCEPTION 'stocktake positive delta not calculated'; END IF;
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,take_zero,1,wa,pa,'stocktake','manual',99,6,'L','2031-06-01','ea',6,1,ua);
 IF EXISTS (SELECT 1 FROM stock_movements WHERE document_id=take_zero) OR
    (SELECT quantity FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='L')<>6 THEN RAISE EXCEPTION 'zero stocktake delta was stored'; END IF;
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,take3,1,wa,pa,'stocktake','manual',99,5,'NEW','2032-01-01','ea',5,1,ua);
 IF (SELECT quantity FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='NEW')<>5 OR
    NOT EXISTS (SELECT 1 FROM stock_lots WHERE tenant_id=a AND product_id=pa AND lot_code='NEW') THEN RAISE EXCEPTION 'new stocktake key was not initialized'; END IF;

  -- A zero-count new lot creates neither a ledger row nor lot metadata; a later receipt owns its expiry.
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
   VALUES (gen_random_uuid(),a,take_empty_lot,1,wa,pa,'stocktake','manual',99,0,'EMPTY','2099-12-31','ea',0,1,ua);
  IF EXISTS (SELECT 1 FROM stock_movements WHERE document_id=take_empty_lot) OR
     EXISTS (SELECT 1 FROM stock_lots WHERE tenant_id=a AND product_id=pa AND lot_code='EMPTY') OR
     EXISTS (SELECT 1 FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='EMPTY') THEN
   RAISE EXCEPTION 'zero-count stocktake persisted a ledger row, lot, or balance';
  END IF;
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
   VALUES (gen_random_uuid(),a,lot_receipt,1,wa,pa,'receipt','manual',1,'EMPTY','2035-01-01','ea',1,1,ua);
  IF (SELECT expiry_date FROM stock_lots WHERE tenant_id=a AND product_id=pa AND lot_code='EMPTY')<>'2035-01-01'::date OR
     (SELECT quantity FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='EMPTY')<>1 THEN
   RAISE EXCEPTION 'receipt after zero-count stocktake did not establish lot expiry';
  END IF;

  -- Two lines for the same stocktake key in one statement must not apply two stale deltas.
  SELECT count(*) INTO row_count FROM stock_movements;
  BEGIN
   INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,counted_quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by)
    VALUES (gen_random_uuid(),a,take_duplicate,1,wa,pa,'stocktake','manual',99,6,'DUP','ea',6,1,ua),
           (gen_random_uuid(),a,take_duplicate,2,wa,pa,'stocktake','manual',99,6,'DUP','ea',6,1,ua);
   RAISE EXCEPTION 'expected duplicate stocktake key rejection';
  EXCEPTION WHEN unique_violation THEN
   GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME;
   IF constraint_name<>'stock_movements_stocktake_key' THEN RAISE EXCEPTION 'duplicate stocktake constraint is %',constraint_name; END IF;
  END;
  IF (SELECT count(*) FROM stock_movements)<>row_count OR
     EXISTS (SELECT 1 FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='DUP') THEN
   RAISE EXCEPTION 'duplicate stocktake statement left partial changes';
  END IF;

 -- Full depletion retains its row; shortages are atomic and carry the movement line number.
 INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
  VALUES (gen_random_uuid(),a,issue,2,wa,pa,'consumption','manual',-6,'L','2031-06-01','ea',6,1,ua);
  IF (SELECT quantity FROM stock_balances WHERE tenant_id=a AND warehouse_id=wa AND product_id=pa AND lot_code='L')<>0 THEN RAISE EXCEPTION 'zero balance row was removed'; END IF;
 SELECT count(*) INTO row_count FROM stock_movements;
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
   VALUES (gen_random_uuid(),a,unknown_doc,1,wa,pa,'consumption','manual',-0.001,'L','2031-06-01','ea',0.001,1,ua);
  RAISE EXCEPTION 'expected shortage';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE, constraint_name=CONSTRAINT_NAME, detail=PG_EXCEPTION_DETAIL;
  IF state<>'23514' OR constraint_name<>'stock_balances_quantity_nonneg' OR detail<>'line_no=1' THEN RAISE EXCEPTION 'shortage diagnostics differ: %, %, %',state,constraint_name,detail; END IF;
 END;
  IF (SELECT count(*) FROM stock_movements)<>row_count THEN RAISE EXCEPTION 'shortage movement was stored'; END IF;
  BEGIN
   INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor,created_by)
    VALUES (gen_random_uuid(),a,unknown_doc,3,wa,pa,'consumption','manual',-1,'ea',1,1,ua);
   RAISE EXCEPTION 'expected missing-balance shortage';
  EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'stock_balances_quantity_nonneg' THEN RAISE EXCEPTION 'missing balance constraint is %',constraint_name; END IF; END;
  SELECT count(*) INTO row_count FROM (
   SELECT s.tenant_id,s.warehouse_id,s.product_id,s.lot_code FROM stock_balances s
    LEFT JOIN stock_movements m USING (tenant_id,warehouse_id,product_id,lot_code)
    WHERE s.tenant_id=a GROUP BY s.tenant_id,s.warehouse_id,s.product_id,s.lot_code,s.quantity
    HAVING coalesce(sum(m.quantity),0)<>s.quantity
  ) diffs;
  IF row_count<>0 THEN RAISE EXCEPTION 'stocktake balances differ from ledger'; END IF;
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,entered_unit,entered_quantity,unit_factor,created_by)
   VALUES (gen_random_uuid(),a,unknown_doc,2,wa,pa,'consumption','manual',-1,'UNKNOWN','ea',1,1,ua);
  RAISE EXCEPTION 'expected unknown-lot shortage';
 EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'stock_balances_quantity_nonneg' THEN RAISE EXCEPTION 'unknown lot constraint is %',constraint_name; END IF; END;

 -- Same lot expiry is immutable, including NULL-versus-date mismatches.
 FOREACH detail IN ARRAY ARRAY['2032-01-01',''] LOOP
  BEGIN
   INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,lot_code,expiry_date,entered_unit,entered_quantity,unit_factor,created_by)
    VALUES (gen_random_uuid(),a,receipt,20,wa,pa,'receipt','manual',1,'L',NULLIF(detail,'')::date,'ea',1,1,ua);
   RAISE EXCEPTION 'expected lot expiry mismatch';
  EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'stock_lots_expiry_match' THEN RAISE EXCEPTION 'lot expiry constraint is %',constraint_name; END IF; END;
 END LOOP;

 -- A mismatch between the session tenant and row tenant is rejected before any balance write.
 PERFORM set_config('app.tenant_id',a::text,true);
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor)
   VALUES (gen_random_uuid(),b,unknown_doc_b,1,wb,pb,'receipt','manual',1,'ea',1,1);
  RAISE EXCEPTION 'expected tenant-context rejection';
 EXCEPTION WHEN insufficient_privilege THEN GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE; IF state<>'42501' THEN RAISE; END IF; END;
  PERFORM set_config('app.tenant_id',b::text,true);
  IF EXISTS (SELECT 1 FROM stock_balances WHERE tenant_id=b) THEN RAISE EXCEPTION 'tenant B balance changed'; END IF;
 PERFORM set_config('app.tenant_id','',true);
 BEGIN
  INSERT INTO stock_movements (id,tenant_id,document_id,line_no,warehouse_id,product_id,kind,source,quantity,entered_unit,entered_quantity,unit_factor)
   VALUES (gen_random_uuid(),a,receipt,30,wa,pa,'receipt','manual',1,'ea',1,1);
  RAISE EXCEPTION 'expected empty tenant-context rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('app.tenant_id',a::text,true);
 BEGIN
  UPDATE products SET base_unit='ml' WHERE id=pa;
  RAISE EXCEPTION 'expected base unit lock';
 EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME; IF constraint_name<>'products_base_unit_locked' THEN RAISE; END IF; END;
END
$suite$;
ROLLBACK;
