-- S4-03a, migration 0055: exact catalog and owner-side data contract of appointments and the
-- append-only appointment_status_history; always rolled back. Rows are inserted with
-- source = 'staff' or 'walk_in' (S30-01a) only: source = 'booking_link' appears in negative cases
-- stopped by a CHECK (CHECKs run before the booking_links FK that 0056 adds; its positive cases
-- live in booking-links-holds.test.sql).
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 u1 uuid := gen_random_uuid(); u2 uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 cust uuid := gen_random_uuid(); cust2 uuid := gen_random_uuid(); custb uuid := gen_random_uuid();
 svc uuid := gen_random_uuid(); svc2 uuid := gen_random_uuid(); svcb uuid := gen_random_uuid();
 res uuid := gen_random_uuid(); res2 uuid := gen_random_uuid();
 pkg uuid := gen_random_uuid(); pkg_item uuid := gen_random_uuid(); walk_in uuid := gen_random_uuid();
 appt uuid := gen_random_uuid(); hist uuid := gen_random_uuid();
 t0 constant timestamptz := '2030-01-07 03:00+00';
 base jsonb; patch jsonb; hbase jsonb;
 r record; got text; n int; role text; priv text; stmt text; code text; cname text; ts timestamptz;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.appointments'::regclass, 'public.appointment_status_history'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- ===== Catalog, per table: owner, RLS, policy, table ACL, columns, column ACL, triggers,
 -- constraints, index count, and what spa_app must not hold.
 FOR r IN SELECT * FROM (VALUES
  ('public.appointments'::regclass, 'spa_app:INSERT,spa_app:SELECT',
   'id,tenant_id,customer_id,branch_id,service_id,performer_user_id,preferred_performer_user_id,resource_id,starts_at,ends_at,blocked_until,proposed_starts_at,proposed_ends_at,proposed_expires_at,status,source,booking_link_id,created_by,customer_note,internal_note,contact_name,contact_phone_e164,consent_text_version,consented_at,customer_not_notified,idempotency_key,version,created_at,updated_at,performer_ack_at,performer_ack_by,customer_package_item_id',
   'blocked_until:spa_app:UPDATE,customer_not_notified:spa_app:UPDATE,ends_at:spa_app:UPDATE,internal_note:spa_app:UPDATE,performer_ack_at:spa_app:UPDATE,performer_ack_by:spa_app:UPDATE,performer_user_id:spa_app:UPDATE,preferred_performer_user_id:spa_app:UPDATE,proposed_ends_at:spa_app:UPDATE,proposed_expires_at:spa_app:UPDATE,proposed_starts_at:spa_app:UPDATE,resource_id:spa_app:UPDATE,starts_at:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE',
   'keys_final:refuse_column_change(),no_truncate:refuse_truncate()',
   'appointments_booking_link_fk,appointments_branch_fk,appointments_consent_pair,appointments_consent_required,appointments_consent_text_version_format,appointments_contact_name_length,appointments_contact_phone_format,appointments_created_by_fk,appointments_customer_fk,appointments_customer_note_length,appointments_idempotency_key_length,appointments_internal_note_length,appointments_package_item_fk,appointments_package_item_source,appointments_performer_ack_by_fk,appointments_performer_ack_pair,appointments_performer_fk,appointments_performer_required,appointments_pkey,appointments_preferred_performer_fk,appointments_proposal_complete,appointments_proposal_order,appointments_proposal_required,appointments_resource_fk,appointments_service_fk,appointments_source,appointments_source_creator,appointments_source_link,appointments_status,appointments_tenant_id_id_branch_id_key,appointments_tenant_id_id_key,appointments_time_order,appointments_version_positive',
   18, ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']),
  ('public.appointment_status_history'::regclass, 'spa_app:SELECT',
   'id,tenant_id,appointment_id,from_status,to_status,actor_kind,actor_user_id,reason_code,reason,created_at',
   'actor_kind:spa_app:INSERT,actor_user_id:spa_app:INSERT,appointment_id:spa_app:INSERT,from_status:spa_app:INSERT,id:spa_app:INSERT,reason:spa_app:INSERT,reason_code:spa_app:INSERT,tenant_id:spa_app:INSERT,to_status:spa_app:INSERT',
   'append_only:refuse_update_delete(),no_truncate:refuse_truncate()',
   'appointment_status_history_actor_fk,appointment_status_history_actor_kind,appointment_status_history_actor_pair,appointment_status_history_appointment_fk,appointment_status_history_from_status,appointment_status_history_pkey,appointment_status_history_reason_code_format,appointment_status_history_reason_length,appointment_status_history_tenant_id_id_key,appointment_status_history_to_status',
    5, ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
 ) AS v(tbl, acl, cols, colacl, trg, cons, idx, app_denied) LOOP
  SELECT count(*) INTO n FROM pg_class
   WHERE oid = r.tbl AND relrowsecurity AND relforcerowsecurity
    AND pg_get_userbyid(relowner) = 'spa_migrator';
  IF n <> 1 THEN RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', r.tbl; END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = r.tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', r.tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = r.tbl AND x.grantee <> c.relowner) AS acl;
  IF got IS DISTINCT FROM r.acl THEN RAISE EXCEPTION '%: table ACL is %', r.tbl, got; END IF;
  SELECT string_agg(attname, ',' ORDER BY attnum) INTO got FROM pg_attribute
   WHERE attrelid = r.tbl AND attnum > 0 AND NOT attisdropped;
  IF got IS DISTINCT FROM r.cols THEN RAISE EXCEPTION '%: columns are %', r.tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
     || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
     FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = r.tbl) grants;
  IF got IS DISTINCT FROM r.colacl THEN RAISE EXCEPTION '%: column ACL is %', r.tbl, got; END IF;
  FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_relay', 'spa_gateway'] LOOP
   FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege(role, r.tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
     AND has_any_column_privilege(role, r.tbl, priv)) THEN
     RAISE EXCEPTION '%: % has %', r.tbl, role, priv;
    END IF;
   END LOOP;
  END LOOP;
  FOREACH priv IN ARRAY r.app_denied LOOP
   IF has_table_privilege('spa_app', r.tbl, priv) OR (priv IN ('UPDATE', 'REFERENCES')
    AND has_any_column_privilege('spa_app', r.tbl, priv)) THEN
    RAISE EXCEPTION '%: spa_app has %', r.tbl, priv;
   END IF;
  END LOOP;
  SELECT string_agg(t.tgname || ':' || p.oid::regprocedure::text, ',' ORDER BY t.tgname COLLATE "C")
   INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE t.tgrelid = r.tbl AND NOT t.tgisinternal;
  IF got IS DISTINCT FROM r.trg THEN RAISE EXCEPTION '%: triggers are %', r.tbl, got; END IF;
  SELECT string_agg(conname, ',' ORDER BY conname COLLATE "C") INTO got FROM pg_constraint WHERE conrelid = r.tbl;
  IF got IS DISTINCT FROM r.cons THEN RAISE EXCEPTION '%: constraints are %', r.tbl, got; END IF;
  SELECT count(*) INTO n FROM pg_index WHERE indrelid = r.tbl;
  IF n <> r.idx THEN RAISE EXCEPTION '%: % indexes, expected %', r.tbl, n, r.idx; END IF;
 END LOOP;
 -- Exact keys and foreign keys: tenant-leading, no ON DELETE action except the chosen package line
 -- (0139: SET NULL of that column only, never tenant_id). The booking_link_id FK of 0056 is checked
 -- in booking-links-holds.test.sql.
 FOR r IN SELECT * FROM (VALUES
  ('appointments_pkey', 'PRIMARY KEY (id)'),
  ('appointments_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('appointments_tenant_id_id_branch_id_key', 'UNIQUE (tenant_id, id, branch_id)'),
  ('appointments_customer_fk', 'FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id)'),
  ('appointments_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)'),
  ('appointments_service_fk', 'FOREIGN KEY (tenant_id, branch_id, service_id) REFERENCES branch_services(tenant_id, branch_id, service_id)'),
  ('appointments_performer_fk', 'FOREIGN KEY (tenant_id, branch_id, performer_user_id) REFERENCES branch_performers(tenant_id, branch_id, user_id)'),
  ('appointments_preferred_performer_fk', 'FOREIGN KEY (tenant_id, branch_id, preferred_performer_user_id) REFERENCES branch_performers(tenant_id, branch_id, user_id)'),
  ('appointments_resource_fk', 'FOREIGN KEY (tenant_id, branch_id, resource_id) REFERENCES resources(tenant_id, branch_id, id)'),
  ('appointments_created_by_fk', 'FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)'),
  ('appointments_performer_ack_by_fk', 'FOREIGN KEY (tenant_id, performer_ack_by) REFERENCES users(tenant_id, id)'),
  ('appointments_package_item_fk', 'FOREIGN KEY (tenant_id, customer_package_item_id) REFERENCES customer_package_items(tenant_id, id) ON DELETE SET NULL (customer_package_item_id)'),
  ('appointment_status_history_pkey', 'PRIMARY KEY (id)'),
  ('appointment_status_history_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('appointment_status_history_appointment_fk', 'FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)'),
  ('appointment_status_history_actor_fk', 'FOREIGN KEY (tenant_id, actor_user_id) REFERENCES users(tenant_id, id)')
 ) AS v(name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conname = r.name AND conrelid = ANY(tables);
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 -- Index definitions (ERD §14), the partial ones with their exact predicate shape.
 FOR r IN SELECT * FROM (VALUES
  ('appointments_branch_day_idx', 'CREATE INDEX % USING btree (tenant_id, branch_id, starts_at)'),
  ('appointments_performer_idx', 'CREATE INDEX % USING btree (tenant_id, performer_user_id, starts_at) WHERE (performer_user_id IS NOT NULL)'),
  ('appointments_resource_idx', 'CREATE INDEX % USING btree (tenant_id, resource_id, starts_at) WHERE (resource_id IS NOT NULL)'),
  ('appointments_customer_idx', 'CREATE INDEX % USING btree (tenant_id, customer_id, starts_at DESC)'),
  ('appointments_open_idx', 'CREATE INDEX % USING btree (tenant_id, branch_id, created_at) WHERE (status = ANY (ARRAY[''pending''::text, ''proposed''::text]))'),
  ('appointments_proposal_expiry_idx', 'CREATE INDEX % USING btree (tenant_id, proposed_expires_at) WHERE (status = ''proposed''::text)'),
  ('appointments_open_link_key', 'CREATE UNIQUE INDEX % USING btree (tenant_id, booking_link_id) WHERE ((status = ANY (ARRAY[''pending''::text, ''proposed''::text])) AND (booking_link_id IS NOT NULL))'),
  ('appointments_idempotency_key', 'CREATE UNIQUE INDEX % USING btree (tenant_id, booking_link_id, idempotency_key) WHERE (idempotency_key IS NOT NULL)'),
  ('appointments_customer_app_idempotency_key', 'CREATE UNIQUE INDEX % USING btree (tenant_id, customer_id, idempotency_key) WHERE ((source = ''customer_app''::text) AND (idempotency_key IS NOT NULL))'),
  ('appointments_service_idx', 'CREATE INDEX % USING btree (tenant_id, service_id)'),
  ('appointments_preferred_performer_idx', 'CREATE INDEX % USING btree (tenant_id, preferred_performer_user_id) WHERE (preferred_performer_user_id IS NOT NULL)'),
  ('appointments_created_by_idx', 'CREATE INDEX % USING btree (tenant_id, created_by) WHERE (created_by IS NOT NULL)'),
  ('appointments_performer_ack_by_idx', 'CREATE INDEX % USING btree (tenant_id, performer_ack_by) WHERE (performer_ack_by IS NOT NULL)'),
  ('appointments_package_item_idx', 'CREATE INDEX % USING btree (tenant_id, customer_package_item_id) WHERE (customer_package_item_id IS NOT NULL)'),
  ('appointment_status_history_appointment_idx', 'CREATE INDEX % USING btree (tenant_id, appointment_id, created_at, id)'),
   ('appointment_status_history_actor_idx', 'CREATE INDEX % USING btree (tenant_id, actor_user_id) WHERE (actor_user_id IS NOT NULL)'),
   ('appointment_status_history_completed_idx', 'CREATE INDEX % USING btree (tenant_id, created_at) WHERE (to_status = ''completed''::text)')
 ) AS v(name, def) LOOP
  got := pg_get_indexdef(('public.' || r.name)::regclass);
  IF got NOT LIKE r.def THEN RAISE EXCEPTION '%: index is %', r.name, got; END IF;
 END LOOP;
 -- keys_final watches exactly the final columns, before every UPDATE row.
 SELECT pg_get_triggerdef(t.oid) INTO got FROM pg_trigger t
  WHERE t.tgrelid = 'public.appointments'::regclass AND t.tgname = 'keys_final' AND t.tgenabled = 'O';
 IF got IS DISTINCT FROM 'CREATE TRIGGER keys_final BEFORE UPDATE ON public.appointments FOR EACH ROW EXECUTE FUNCTION refuse_column_change(''customer_id'', ''branch_id'', ''service_id'', ''source'', ''booking_link_id'', ''created_by'')' THEN
  RAISE EXCEPTION 'keys_final is %', got;
 END IF;
 SELECT pg_get_triggerdef(t.oid) INTO got FROM pg_trigger t
  WHERE t.tgrelid = 'public.appointment_status_history'::regclass AND t.tgname = 'append_only' AND t.tgenabled = 'O';
 IF got IS DISTINCT FROM 'CREATE TRIGGER append_only BEFORE DELETE OR UPDATE ON public.appointment_status_history FOR EACH ROW EXECUTE FUNCTION refuse_update_delete()' THEN
  RAISE EXCEPTION 'append_only is %', got;
 END IF;

 -- ===== Data. Tenant B first, then tenant A (the context stays A below).
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Other','other@spa.vn');
 INSERT INTO customers (id,tenant_id,source) VALUES (custb,b,'manual');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (svcb,b,'Massage',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (b,bb,svcb);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (b,bb,ub);
 INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (gen_random_uuid(),b,custb,bb,svcb,ub,t0,t0 + interval '1 hour',t0 + interval '1 hour',
   'pending','staff',ub);
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch'), (ba2,a,'Branch 2');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (u1,a,'Staff','staff@spa.vn'),
  (u2,a,'Other','other@spa.vn');
 INSERT INTO customers (id,tenant_id,source) VALUES (cust,a,'manual'), (cust2,a,'manual');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (svc,a,'Massage',60), (svc2,a,'Laser',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (a,ba,svc), (a,ba2,svc2);
 INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (res,a,ba,'Room','room'), (res2,a,ba2,'Room','room');
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (a,ba,u1), (a,ba2,u2);

 -- A complete staff appointment as jsonb; each case below overrides some keys.
 base := jsonb_build_object('id', gen_random_uuid(), 'tenant_id', a, 'customer_id', cust,
  'branch_id', ba, 'service_id', svc, 'performer_user_id', u1, 'resource_id', res,
  'starts_at', t0, 'ends_at', t0 + interval '1 hour', 'blocked_until', t0 + interval '75 minutes',
  'status', 'pending', 'source', 'staff', 'created_by', u1, 'customer_not_notified', false,
  'version', 1, 'created_at', now(), 'updated_at', now());
 -- Accepted: the base row itself, defaults applied when columns are omitted.
 INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (appt,a,cust,ba,svc,u1,res,t0,t0 + interval '1 hour',t0 + interval '75 minutes','pending','staff',u1);
 SELECT count(*) INTO n FROM appointments
  WHERE id = appt AND version = 1 AND NOT customer_not_notified AND created_at IS NOT NULL AND updated_at IS NOT NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'appointments defaults differ'; END IF;
 -- Accepted variants: cancelled and rejected without a performer; a complete proposal; every
 -- optional text at its maximum; a staff row may carry an idempotency key; a walk-in with its
 -- creator and no chosen package line.
 FOR patch IN SELECT * FROM (VALUES
  (jsonb_build_object('status', 'cancelled', 'performer_user_id', NULL)),
  (jsonb_build_object('status', 'rejected', 'performer_user_id', NULL, 'resource_id', NULL)),
  (jsonb_build_object('status', 'proposed', 'proposed_starts_at', t0 + interval '1 day',
   'proposed_ends_at', t0 + interval '25 hours', 'proposed_expires_at', t0)),
  (jsonb_build_object('customer_note', repeat('n', 500), 'internal_note', repeat('i', 1000),
   'contact_name', repeat('c', 200), 'contact_phone_e164', '+84901234567',
   'consent_text_version', 'v1.0-2026_11', 'consented_at', now(),
   'idempotency_key', repeat('k', 64), 'preferred_performer_user_id', u1)),
  (jsonb_build_object('idempotency_key', repeat('k', 8), 'ends_at', t0 + interval '1 hour',
   'blocked_until', t0 + interval '1 hour')),
  (jsonb_build_object('source', 'walk_in'))
 ) AS v(p) LOOP
  INSERT INTO appointments SELECT (jsonb_populate_record(NULL::appointments, base || jsonb_build_object('id', gen_random_uuid()) || patch)).*;
 END LOOP;
 -- A walk-in keeps its chosen package line; deleting the line clears that column only.
 INSERT INTO customer_packages (id,tenant_id,customer_id,title,created_by) VALUES (pkg,a,cust,'Package',u1);
 INSERT INTO customer_package_items (id,tenant_id,package_id,service_id,sessions_included) VALUES (pkg_item,a,pkg,svc,3);
 INSERT INTO appointments SELECT (jsonb_populate_record(NULL::appointments, base
  || jsonb_build_object('id', walk_in, 'source', 'walk_in', 'customer_package_item_id', pkg_item))).*;
 SELECT count(*) INTO n FROM appointments WHERE id = walk_in AND customer_package_item_id = pkg_item;
 IF n <> 1 THEN RAISE EXCEPTION 'walk-in did not keep its package line'; END IF;
 DELETE FROM customer_package_items WHERE id = pkg_item;
 SELECT count(*) INTO n FROM appointments WHERE id = walk_in AND tenant_id = a
  AND customer_package_item_id IS NULL AND source = 'walk_in' AND created_by = u1;
 IF n <> 1 THEN RAISE EXCEPTION 'deleting the package line did not only clear the choice'; END IF;

 -- Rejected rows: patch over base, expected SQLSTATE and constraint name.
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('status', 'unknown'), '23514', 'appointments_status'),
  (jsonb_build_object('source', 'phone', 'created_by', NULL), '23514', 'appointments_source'),
  (jsonb_build_object('source', 'walk_in', 'created_by', NULL), '23514', 'appointments_source_creator'),
  (jsonb_build_object('customer_package_item_id', gen_random_uuid()), '23514', 'appointments_package_item_source'),
  (jsonb_build_object('ends_at', t0), '23514', 'appointments_time_order'),
  (jsonb_build_object('blocked_until', t0 + interval '59 minutes'), '23514', 'appointments_time_order'),
  (jsonb_build_object('status', 'confirmed', 'performer_user_id', NULL), '23514', 'appointments_performer_required'),
  (jsonb_build_object('status', 'pending', 'performer_user_id', NULL), '23514', 'appointments_performer_required'),
  (jsonb_build_object('status', 'no_show', 'performer_user_id', NULL), '23514', 'appointments_performer_required'),
  (jsonb_build_object('status', 'proposed'), '23514', 'appointments_proposal_required'),
  (jsonb_build_object('proposed_starts_at', t0 + interval '1 day'), '23514', 'appointments_proposal_complete'),
  (jsonb_build_object('proposed_starts_at', t0 + interval '1 day', 'proposed_ends_at', t0 + interval '25 hours'), '23514', 'appointments_proposal_complete'),
  (jsonb_build_object('status', 'proposed', 'proposed_starts_at', t0 + interval '25 hours',
   'proposed_ends_at', t0 + interval '25 hours', 'proposed_expires_at', t0), '23514', 'appointments_proposal_order'),
  (jsonb_build_object('consent_text_version', 'v1'), '23514', 'appointments_consent_pair'),
  (jsonb_build_object('consented_at', now()), '23514', 'appointments_consent_pair'),
  (jsonb_build_object('source', 'booking_link', 'booking_link_id', gen_random_uuid(), 'created_by', NULL), '23514', 'appointments_consent_required'),
  (jsonb_build_object('booking_link_id', gen_random_uuid()), '23514', 'appointments_source_link'),
  (jsonb_build_object('source', 'booking_link', 'created_by', NULL, 'consent_text_version', 'v1', 'consented_at', now()), '23514', 'appointments_source_link'),
  (jsonb_build_object('created_by', NULL), '23514', 'appointments_source_creator'),
  (jsonb_build_object('source', 'booking_link', 'booking_link_id', gen_random_uuid(), 'consent_text_version', 'v1', 'consented_at', now()), '23514', 'appointments_source_creator'),
  (jsonb_build_object('contact_phone_e164', '0901234567'), '23514', 'appointments_contact_phone_format'),
  (jsonb_build_object('contact_phone_e164', '+0901234567'), '23514', 'appointments_contact_phone_format'),
  (jsonb_build_object('contact_name', ''), '23514', 'appointments_contact_name_length'),
  (jsonb_build_object('contact_name', repeat('c', 201)), '23514', 'appointments_contact_name_length'),
  (jsonb_build_object('idempotency_key', repeat('k', 7)), '23514', 'appointments_idempotency_key_length'),
  (jsonb_build_object('idempotency_key', repeat('k', 65)), '23514', 'appointments_idempotency_key_length'),
  (jsonb_build_object('version', 0), '23514', 'appointments_version_positive'),
  (jsonb_build_object('customer_note', repeat('n', 501)), '23514', 'appointments_customer_note_length'),
  (jsonb_build_object('internal_note', repeat('i', 1001)), '23514', 'appointments_internal_note_length'),
  (jsonb_build_object('consent_text_version', '-v1', 'consented_at', now()), '23514', 'appointments_consent_text_version_format'),
  (jsonb_build_object('consent_text_version', repeat('v', 41), 'consented_at', now()), '23514', 'appointments_consent_text_version_format'),
  (jsonb_build_object('consent_text_version', 'v 1', 'consented_at', now()), '23514', 'appointments_consent_text_version_format'),
  -- Composite FKs (23503): customer of B, service not enabled at the branch, performer without a
  -- row at the branch, resource of another branch, creator of B, preferred performer elsewhere,
  -- a branch of B (its service FK fails with it).
  (jsonb_build_object('customer_id', custb), '23503', 'appointments_customer_fk'),
  (jsonb_build_object('service_id', svc2), '23503', 'appointments_service_fk'),
  (jsonb_build_object('performer_user_id', u2), '23503', 'appointments_performer_fk'),
  (jsonb_build_object('preferred_performer_user_id', u2), '23503', 'appointments_preferred_performer_fk'),
  (jsonb_build_object('resource_id', res2), '23503', 'appointments_resource_fk'),
  (jsonb_build_object('created_by', ub), '23503', 'appointments_created_by_fk'),
  (jsonb_build_object('source', 'walk_in', 'customer_package_item_id', gen_random_uuid()), '23503', 'appointments_package_item_fk'),
  (jsonb_build_object('branch_id', bb, 'service_id', svcb, 'performer_user_id', NULL,
   'resource_id', NULL, 'status', 'cancelled'), '23503', NULL),
  -- Keys: the primary key and FORCE RLS on the owner (a row of tenant B under A's context).
  (jsonb_build_object('id', appt), '23505', NULL),
  (jsonb_build_object('tenant_id', b), '42501', NULL)
 ) AS v(p, c, k) LOOP
  BEGIN
   INSERT INTO appointments SELECT (jsonb_populate_record(NULL::appointments,
    base || CASE WHEN patch ? 'id' THEN '{}'::jsonb ELSE jsonb_build_object('id', gen_random_uuid()) END || patch)).*;
   RAISE EXCEPTION 'expected %: %', code, patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, patch; END IF;
   IF cname IS NOT NULL AND got IS DISTINCT FROM cname THEN RAISE EXCEPTION 'expected %, got constraint %: %', cname, got, patch; END IF;
  END;
 END LOOP;

 -- History: a creation row with the server clock, then an accepted transition by a user.
 INSERT INTO appointment_status_history (id,tenant_id,appointment_id,to_status,actor_kind,actor_user_id)
  VALUES (hist,a,appt,'pending','user',u1);
 SELECT created_at INTO ts FROM appointment_status_history WHERE id = hist;
 IF ts IS NULL OR ts < now() THEN RAISE EXCEPTION 'history created_at is not the clock: %', ts; END IF;
 SELECT pg_get_expr(d.adbin, d.adrelid) INTO got FROM pg_attrdef d
  JOIN pg_attribute c ON c.attrelid = d.adrelid AND c.attnum = d.adnum
  WHERE d.adrelid = 'public.appointment_status_history'::regclass AND c.attname = 'created_at';
 IF got IS DISTINCT FROM 'clock_timestamp()' THEN RAISE EXCEPTION 'history created_at default is %', got; END IF;
 INSERT INTO appointment_status_history (id,tenant_id,appointment_id,from_status,to_status,actor_kind,reason_code,reason)
  VALUES (gen_random_uuid(),a,appt,'pending','confirmed','system','proposal_expired',repeat('r', 300)),
   (gen_random_uuid(),a,appt,'confirmed','cancelled','customer',repeat('a', 40),NULL);
 hbase := jsonb_build_object('tenant_id', a, 'appointment_id', appt, 'from_status', 'pending',
  'to_status', 'confirmed', 'actor_kind', 'user', 'actor_user_id', u1, 'created_at', now());
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('to_status', 'done'), '23514', 'appointment_status_history_to_status'),
  (jsonb_build_object('from_status', 'done'), '23514', 'appointment_status_history_from_status'),
  (jsonb_build_object('actor_kind', 'robot', 'actor_user_id', NULL), '23514', 'appointment_status_history_actor_kind'),
  (jsonb_build_object('actor_user_id', NULL), '23514', 'appointment_status_history_actor_pair'),
  (jsonb_build_object('actor_kind', 'system'), '23514', 'appointment_status_history_actor_pair'),
  (jsonb_build_object('reason_code', 'Bad'), '23514', 'appointment_status_history_reason_code_format'),
  (jsonb_build_object('reason_code', repeat('a', 41)), '23514', 'appointment_status_history_reason_code_format'),
  (jsonb_build_object('reason', repeat('r', 301)), '23514', 'appointment_status_history_reason_length'),
  (jsonb_build_object('appointment_id', gen_random_uuid()), '23503', 'appointment_status_history_appointment_fk'),
  (jsonb_build_object('actor_user_id', ub), '23503', 'appointment_status_history_actor_fk'),
  (jsonb_build_object('tenant_id', b), '42501', NULL)
 ) AS v(p, c, k) LOOP
  BEGIN
   INSERT INTO appointment_status_history SELECT (jsonb_populate_record(NULL::appointment_status_history,
    hbase || jsonb_build_object('id', gen_random_uuid()) || patch)).*;
   RAISE EXCEPTION 'expected %: %', code, patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, patch; END IF;
   IF cname IS NOT NULL AND got IS DISTINCT FROM cname THEN RAISE EXCEPTION 'expected %, got constraint %: %', cname, got, patch; END IF;
  END;
 END LOOP;

 -- Owner-side statements refused for every role: final keys (refuse_column_change, 42501),
 -- append-only history (refuse_update_delete, 42501), TRUNCATE guards (42501).
 FOR stmt, code IN SELECT * FROM (VALUES
  ('UPDATE appointments SET customer_id = $2 WHERE id = $1', '42501'),
  ('UPDATE appointments SET branch_id = $3 WHERE id = $1', '42501'),
  ('UPDATE appointments SET service_id = $4 WHERE id = $1', '42501'),
  ('UPDATE appointments SET source = ''booking_link'' WHERE id = $1', '42501'),
  ('UPDATE appointments SET booking_link_id = $1 WHERE id = $1', '42501'),
  ('UPDATE appointments SET created_by = $5 WHERE id = $1', '42501'),
  ('UPDATE appointment_status_history SET reason = ''x'' WHERE appointment_id = $1', '42501'),
  ('DELETE FROM appointment_status_history WHERE appointment_id = $1', '42501'),
  -- Include both campaign FK descendants so PostgreSQL reaches the no_truncate guard.
    ('TRUNCATE appointments, appointment_status_history, customer_clinical_notes, booking_links, appointment_holds, appointment_reminders, campaign_enrollments, campaign_recipients, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_package_usages, customer_clinical_photos, customer_clinical_session_metrics', '42501'),
  ('TRUNCATE appointments CASCADE', '42501'),
  ('TRUNCATE appointment_status_history', '42501')
 ) AS v(s, c) LOOP
  BEGIN
   IF stmt LIKE 'TRUNCATE %' THEN EXECUTE stmt; ELSE EXECUTE stmt USING appt, cust2, ba2, svc2, u2; END IF;
   RAISE EXCEPTION 'expected %: %', code, stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, stmt; END IF;
  END;
 END LOOP;
 -- The mutable columns stay writable for the owner (the trigger watches the keys only).
 UPDATE appointments SET status = 'confirmed', version = version + 1, internal_note = 'ok',
  starts_at = starts_at + interval '1 hour', ends_at = ends_at + interval '1 hour',
  blocked_until = blocked_until + interval '1 hour', updated_at = now() WHERE id = appt;
 SELECT count(*) INTO n FROM appointment_status_history WHERE appointment_id = appt;
 IF n <> 3 THEN RAISE EXCEPTION 'history has % rows, expected 3', n; END IF;
 -- FORCE RLS: each tenant sees its own rows only.
 FOR r IN SELECT * FROM (VALUES ('appointments', 8, 1), ('appointment_status_history', 3, 0)) AS v(t, na, nb) LOOP
  PERFORM set_config('app.tenant_id', a::text, true);
  EXECUTE format('SELECT count(*) FROM %I', r.t) INTO n;
  IF n <> r.na THEN RAISE EXCEPTION '%: % rows in A, expected %', r.t, n, r.na; END IF;
  EXECUTE format('SELECT count(*) FROM %I WHERE tenant_id = $1', r.t) INTO n USING b;
  IF n <> 0 THEN RAISE EXCEPTION '%: tenant A sees % rows of B', r.t, n; END IF;
  PERFORM set_config('app.tenant_id', b::text, true);
  EXECUTE format('SELECT count(*) FROM %I', r.t) INTO n;
  IF n <> r.nb THEN RAISE EXCEPTION '%: % rows in B, expected %', r.t, n, r.nb; END IF;
 END LOOP;
END
$suite$;
ROLLBACK;
