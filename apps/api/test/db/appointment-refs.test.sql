-- S4-03c, migration 0057: the composite FK of customer_clinical_notes.appointment_id to
-- appointments, its partial index, and the four appointment kinds of notifications.kind
-- (conversation_id null, ref_id = appointment id). Owner side (spa_migrator); always rolled back.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 cust uuid := gen_random_uuid(); custb uuid := gen_random_uuid();
 svc uuid := gen_random_uuid(); svcb uuid := gen_random_uuid();
 appt uuid := gen_random_uuid(); apptb uuid := gen_random_uuid();
 t0 constant timestamptz := '2030-01-07 03:00+00';
 got text; n int; k text;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- ===== Catalog.
 SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
  WHERE conrelid = 'public.customer_clinical_notes'::regclass AND conname = 'customer_clinical_notes_appointment_fk';
 IF got IS DISTINCT FROM 'FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)' THEN
  RAISE EXCEPTION 'customer_clinical_notes_appointment_fk is %', got;
 END IF;
 SELECT count(*) INTO n FROM pg_constraint
  WHERE conname = 'customer_clinical_notes_appointment_fk' AND convalidated AND NOT condeferrable
   AND confdeltype = 'a' AND confupdtype = 'a';
 IF n <> 1 THEN RAISE EXCEPTION 'customer_clinical_notes_appointment_fk must be validated, immediate, NO ACTION'; END IF;
 got := pg_get_indexdef('public.customer_clinical_notes_appointment_idx'::regclass);
 IF got IS DISTINCT FROM 'CREATE INDEX customer_clinical_notes_appointment_idx ON public.customer_clinical_notes USING btree (tenant_id, appointment_id) WHERE (appointment_id IS NOT NULL)' THEN
  RAISE EXCEPTION 'customer_clinical_notes_appointment_idx is %', got;
 END IF;
 -- S7-03b (0076) and S8-05 (0084) extend both kind checks while preserving prior kinds.
 SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
   WHERE conrelid = 'public.notifications'::regclass AND conname = 'notifications_kind';
 IF got IS DISTINCT FROM 'CHECK ((kind = ANY (ARRAY[''mention''::text, ''assigned''::text, ''queue''::text, ''sla''::text, ''appointment_pending''::text, ''appointment_pending_overdue''::text, ''appointment_assigned''::text, ''appointment_proposal_failed''::text, ''time_off_requested''::text, ''time_off_decided''::text, ''shift_changed''::text, ''appointments_affected''::text, ''campaign_pending_approval''::text, ''campaign_decided''::text, ''campaign_auto_paused''::text, ''campaign_ending''::text, ''campaign_ended''::text, ''inventory_alert''::text])))' THEN
  RAISE EXCEPTION 'notifications_kind is %', got;
 END IF;
 SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
  WHERE conrelid = 'public.user_notification_settings'::regclass
    AND conname = 'user_notification_settings_kinds_disabled';
 IF got IS DISTINCT FROM 'CHECK ((kinds_disabled <@ ARRAY[''message''::text, ''queue''::text, ''mention''::text, ''assigned''::text, ''sla''::text, ''time_off_requested''::text, ''time_off_decided''::text, ''shift_changed''::text, ''appointments_affected''::text, ''campaign_pending_approval''::text, ''campaign_decided''::text, ''campaign_auto_paused''::text, ''campaign_ending''::text, ''campaign_ended''::text, ''inventory_alert''::text]))' THEN
  RAISE EXCEPTION 'user_notification_settings_kinds_disabled changed: %', got;
 END IF;

 -- ===== Data. Tenant B first (one appointment), then tenant A (the context stays A below).
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Other','other@spa.vn');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (custb,b,bb,'manual');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (svcb,b,'Massage',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (b,bb,svcb);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (b,bb,ub);
 INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (apptb,b,custb,bb,svcb,ub,t0,t0 + interval '1 hour',t0 + interval '1 hour','pending','staff',ub);
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'Staff','staff@spa.vn');
 INSERT INTO customers (id,tenant_id,primary_branch_id,source) VALUES (cust,a,ba,'manual');
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (svc,a,'Massage',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (a,ba,svc);
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (a,ba,ua);
 INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (appt,a,cust,ba,svc,ua,t0,t0 + interval '1 hour',t0 + interval '1 hour','pending','staff',ua);
 INSERT INTO consents (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
  VALUES (gen_random_uuid(),a,cust,ba,'clinical_data','granted','v1','staff_attested',ua);

 -- Clinical notes: null and an appointment of the same tenant are accepted.
 INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id)
  VALUES (gen_random_uuid(),a,cust,ba,'doctor_note',decode(repeat('ab',40),'hex'),1,ua,NULL),
   (gen_random_uuid(),a,cust,ba,'session_note',decode(repeat('ab',40),'hex'),1,ua,appt);
 SELECT count(*) INTO n FROM customer_clinical_notes WHERE tenant_id = a AND appointment_id = appt;
 IF n <> 1 THEN RAISE EXCEPTION 'note linked to the appointment not stored'; END IF;
 -- Unknown appointment, and the appointment id of tenant B (absent from tenant A): 23503.
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id)
   VALUES (gen_random_uuid(),a,cust,ba,'session_note',decode(repeat('ab',40),'hex'),1,ua,gen_random_uuid());
  RAISE EXCEPTION 'expected 23503: unknown appointment';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;
 BEGIN
  INSERT INTO customer_clinical_notes (id,tenant_id,customer_id,branch_id,kind,body_enc,key_version,author_user_id,appointment_id)
   VALUES (gen_random_uuid(),a,cust,ba,'session_note',decode(repeat('ab',40),'hex'),1,ua,apptb);
  RAISE EXCEPTION 'expected 23503: appointment of another tenant';
 EXCEPTION WHEN sqlstate '23503' THEN NULL; END;

 -- Notifications: the four appointment kinds with conversation_id null and ref_id = appointment;
 -- the four chat kinds still accepted; any other kind 23514.
 FOREACH k IN ARRAY ARRAY['appointment_pending','appointment_pending_overdue','appointment_assigned','appointment_proposal_failed'] LOOP
  INSERT INTO notifications (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
   VALUES (gen_random_uuid(),a,ua,k,NULL,appt,k || ':' || appt::text);
 END LOOP;
 FOREACH k IN ARRAY ARRAY['mention','assigned','queue','sla'] LOOP
  INSERT INTO notifications (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
   VALUES (gen_random_uuid(),a,ua,k,NULL,NULL,'chat:' || k);
 END LOOP;
 SELECT count(*) INTO n FROM notifications WHERE tenant_id = a AND user_id = ua;
 IF n <> 8 THEN RAISE EXCEPTION 'expected 8 notifications, got %', n; END IF;
 BEGIN
  INSERT INTO notifications (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
   VALUES (gen_random_uuid(),a,ua,'appointment_unknown',NULL,appt,'unknown');
  RAISE EXCEPTION 'expected 23514: appointment_unknown';
 EXCEPTION WHEN sqlstate '23514' THEN NULL; END;
 RAISE NOTICE 'S4-03c: clinical note appointment FK (tenant-leading, partial index) and the eight notification kinds verified';
END
$suite$;
ROLLBACK;
