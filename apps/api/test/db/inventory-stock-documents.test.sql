-- S8-04a migration 0081: append-only inventory documents, auto-deduction claims and pending issues.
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
 pa uuid := gen_random_uuid(); pa2 uuid := gen_random_uuid(); pa3 uuid := gen_random_uuid(); pb uuid := gen_random_uuid();
 wa uuid := gen_random_uuid(); wa2 uuid := gen_random_uuid(); wb uuid := gen_random_uuid();
 appt uuid := gen_random_uuid(); apptb uuid := gen_random_uuid();
 receipt uuid := gen_random_uuid(); transfer uuid := gen_random_uuid(); reversal uuid := gen_random_uuid();
 auto_doc uuid := gen_random_uuid(); manual_consumption uuid := gen_random_uuid(); docb uuid := gen_random_uuid();
 issue_stock uuid := gen_random_uuid(); issue_no_warehouse uuid := gen_random_uuid(); issue_third uuid := gen_random_uuid();
 resolution_retry uuid := gen_random_uuid(); resolution_dismiss uuid := gen_random_uuid();
 base jsonb; patch jsonb; pending_base jsonb; resolution_base jsonb;
 r record; got text; n int; role text; priv text; stmt text; code text; cname text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.stock_documents'::regclass,
  'public.stock_auto_deduction_claims'::regclass, 'public.stock_pending_issues'::regclass,
  'public.stock_pending_issue_resolutions'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Exact catalog contract: tenant owner, forced RLS, sole policy, column order and grants,
 -- constraints, index counts, triggers, and absence of grants to platform/gateway/relay.
 FOR r IN SELECT * FROM (VALUES
  ('public.stock_documents'::regclass, 'spa_app:SELECT',
   'id,tenant_id,code,kind,source,warehouse_id,dest_warehouse_id,appointment_id,reverses_document_id,idempotency_key,request_hash,actor_kind,created_by,reason_code,note,created_at,customer_order_id',
   'actor_kind:spa_app:INSERT,appointment_id:spa_app:INSERT,code:spa_app:INSERT,created_by:spa_app:INSERT,customer_order_id:spa_app:INSERT,dest_warehouse_id:spa_app:INSERT,id:spa_app:INSERT,idempotency_key:spa_app:INSERT,kind:spa_app:INSERT,note:spa_app:INSERT,reason_code:spa_app:INSERT,request_hash:spa_app:INSERT,reverses_document_id:spa_app:INSERT,source:spa_app:INSERT,tenant_id:spa_app:INSERT,warehouse_id:spa_app:INSERT',
   'stock_documents_actor_kind,stock_documents_actor_pair,stock_documents_appointment_fk,stock_documents_appointment_rule,stock_documents_auto_source,stock_documents_code_key,stock_documents_code_length,stock_documents_created_by_fk,stock_documents_customer_order_fk,stock_documents_dest_distinct,stock_documents_dest_rule,stock_documents_dest_warehouse_fk,stock_documents_idempotency_key_length,stock_documents_idempotency_pair,stock_documents_kind,stock_documents_note_length,stock_documents_pkey,stock_documents_purchase_source,stock_documents_reason_code_length,stock_documents_request_hash_length,stock_documents_reversal_rule,stock_documents_reverses_fk,stock_documents_sale_order_rule,stock_documents_source,stock_documents_tenant_id_id_key,stock_documents_warehouse_fk', 12),
  ('public.stock_auto_deduction_claims'::regclass, 'spa_app:SELECT',
   'tenant_id,appointment_id,created_at', 'appointment_id:spa_app:INSERT,tenant_id:spa_app:INSERT',
   'stock_auto_deduction_claims_appointment_fk,stock_auto_deduction_claims_pkey', 1),
  ('public.stock_pending_issues'::regclass, 'spa_app:SELECT',
   'id,tenant_id,appointment_id,product_id,warehouse_id,shortage_quantity,reason_code,source_document_id,created_at',
   'appointment_id:spa_app:INSERT,id:spa_app:INSERT,product_id:spa_app:INSERT,reason_code:spa_app:INSERT,shortage_quantity:spa_app:INSERT,source_document_id:spa_app:INSERT,tenant_id:spa_app:INSERT,warehouse_id:spa_app:INSERT',
   'stock_pending_issues_appointment_fk,stock_pending_issues_appointment_product_key,stock_pending_issues_pkey,stock_pending_issues_product_fk,stock_pending_issues_reason_code,stock_pending_issues_reason_shape,stock_pending_issues_shortage_positive,stock_pending_issues_source_document_fk,stock_pending_issues_tenant_id_id_key,stock_pending_issues_warehouse_fk', 4),
  ('public.stock_pending_issue_resolutions'::regclass, 'spa_app:SELECT',
   'id,tenant_id,pending_issue_id,outcome,document_id,reason,actor_user_id,created_at',
   'actor_user_id:spa_app:INSERT,document_id:spa_app:INSERT,id:spa_app:INSERT,outcome:spa_app:INSERT,pending_issue_id:spa_app:INSERT,reason:spa_app:INSERT,tenant_id:spa_app:INSERT',
   'stock_pending_issue_resolutions_actor_fk,stock_pending_issue_resolutions_document_fk,stock_pending_issue_resolutions_document_rule,stock_pending_issue_resolutions_outcome,stock_pending_issue_resolutions_pending_issue_fk,stock_pending_issue_resolutions_pending_issue_key,stock_pending_issue_resolutions_pkey,stock_pending_issue_resolutions_reason_length,stock_pending_issue_resolutions_reason_required,stock_pending_issue_resolutions_tenant_id_id_key', 3)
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
    || ':' || x.privilege_type AS e FROM pg_class c, aclexplode(c.relacl) x
    WHERE c.oid = r.tbl AND x.grantee <> c.relowner) acl;
  IF got IS DISTINCT FROM r.acl THEN RAISE EXCEPTION '%: table ACL is %', r.tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = r.tbl AND attnum > 0 AND NOT attisdropped;
  IF got IS DISTINCT FROM r.cols THEN RAISE EXCEPTION '%: columns are %', r.tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type AS e FROM pg_attribute col, aclexplode(col.attacl) x
    WHERE col.attrelid = r.tbl) acl;
  IF got IS DISTINCT FROM r.colacl THEN RAISE EXCEPTION '%: column ACL is %', r.tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got
   FROM pg_constraint WHERE conrelid = r.tbl;
  IF got IS DISTINCT FROM r.cons THEN RAISE EXCEPTION '%: constraints are %', r.tbl, got; END IF;
  SELECT count(*) INTO n FROM pg_index WHERE indrelid = r.tbl;
  IF n <> r.idx THEN RAISE EXCEPTION '%: % indexes, expected %', r.tbl, n, r.idx; END IF;
  SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") INTO got
   FROM pg_trigger WHERE tgrelid = r.tbl AND NOT tgisinternal AND tgenabled = 'O';
  IF got IS DISTINCT FROM 'append_only,no_truncate' THEN RAISE EXCEPTION '%: triggers are %', r.tbl, got; END IF;
  FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_gateway', 'spa_relay'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege(role, r.tbl, priv) OR
     (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') AND has_any_column_privilege(role, r.tbl, priv)) THEN
     RAISE EXCEPTION '%: % has %', r.tbl, role, priv;
    END IF;
   END LOOP;
  END LOOP;
 END LOOP;

 IF has_table_privilege('spa_app','public.stock_documents','UPDATE') OR
    has_table_privilege('spa_app','public.stock_documents','DELETE') OR
    has_column_privilege('spa_app','public.stock_documents','created_at','INSERT') OR
    has_table_privilege('spa_app','public.stock_auto_deduction_claims','UPDATE') OR
    has_table_privilege('spa_app','public.stock_auto_deduction_claims','DELETE') OR
    has_column_privilege('spa_app','public.stock_auto_deduction_claims','created_at','INSERT') OR
    has_table_privilege('spa_app','public.stock_pending_issues','UPDATE') OR
    has_table_privilege('spa_app','public.stock_pending_issues','DELETE') OR
    has_column_privilege('spa_app','public.stock_pending_issues','created_at','INSERT') OR
    has_table_privilege('spa_app','public.stock_pending_issue_resolutions','UPDATE') OR
    has_table_privilege('spa_app','public.stock_pending_issue_resolutions','DELETE') OR
    has_column_privilege('spa_app','public.stock_pending_issue_resolutions','created_at','INSERT') THEN
  RAISE EXCEPTION 'spa_app append-only privileges differ';
 END IF;

 PERFORM set_config('app.tenant_id',b::text,true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Stock B','s-' || replace(b::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Stock User B','stock-' || b || '@example.test');
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Stock Branch B');
 INSERT INTO customers (id,tenant_id,source) VALUES (cb,b,'manual');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (sb,b,'Stock Service B',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (b,bb,sb);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (b,bb,ub);
 INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (apptb,b,cb,bb,sb,ub,'2030-01-07 03:00+00','2030-01-07 04:00+00','2030-01-07 04:15+00','completed','staff',ub);
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by) VALUES (pb,b,'SB','Stock B','consumable','hop',ub);
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wb,b,'Warehouse B');
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
  VALUES (docb,b,'PN-20300107-0001','receipt','manual',wb,'user',ub);
 PERFORM set_config('app.tenant_id',a::text,true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Stock A','s-' || replace(a::text,'-',''));
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'Stock User A','stock-' || a || '@example.test');
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Stock Branch A');
 INSERT INTO customers (id,tenant_id,source) VALUES (ca,a,'manual');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (sa,a,'Stock Service A',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (a,ba,sa);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (a,ba,ua);
 INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (appt,a,ca,ba,sa,ua,'2030-01-07 03:00+00','2030-01-07 04:00+00','2030-01-07 04:15+00','completed','staff',ua);
 INSERT INTO products (id,tenant_id,code,name,kind,base_unit,created_by)
  VALUES (pa,a,'SA','Stock A','consumable','hop',ua),(pa2,a,'SA2','Stock A2','consumable','hop',ua),(pa3,a,'SA3','Stock A3','consumable','hop',ua);
 INSERT INTO warehouses (id,tenant_id,name) VALUES (wa,a,'Warehouse A'),(wa2,a,'Warehouse A2');
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
  VALUES (receipt,a,'PN-20300107-0001','receipt','manual',wa,'user',ua);
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,dest_warehouse_id,actor_kind,created_by)
  VALUES (transfer,a,'CK-20300107-0001','transfer','manual',wa,wa2,'user',ua);
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,reverses_document_id,actor_kind,created_by)
  VALUES (reversal,a,'HU-20300107-0001','reversal','manual',wa,receipt,'user',ua);
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,appointment_id,actor_kind,created_by)
  VALUES (auto_doc,a,'XT-20300107-0001','consumption','auto_deduct',wa,appt,'system',NULL);
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,appointment_id,actor_kind,created_by)
  VALUES (manual_consumption,a,'XT-20300107-0002','consumption','manual',wa,appt,'user',ua);
 INSERT INTO stock_auto_deduction_claims (tenant_id,appointment_id) VALUES (a,appt);
 INSERT INTO stock_pending_issues (id,tenant_id,appointment_id,product_id,warehouse_id,shortage_quantity,reason_code,source_document_id)
  VALUES (issue_stock,a,appt,pa,wa,0.001,'insufficient_stock',auto_doc),
   (issue_no_warehouse,a,appt,pa2,NULL,1,'no_default_warehouse',NULL);
 INSERT INTO stock_pending_issue_resolutions (id,tenant_id,pending_issue_id,outcome,document_id,actor_user_id)
  VALUES (resolution_retry,a,issue_stock,'retried',manual_consumption,ua);
 INSERT INTO stock_pending_issue_resolutions (id,tenant_id,pending_issue_id,outcome,reason,actor_user_id)
  VALUES (resolution_dismiss,a,issue_no_warehouse,'dismissed','Reviewed',ua);

 -- Length boundaries and a manual consumption do not collide with the auto-deduct uniqueness key.
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by,note,reason_code)
  VALUES (gen_random_uuid(),a,repeat('c',30),'disposal','manual',wa,'user',ua,repeat('n',500),repeat('r',40));
 INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,appointment_id,actor_kind,created_by)
  VALUES (gen_random_uuid(),a,'XT-MANUAL-SECOND','consumption','manual',wa,appt,'user',ua);

 base := jsonb_build_object('id',gen_random_uuid(),'tenant_id',a,'code','XX-' || substr(gen_random_uuid()::text,1,20),
  'kind','disposal','source','manual','warehouse_id',wa,'actor_kind','user','created_by',ua,'created_at',clock_timestamp());
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('code',repeat('x',31)), '23514','stock_documents_code_length'),
  (jsonb_build_object('code',''), '23514','stock_documents_code_length'),
  (jsonb_build_object('note',repeat('x',501)), '23514','stock_documents_note_length'),
  (jsonb_build_object('reason_code',repeat('x',41)), '23514','stock_documents_reason_code_length'),
  (jsonb_build_object('idempotency_key',repeat('x',101),'request_hash',repeat('h',64)), '23514','stock_documents_idempotency_key_length'),
  (jsonb_build_object('kind','bogus'), '23514','stock_documents_kind'),
  (jsonb_build_object('source','bogus'), '23514','stock_documents_source'),
  (jsonb_build_object('kind','receipt','source','auto_deduct'), '23514','stock_documents_auto_source'),
  (jsonb_build_object('kind','consumption','source','purchase_receipt'), '23514','stock_documents_purchase_source'),
  (jsonb_build_object('kind','transfer'), '23514','stock_documents_dest_rule'),
  (jsonb_build_object('kind','receipt','dest_warehouse_id',wa2), '23514','stock_documents_dest_rule'),
  (jsonb_build_object('kind','transfer','dest_warehouse_id',wa), '23514','stock_documents_dest_distinct'),
  (jsonb_build_object('kind','receipt','appointment_id',appt), '23514','stock_documents_appointment_rule'),
  (jsonb_build_object('kind','reversal'), '23514','stock_documents_reversal_rule'),
  (jsonb_build_object('kind','consumption','source','auto_deduct'), '23514','stock_documents_auto_source'),
  (jsonb_build_object('idempotency_key','key'), '23514','stock_documents_idempotency_pair'),
  (jsonb_build_object('actor_kind','robot'), '23514','stock_documents_actor_kind'),
  (jsonb_build_object('created_by',NULL), '23514','stock_documents_actor_pair'),
  (jsonb_build_object('actor_kind','system','created_by',ua), '23514','stock_documents_actor_pair'),
  (jsonb_build_object('warehouse_id',wb), '23503','stock_documents_warehouse_fk'),
  (jsonb_build_object('kind','consumption','appointment_id',apptb), '23503','stock_documents_appointment_fk'),
  (jsonb_build_object('kind','transfer','dest_warehouse_id',wb), '23503','stock_documents_dest_warehouse_fk'),
  (jsonb_build_object('kind','reversal','reverses_document_id',docb), '23503','stock_documents_reverses_fk'),
  (jsonb_build_object('created_by',ub), '23503','stock_documents_created_by_fk')
 ) AS v(p,c,k) LOOP
  BEGIN
   INSERT INTO stock_documents SELECT (jsonb_populate_record(NULL::stock_documents,base || patch)).*;
   RAISE EXCEPTION 'expected %, patch %',code,patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code OR got IS DISTINCT FROM cname THEN
    RAISE EXCEPTION 'expected %/% got %/%: %',code,cname,SQLSTATE,got,patch;
   END IF;
  END;
 END LOOP;
 FOR stmt, code IN SELECT * FROM (VALUES
  ('INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by) VALUES (gen_random_uuid(),$1,''PN-20300107-0001'',''receipt'',''manual'',$2,''user'',$3)', '23505'),
  ('INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,reverses_document_id,actor_kind,created_by) VALUES (gen_random_uuid(),$1,''HU-SECOND'',''reversal'',''manual'',$2,$3,''user'',$4)', '23505'),
  ('INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,idempotency_key,request_hash,actor_kind,created_by) VALUES (gen_random_uuid(),$1,''IDEMPOTENT-2'',''receipt'',''manual'',$2,''key'',''hash'',''user'',$3)', '23505'),
  ('INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,appointment_id,actor_kind) VALUES (gen_random_uuid(),$1,''AUTO-SECOND'',''consumption'',''auto_deduct'',$2,$3,''system'')', '23505')
 ) AS v(s,c) LOOP
  BEGIN
   IF stmt LIKE '%HU-SECOND%' THEN EXECUTE stmt USING a,wa,receipt,ua;
   ELSIF stmt LIKE '%IDEMPOTENT%' THEN
    INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,idempotency_key,request_hash,actor_kind,created_by)
     VALUES (gen_random_uuid(),a,'IDEMPOTENT-1','receipt','manual',wa,'key','hash','user',ua);
    EXECUTE stmt USING a,wa,ua;
   ELSIF stmt LIKE '%AUTO-SECOND%' THEN EXECUTE stmt USING a,wa,appt;
   ELSE EXECUTE stmt USING a,wa,ua; END IF;
   RAISE EXCEPTION 'expected %, statement %',code,stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got %: %',code,SQLSTATE,stmt; END IF;
  END;
 END LOOP;

 -- Claims are unique by tenant+appointment and use a tenant-leading composite FK.
 BEGIN
  INSERT INTO stock_auto_deduction_claims (tenant_id,appointment_id) VALUES (a,appt);
  RAISE EXCEPTION 'expected duplicate claim';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  INSERT INTO stock_auto_deduction_claims (tenant_id,appointment_id) VALUES (a,apptb);
  RAISE EXCEPTION 'expected cross-tenant appointment FK';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;

 pending_base := jsonb_build_object('id',gen_random_uuid(),'tenant_id',a,'appointment_id',appt,
  'product_id',pa,'warehouse_id',wa,'shortage_quantity',1,'reason_code','insufficient_stock','source_document_id',auto_doc,'created_at',clock_timestamp());
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('warehouse_id',wa2,'reason_code','no_default_warehouse','source_document_id',NULL), '23514','stock_pending_issues_reason_shape'),
  (jsonb_build_object('warehouse_id',NULL), '23514','stock_pending_issues_reason_shape'),
  (jsonb_build_object('source_document_id',NULL), '23514','stock_pending_issues_reason_shape'),
  (jsonb_build_object('shortage_quantity',0), '23514','stock_pending_issues_shortage_positive'),
  (jsonb_build_object('shortage_quantity',-0.001), '23514','stock_pending_issues_shortage_positive'),
  (jsonb_build_object('reason_code','unknown'), '23514','stock_pending_issues_reason_code'),
  (jsonb_build_object('product_id',pa3,'warehouse_id',wb), '23503','stock_pending_issues_warehouse_fk'),
  (jsonb_build_object('product_id',pb), '23503','stock_pending_issues_product_fk'),
  (jsonb_build_object('appointment_id',apptb), '23503','stock_pending_issues_appointment_fk'),
  (jsonb_build_object('product_id',pa3,'source_document_id',docb), '23503','stock_pending_issues_source_document_fk')
 ) AS v(p,c,k) LOOP
  BEGIN
   INSERT INTO stock_pending_issues SELECT (jsonb_populate_record(NULL::stock_pending_issues,pending_base || patch)).*;
   RAISE EXCEPTION 'expected %, patch %',code,patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code OR got IS DISTINCT FROM cname THEN
    RAISE EXCEPTION 'expected %/% got %/%: %',code,cname,SQLSTATE,got,patch;
   END IF;
  END;
 END LOOP;
 BEGIN
  INSERT INTO stock_pending_issues (id,tenant_id,appointment_id,product_id,warehouse_id,shortage_quantity,reason_code,source_document_id)
   VALUES (gen_random_uuid(),a,appt,pa,wa,1,'insufficient_stock',auto_doc);
  RAISE EXCEPTION 'expected duplicate appointment/product issue';
 EXCEPTION WHEN unique_violation THEN NULL; END;


 INSERT INTO stock_pending_issues (id,tenant_id,appointment_id,product_id,warehouse_id,shortage_quantity,reason_code,source_document_id)
  VALUES (issue_third,a,appt,pa3,wa,1,'insufficient_stock',auto_doc);
 resolution_base := jsonb_build_object('id',gen_random_uuid(),'tenant_id',a,'pending_issue_id',issue_stock,
  'outcome','retried','document_id',manual_consumption,'actor_user_id',ua,'created_at',clock_timestamp());
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('document_id',NULL), '23514','stock_pending_issue_resolutions_document_rule'),
  (jsonb_build_object('outcome','dismissed'), '23514','stock_pending_issue_resolutions_document_rule'),
  (jsonb_build_object('pending_issue_id',issue_no_warehouse), '23505','stock_pending_issue_resolutions_pending_issue_key'),
  (jsonb_build_object('outcome','unknown','document_id',NULL), '23514','stock_pending_issue_resolutions_outcome'),
  (jsonb_build_object('outcome','dismissed','document_id',NULL,'reason',NULL), '23514','stock_pending_issue_resolutions_reason_required'),
  (jsonb_build_object('reason',repeat('x',501)), '23514','stock_pending_issue_resolutions_reason_length'),
  (jsonb_build_object('pending_issue_id',issue_third,'actor_user_id',ub), '23503','stock_pending_issue_resolutions_actor_fk'),
  (jsonb_build_object('pending_issue_id',gen_random_uuid()), '23503','stock_pending_issue_resolutions_pending_issue_fk'),
  (jsonb_build_object('pending_issue_id',issue_third,'document_id',docb), '23503','stock_pending_issue_resolutions_document_fk')
 ) AS v(p,c,k) LOOP
  BEGIN
   INSERT INTO stock_pending_issue_resolutions SELECT (jsonb_populate_record(NULL::stock_pending_issue_resolutions,resolution_base || patch)).*;
   RAISE EXCEPTION 'expected %, patch %',code,patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code OR got IS DISTINCT FROM cname THEN
    RAISE EXCEPTION 'expected %/% got %/%: %',code,cname,SQLSTATE,got,patch;
   END IF;
  END;
 END LOOP;

 -- Revoke UPDATE/DELETE is reinforced by triggers even when the owner explicitly grants both.
 GRANT UPDATE, DELETE ON stock_documents, stock_auto_deduction_claims,
  stock_pending_issues, stock_pending_issue_resolutions TO spa_app;
 FOR stmt IN SELECT * FROM (VALUES
  ('UPDATE stock_documents SET note = ''changed'' WHERE id = ''' || receipt || ''''),
  ('DELETE FROM stock_documents WHERE id = ''' || receipt || ''''),
  ('UPDATE stock_auto_deduction_claims SET created_at = created_at WHERE tenant_id = ''' || a || ''''),
  ('DELETE FROM stock_auto_deduction_claims WHERE tenant_id = ''' || a || ''''),
  ('UPDATE stock_pending_issues SET created_at = created_at WHERE id = ''' || issue_stock || ''''),
  ('DELETE FROM stock_pending_issues WHERE id = ''' || issue_stock || ''''),
  ('UPDATE stock_pending_issue_resolutions SET created_at = created_at WHERE id = ''' || resolution_retry || ''''),
  ('DELETE FROM stock_pending_issue_resolutions WHERE id = ''' || resolution_retry || '''')
 ) AS v(s) LOOP
  BEGIN
   EXECUTE stmt;
   RAISE EXCEPTION 'expected append-only rejection: %',stmt;
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 END LOOP;
 BEGIN
  TRUNCATE stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements;
  RAISE EXCEPTION 'expected no_truncate rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;

 -- Forced RLS: B cannot see A and cannot insert rows naming A; empty tenant setting fails closed.
 PERFORM set_config('app.tenant_id',b::text,true);
 FOR r IN SELECT unnest(tables) AS tbl LOOP
  EXECUTE format('SELECT count(*) FROM %s WHERE tenant_id = $1',r.tbl) INTO n USING a;
  IF n <> 0 THEN RAISE EXCEPTION 'tenant B can see rows of A in %',r.tbl; END IF;
 END LOOP;
 BEGIN
  INSERT INTO stock_documents (id,tenant_id,code,kind,source,warehouse_id,actor_kind,created_by)
   VALUES (gen_random_uuid(),a,'CROSS-TENANT','receipt','manual',wa,'user',ua);
  RAISE EXCEPTION 'expected tenant insert rejection';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('app.tenant_id','',true);
 BEGIN
  PERFORM count(*) FROM stock_documents;
  RAISE EXCEPTION 'expected missing tenant context error';
 EXCEPTION WHEN invalid_text_representation THEN NULL; END;
END
$suite$;
ROLLBACK;
