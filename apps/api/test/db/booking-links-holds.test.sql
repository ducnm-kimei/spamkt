-- S4-03b, migration 0056: exact catalog and owner-side data contract of booking_links (token
-- digests, no hard delete) and appointment_holds (temporary rows, delete guard), plus the
-- booking_links FK of appointments; always rolled back. Digests are local sha256 values of random
-- uuids, never a real token. S6-04b, migration 0070: booking_links.campaign_id (INSERT only, FK to
-- a campaign of the same tenant and branch, 'booking' links only). S15-05a, migration 0094 (ADR 0003
-- M3): booking_links_conversation_fk is (tenant_id, conversation_id) only; the link's branch is
-- checked against the conversation account's branch list by the service, not by the DB.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 u1 uuid := gen_random_uuid(); u2 uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 cust uuid := gen_random_uuid(); custb uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); ca2 uuid := gen_random_uuid(); cb uuid := gen_random_uuid();
 cv uuid := gen_random_uuid(); cv2 uuid := gen_random_uuid(); cvb uuid := gen_random_uuid();
 svc uuid := gen_random_uuid(); svcb uuid := gen_random_uuid();
 res uuid := gen_random_uuid(); res2 uuid := gen_random_uuid();
 appt uuid := gen_random_uuid(); appt2 uuid := gen_random_uuid(); appt3 uuid := gen_random_uuid();
 lk uuid := gen_random_uuid(); lk2 uuid := gen_random_uuid(); lkp uuid := gen_random_uuid();
 h1 uuid := gen_random_uuid(); h2 uuid := gen_random_uuid(); hp uuid := gen_random_uuid();
 sga uuid := gen_random_uuid(); sgb uuid := gen_random_uuid(); lkc uuid := gen_random_uuid();
 cp1 uuid := gen_random_uuid(); cp2 uuid := gen_random_uuid(); cpb uuid := gen_random_uuid();
 dig bytea := sha256(gen_random_uuid()::text::bytea);
 t0 constant timestamptz := '2030-01-07 03:00+00';
 lbase jsonb; hbase jsonb; abase jsonb; patch jsonb;
 r record; got text; n int; role text; priv text; stmt text; code text; cname text; ts timestamptz;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.booking_links'::regclass, 'public.appointment_holds'::regclass, 'public.appointments'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;
 -- ===== Catalog, per table.
 FOR r IN SELECT * FROM (VALUES
  ('public.booking_links'::regclass, 'spa_app:SELECT',
   'id,tenant_id,customer_id,branch_id,conversation_id,purpose,appointment_id,token_digest,expires_at,revoked_at,created_by,created_at,updated_at,campaign_id',
   'appointment_id:spa_app:INSERT,branch_id:spa_app:INSERT,campaign_id:spa_app:INSERT,conversation_id:spa_app:INSERT,created_by:spa_app:INSERT,customer_id:spa_app:INSERT,expires_at:spa_app:INSERT,id:spa_app:INSERT,purpose:spa_app:INSERT,revoked_at:spa_app:UPDATE,tenant_id:spa_app:INSERT,token_digest:spa_app:INSERT,updated_at:spa_app:UPDATE',
   'no_truncate:refuse_truncate(),revoked_final:keep_once_set()',
   'booking_links_appointment_fk,booking_links_campaign_fk,booking_links_campaign_purpose,booking_links_conversation_fk,booking_links_created_by_fk,booking_links_customer_fk,booking_links_expiry_window,booking_links_pkey,booking_links_purpose,booking_links_purpose_appointment,booking_links_tenant_id_id_branch_id_key,booking_links_tenant_id_id_key,booking_links_token_digest_key,booking_links_token_digest_length',
   9, ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']),
  ('public.appointment_holds'::regclass, 'spa_app:DELETE,spa_app:SELECT',
   'id,tenant_id,kind,booking_link_id,appointment_id,branch_id,resource_id,performer_user_id,starts_at,ends_at,blocked_until,expires_at,released_at,created_at,updated_at,customer_id',
   'appointment_id:spa_app:INSERT,blocked_until:spa_app:INSERT,booking_link_id:spa_app:INSERT,branch_id:spa_app:INSERT,customer_id:spa_app:INSERT,ends_at:spa_app:INSERT,expires_at:spa_app:INSERT,id:spa_app:INSERT,kind:spa_app:INSERT,performer_user_id:spa_app:INSERT,released_at:spa_app:UPDATE,resource_id:spa_app:INSERT,starts_at:spa_app:INSERT,tenant_id:spa_app:INSERT,updated_at:spa_app:UPDATE',
   'delete_guard:refuse_live_delete(),no_truncate:refuse_truncate(),released_final:keep_once_set()',
   'appointment_holds_appointment_fk,appointment_holds_booking_link_fk,appointment_holds_branch_fk,appointment_holds_customer_fk,appointment_holds_expiry_window,appointment_holds_kind,appointment_holds_kind_appointment,appointment_holds_kind_booking_link,appointment_holds_kind_customer,appointment_holds_performer_fk,appointment_holds_pkey,appointment_holds_resource_fk,appointment_holds_tenant_id_id_key,appointment_holds_time_order',
   9, ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER'])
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
 -- No raw token: purpose is the only text column, token_digest the only column named like a
 -- token, and it is bytea.
 SELECT string_agg(column_name, ',' ORDER BY column_name) INTO got FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'booking_links'
   AND data_type IN ('text', 'character varying', 'character', 'json', 'jsonb');
 IF got IS DISTINCT FROM 'purpose' THEN RAISE EXCEPTION 'booking_links text columns are %', got; END IF;
 SELECT string_agg(column_name || ':' || data_type, ',') INTO got FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'booking_links' AND column_name LIKE '%token%';
 IF got IS DISTINCT FROM 'token_digest:bytea' THEN RAISE EXCEPTION 'booking_links token columns are %', got; END IF;
 -- Exact keys, checks and foreign keys: tenant-leading, branch-bound where a hold or an
 -- appointment points at a link or an appointment, no ON DELETE action.
 FOR r IN SELECT * FROM (VALUES
  ('booking_links_pkey', 'PRIMARY KEY (id)'),
  ('booking_links_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('booking_links_tenant_id_id_branch_id_key', 'UNIQUE (tenant_id, id, branch_id)'),
  ('booking_links_token_digest_key', 'UNIQUE (tenant_id, token_digest)'),
  ('booking_links_token_digest_length', 'CHECK ((octet_length(token_digest) = 32))'),
  ('booking_links_purpose', 'CHECK ((purpose = ANY (ARRAY[''booking''::text, ''proposal''::text])))'),
  ('booking_links_purpose_appointment', 'CHECK (((purpose = ''proposal''::text) = (appointment_id IS NOT NULL)))'),
  ('booking_links_expiry_window', 'CHECK (((expires_at > created_at) AND (expires_at <= (created_at + ''7 days''::interval))))'),
  ('booking_links_customer_fk', 'FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id)'),
  ('booking_links_conversation_fk', 'FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations(tenant_id, id)'),
  ('booking_links_appointment_fk', 'FOREIGN KEY (tenant_id, appointment_id, branch_id) REFERENCES appointments(tenant_id, id, branch_id)'),
  ('booking_links_created_by_fk', 'FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)'),
  ('booking_links_campaign_fk', 'FOREIGN KEY (tenant_id, campaign_id, branch_id) REFERENCES campaigns(tenant_id, id, branch_id)'),
  ('booking_links_campaign_purpose', 'CHECK (((campaign_id IS NULL) OR (purpose = ''booking''::text)))'),
  ('appointment_holds_pkey', 'PRIMARY KEY (id)'),
  ('appointment_holds_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('appointment_holds_kind', 'CHECK ((kind = ANY (ARRAY[''booking''::text, ''proposal''::text, ''portal''::text])))'),
  ('appointment_holds_kind_customer', 'CHECK (((kind = ''portal''::text) = (customer_id IS NOT NULL)))'),
  ('appointment_holds_kind_booking_link', 'CHECK (((kind = ''booking''::text) = (booking_link_id IS NOT NULL)))'),
  ('appointment_holds_kind_appointment', 'CHECK (((kind = ''proposal''::text) = (appointment_id IS NOT NULL)))'),
  ('appointment_holds_time_order', 'CHECK (((starts_at < ends_at) AND (ends_at <= blocked_until)))'),
  ('appointment_holds_expiry_window', 'CHECK (((expires_at > created_at) AND (expires_at <= (created_at + CASE kind WHEN ''booking''::text THEN ''00:15:00''::interval WHEN ''portal''::text THEN ''00:15:00''::interval ELSE ''24:00:00''::interval END))))'),
  ('appointment_holds_customer_fk', 'FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id)'),
  ('appointment_holds_booking_link_fk', 'FOREIGN KEY (tenant_id, booking_link_id, branch_id) REFERENCES booking_links(tenant_id, id, branch_id)'),
  ('appointment_holds_appointment_fk', 'FOREIGN KEY (tenant_id, appointment_id, branch_id) REFERENCES appointments(tenant_id, id, branch_id)'),
  ('appointment_holds_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)'),
  ('appointment_holds_resource_fk', 'FOREIGN KEY (tenant_id, branch_id, resource_id) REFERENCES resources(tenant_id, branch_id, id)'),
  ('appointment_holds_performer_fk', 'FOREIGN KEY (tenant_id, branch_id, performer_user_id) REFERENCES branch_performers(tenant_id, branch_id, user_id)'),
  ('appointments_booking_link_fk', 'FOREIGN KEY (tenant_id, booking_link_id, branch_id) REFERENCES booking_links(tenant_id, id, branch_id)')
 ) AS v(name, def) LOOP
  -- Whitespace collapsed: a CASE is deparsed over several lines.
  SELECT regexp_replace(pg_get_constraintdef(oid), '\s+', ' ', 'g') INTO got FROM pg_constraint
   WHERE conname = r.name AND conrelid = ANY(tables);
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('booking_links_customer_idx', 'CREATE INDEX % USING btree (tenant_id, customer_id, branch_id, purpose, created_at DESC)'),
  ('booking_links_appointment_idx', 'CREATE INDEX % USING btree (tenant_id, appointment_id) WHERE (appointment_id IS NOT NULL)'),
  ('booking_links_conversation_idx', 'CREATE INDEX % USING btree (tenant_id, conversation_id, branch_id)'),
  ('booking_links_created_by_idx', 'CREATE INDEX % USING btree (tenant_id, created_by)'),
  ('booking_links_campaign_idx', 'CREATE INDEX % USING btree (tenant_id, campaign_id, branch_id) WHERE (campaign_id IS NOT NULL)'),
  ('appointment_holds_open_link_key', 'CREATE UNIQUE INDEX % USING btree (tenant_id, booking_link_id) WHERE ((kind = ''booking''::text) AND (released_at IS NULL))'),
  ('appointment_holds_open_proposal_key', 'CREATE UNIQUE INDEX % USING btree (tenant_id, appointment_id) WHERE ((kind = ''proposal''::text) AND (released_at IS NULL))'),
  ('appointment_holds_open_customer_key', 'CREATE UNIQUE INDEX % USING btree (tenant_id, customer_id) WHERE ((kind = ''portal''::text) AND (released_at IS NULL))'),
  ('appointment_holds_performer_idx', 'CREATE INDEX % USING btree (tenant_id, performer_user_id, starts_at)'),
  ('appointment_holds_resource_idx', 'CREATE INDEX % USING btree (tenant_id, resource_id, starts_at) WHERE (resource_id IS NOT NULL)'),
  ('appointment_holds_expiry_idx', 'CREATE INDEX % USING btree (tenant_id, expires_at)'),
  ('appointment_holds_branch_idx', 'CREATE INDEX % USING btree (tenant_id, branch_id)'),
  ('appointments_booking_link_idx', 'CREATE INDEX % USING btree (tenant_id, booking_link_id) WHERE (booking_link_id IS NOT NULL)')
 ) AS v(name, def) LOOP
  got := pg_get_indexdef(('public.' || r.name)::regclass);
  IF got NOT LIKE r.def THEN RAISE EXCEPTION '%: index is %', r.name, got; END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('public.booking_links'::regclass, 'revoked_final', 'CREATE TRIGGER revoked_final BEFORE UPDATE OF revoked_at ON public.booking_links FOR EACH ROW EXECUTE FUNCTION keep_once_set(''revoked_at'')'),
  ('public.appointment_holds'::regclass, 'released_final', 'CREATE TRIGGER released_final BEFORE UPDATE OF released_at ON public.appointment_holds FOR EACH ROW EXECUTE FUNCTION keep_once_set(''released_at'')'),
  ('public.appointment_holds'::regclass, 'delete_guard', 'CREATE TRIGGER delete_guard BEFORE DELETE ON public.appointment_holds FOR EACH ROW EXECUTE FUNCTION refuse_live_delete(''released_at'', ''expires_at'')')
 ) AS v(tbl, name, def) LOOP
  SELECT pg_get_triggerdef(t.oid) INTO got FROM pg_trigger t
   WHERE t.tgrelid = r.tbl AND t.tgname = r.name AND t.tgenabled = 'O';
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: trigger is %', r.name, got; END IF;
 END LOOP;

 -- campaign_id is set once at INSERT (0070): spa_app never updates it.
 IF has_column_privilege('spa_app', 'public.booking_links', 'campaign_id', 'UPDATE') THEN
  RAISE EXCEPTION 'booking_links.campaign_id: spa_app must not hold UPDATE';
 END IF;

 -- ===== Data. Tenant B first, then tenant A (the context stays A below).
 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (b,b,'Test','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'Branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'Other','other@spa.vn');
 INSERT INTO customers (id,tenant_id,source) VALUES (custb,b,'manual');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (cb,b,bb,'zalo_personal');
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
  VALUES (cvb,b,cb,bb,'user','b',custb,now(),now());
 INSERT INTO segments (id,tenant_id,branch_id,name,filter,filter_version,created_by)
  VALUES (sgb,b,bb,'VIP','{}',1,ub);
 INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,segment_id,template,created_by)
  VALUES (cpb,b,bb,cb,'Other',sgb,'Hi',ub);
 INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
  VALUES (gen_random_uuid(),b,custb,bb,cvb,'booking',dig,now() + interval '7 days',ub);
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Test','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'Branch'), (ba2,a,'Branch 2');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (u1,a,'Staff','staff@spa.vn'),
  (u2,a,'Other','other@spa.vn');
 INSERT INTO customers (id,tenant_id,source) VALUES (cust,a,'manual');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (ca,a,ba,'zalo_personal'), (ca2,a,ba2,'zalo_personal');
 INSERT INTO conversations (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status_at,last_message_at)
  VALUES (cv,a,ca,ba,'user','a',cust,now(),now()), (cv2,a,ca2,ba2,'user','a2',cust,now(),now());
 INSERT INTO segments (id,tenant_id,branch_id,name,filter,filter_version,created_by)
  VALUES (sga,a,ba,'VIP','{}',1,u1);
 INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,segment_id,template,created_by)
  VALUES (cp1,a,ba,ca,'Campaign',sga,'Hello',u1), (cp2,a,ba2,ca2,'Campaign 2',sga,'Hello',u1);
 INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES (svc,a,'Massage',60);
 INSERT INTO branch_services (tenant_id,branch_id,service_id) VALUES (a,ba,svc), (a,ba2,svc);
 INSERT INTO resources (id,tenant_id,branch_id,name,kind) VALUES (res,a,ba,'Room','room'), (res2,a,ba2,'Room','room');
 INSERT INTO branch_performers (tenant_id,branch_id,user_id) VALUES (a,ba,u1), (a,ba2,u2);
 INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
  VALUES (appt,a,cust,ba,svc,u1,t0,t0 + interval '1 hour',t0 + interval '1 hour','pending','staff',u1);

 -- ===== booking_links. The same digest as tenant B's link is accepted in A (unique per tenant).
 INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
  VALUES (lk,a,cust,ba,cv,'booking',dig,now() + interval '7 days',u1),
   (lk2,a,cust,ba2,cv2,'booking',sha256(gen_random_uuid()::text::bytea),now() + interval '1 minute',u1);
 INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,purpose,appointment_id,token_digest,expires_at,created_by)
  VALUES (lkp,a,cust,ba,cv,'proposal',appt,sha256(gen_random_uuid()::text::bytea),now() + interval '24 hours',u1);
 -- A campaign booking link at the campaign's branch (0070).
 INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,purpose,campaign_id,token_digest,expires_at,created_by)
  VALUES (lkc,a,cust,ba,cv,'booking',cp1,sha256(gen_random_uuid()::text::bytea),now() + interval '7 days',u1);
 SELECT count(*) INTO n FROM booking_links WHERE id = lkc AND campaign_id = cp1;
 IF n <> 1 THEN RAISE EXCEPTION 'booking_links campaign_id not stored'; END IF;
 SELECT count(*) INTO n FROM booking_links
  WHERE id = lk AND revoked_at IS NULL AND created_at = now() AND updated_at IS NOT NULL;
 IF n <> 1 THEN RAISE EXCEPTION 'booking_links defaults differ'; END IF;
 -- 0094 (ADR 0003 M3): a link may name a branch other than the conversation's creating branch
 -- (cv belongs to ba); the DB only ties the conversation to the tenant.
 INSERT INTO booking_links (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
  VALUES (gen_random_uuid(),a,cust,ba2,cv,'booking',sha256(gen_random_uuid()::text::bytea),now() + interval '7 days',u1);
 SELECT count(*) INTO n FROM booking_links WHERE conversation_id = cv AND branch_id = ba2;
 IF n <> 1 THEN RAISE EXCEPTION 'booking_links: link of branch 2 on a branch 1 conversation not stored'; END IF;
 lbase := jsonb_build_object('tenant_id', a, 'customer_id', cust, 'branch_id', ba,
  'conversation_id', cv, 'purpose', 'booking', 'expires_at', now() + interval '1 day',
  'created_by', u1, 'created_at', now(), 'updated_at', now());
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('token_digest', substring(sha256('x'::bytea) from 1 for 31)), '23514', 'booking_links_token_digest_length'),
  (jsonb_build_object('token_digest', sha256('x'::bytea) || '\x00'::bytea), '23514', 'booking_links_token_digest_length'),
  (jsonb_build_object('purpose', 'other'), '23514', 'booking_links_purpose'),
  (jsonb_build_object('purpose', 'proposal'), '23514', 'booking_links_purpose_appointment'),
  (jsonb_build_object('appointment_id', appt), '23514', 'booking_links_purpose_appointment'),
  (jsonb_build_object('expires_at', now()), '23514', 'booking_links_expiry_window'),
  (jsonb_build_object('expires_at', now() - interval '1 second'), '23514', 'booking_links_expiry_window'),
  (jsonb_build_object('expires_at', now() + interval '7 days 1 second'), '23514', 'booking_links_expiry_window'),
  (jsonb_build_object('token_digest', dig), '23505', 'booking_links_token_digest_key'),
  -- The conversation must exist in the same tenant (0094): another tenant's or an unknown id fails.
  (jsonb_build_object('conversation_id', cvb), '23503', 'booking_links_conversation_fk'),
  (jsonb_build_object('conversation_id', gen_random_uuid()), '23503', 'booking_links_conversation_fk'),
  (jsonb_build_object('customer_id', custb), '23503', 'booking_links_customer_fk'),
  (jsonb_build_object('created_by', ub), '23503', 'booking_links_created_by_fk'),
  (jsonb_build_object('purpose', 'proposal', 'appointment_id', gen_random_uuid()), '23503', 'booking_links_appointment_fk'),
  -- A proposal link of branch 2 (its own conversation) cannot point at an appointment of branch 1.
  (jsonb_build_object('purpose', 'proposal', 'appointment_id', appt, 'branch_id', ba2,
   'conversation_id', cv2), '23503', 'booking_links_appointment_fk'),
  -- campaign_id: same tenant and branch as the link, 'booking' links only (0070).
  (jsonb_build_object('campaign_id', cp2), '23503', 'booking_links_campaign_fk'),
  (jsonb_build_object('campaign_id', gen_random_uuid()), '23503', 'booking_links_campaign_fk'),
  (jsonb_build_object('campaign_id', cpb), '23503', 'booking_links_campaign_fk'),
  (jsonb_build_object('purpose', 'proposal', 'appointment_id', appt, 'campaign_id', cp1), '23514', 'booking_links_campaign_purpose'),
  (jsonb_build_object('tenant_id', b, 'customer_id', custb, 'branch_id', bb, 'conversation_id', cvb, 'created_by', ub), '42501', NULL)
 ) AS v(p, c, k) LOOP
  BEGIN
   INSERT INTO booking_links SELECT (jsonb_populate_record(NULL::booking_links, lbase
    || jsonb_build_object('id', gen_random_uuid(), 'token_digest', sha256(gen_random_uuid()::text::bytea))
    || patch)).*;
   RAISE EXCEPTION 'expected %: %', code, patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, patch; END IF;
   IF cname IS NOT NULL AND got IS DISTINCT FROM cname THEN RAISE EXCEPTION 'expected %, got constraint %: %', cname, got, patch; END IF;
  END;
 END LOOP;
 -- revoked_at keeps its first value (keep_once_set).
 UPDATE booking_links SET revoked_at = '2030-01-01 00:00+00', updated_at = now() WHERE id = lk2;
 UPDATE booking_links SET revoked_at = '2031-01-01 00:00+00' WHERE id = lk2;
 SELECT revoked_at INTO ts FROM booking_links WHERE id = lk2;
 IF ts IS DISTINCT FROM '2030-01-01 00:00+00'::timestamptz THEN RAISE EXCEPTION 'revoked_at became %', ts; END IF;

 -- ===== appointments with source = 'booking_link' (the FK added by 0056).
 abase := jsonb_build_object('tenant_id', a, 'customer_id', cust, 'branch_id', ba, 'service_id', svc,
  'performer_user_id', u1, 'starts_at', t0, 'ends_at', t0 + interval '1 hour',
  'blocked_until', t0 + interval '1 hour', 'status', 'pending', 'source', 'booking_link',
  'booking_link_id', lk, 'consent_text_version', 'v1', 'consented_at', now(),
  'customer_not_notified', false, 'version', 1, 'created_at', now(), 'updated_at', now());
 INSERT INTO appointments SELECT (jsonb_populate_record(NULL::appointments, abase || jsonb_build_object('id', appt2))).*;
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('booking_link_id', lk2), '23503', 'appointments_booking_link_fk'),
  (jsonb_build_object('booking_link_id', gen_random_uuid()), '23503', 'appointments_booking_link_fk'),
  (jsonb_build_object('status', 'proposed', 'proposed_starts_at', t0 + interval '1 day',
   'proposed_ends_at', t0 + interval '25 hours', 'proposed_expires_at', t0), '23505', 'appointments_open_link_key'),
  ('{}'::jsonb, '23505', 'appointments_open_link_key')
 ) AS v(p, c, k) LOOP
  BEGIN
   INSERT INTO appointments SELECT (jsonb_populate_record(NULL::appointments, abase || jsonb_build_object('id', gen_random_uuid()) || patch)).*;
   RAISE EXCEPTION 'expected %: %', code, patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, patch; END IF;
   IF cname IS NOT NULL AND got IS DISTINCT FROM cname THEN RAISE EXCEPTION 'expected %, got constraint %: %', cname, got, patch; END IF;
  END;
 END LOOP;
 -- Once the open request is cancelled, the link can open a new one.
 UPDATE appointments SET status = 'cancelled', version = version + 1 WHERE id = appt2;
 INSERT INTO appointments SELECT (jsonb_populate_record(NULL::appointments, abase
  || jsonb_build_object('id', appt3, 'idempotency_key', 'idem-key-1'))).*;
 BEGIN
  INSERT INTO appointments SELECT (jsonb_populate_record(NULL::appointments, abase
   || jsonb_build_object('id', gen_random_uuid(), 'status', 'cancelled', 'idempotency_key', 'idem-key-1'))).*;
  RAISE EXCEPTION 'expected 23505 on the idempotency key';
 EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
  IF SQLSTATE <> '23505' OR got IS DISTINCT FROM 'appointments_idempotency_key' THEN
   RAISE EXCEPTION 'idempotency: got % % (%)', SQLSTATE, got, SQLERRM;
  END IF;
 END;

 -- ===== appointment_holds. Accepted: a booking hold of lk, a proposal hold of appt.
 INSERT INTO appointment_holds (id,tenant_id,kind,booking_link_id,branch_id,resource_id,performer_user_id,starts_at,ends_at,blocked_until,expires_at)
  VALUES (h1,a,'booking',lk,ba,res,u1,t0,t0 + interval '1 hour',t0 + interval '75 minutes',now() + interval '15 minutes');
 INSERT INTO appointment_holds (id,tenant_id,kind,appointment_id,branch_id,performer_user_id,starts_at,ends_at,blocked_until,expires_at)
  VALUES (hp,a,'proposal',appt,ba,u1,t0,t0 + interval '1 hour',t0 + interval '1 hour',now() + interval '24 hours');
 SELECT count(*) INTO n FROM appointment_holds
  WHERE id IN (h1, hp) AND released_at IS NULL AND created_at = now() AND updated_at IS NOT NULL;
 IF n <> 2 THEN RAISE EXCEPTION 'appointment_holds defaults differ'; END IF;
 hbase := jsonb_build_object('tenant_id', a, 'kind', 'booking', 'booking_link_id', lkp, 'branch_id', ba,
  'performer_user_id', u1, 'starts_at', t0, 'ends_at', t0 + interval '1 hour',
  'blocked_until', t0 + interval '1 hour', 'expires_at', now() + interval '10 minutes',
  'created_at', now(), 'updated_at', now());
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('kind', 'walk_in'), '23514', 'appointment_holds_kind'),
  (jsonb_build_object('booking_link_id', NULL), '23514', 'appointment_holds_kind_booking_link'),
  (jsonb_build_object('appointment_id', appt), '23514', 'appointment_holds_kind_appointment'),
  (jsonb_build_object('kind', 'proposal', 'appointment_id', appt), '23514', 'appointment_holds_kind_booking_link'),
  (jsonb_build_object('kind', 'proposal', 'booking_link_id', NULL), '23514', 'appointment_holds_kind_appointment'),
  (jsonb_build_object('ends_at', t0), '23514', 'appointment_holds_time_order'),
  (jsonb_build_object('blocked_until', t0 + interval '59 minutes'), '23514', 'appointment_holds_time_order'),
  (jsonb_build_object('expires_at', now()), '23514', 'appointment_holds_expiry_window'),
  (jsonb_build_object('expires_at', now() + interval '15 minutes 1 second'), '23514', 'appointment_holds_expiry_window'),
  (jsonb_build_object('kind', 'proposal', 'booking_link_id', NULL, 'appointment_id', appt,
   'expires_at', now() + interval '24 hours 1 second'), '23514', 'appointment_holds_expiry_window'),
  (jsonb_build_object('kind', 'proposal', 'booking_link_id', NULL, 'appointment_id', appt,
   'expires_at', now()), '23514', 'appointment_holds_expiry_window'),
  -- Composite FKs (23503): a link or an appointment of another branch (appt3: no live proposal
  -- hold, unique indexes run before the FK), a performer without a row at the branch, a resource
  -- of another branch.
  (jsonb_build_object('booking_link_id', lk2), '23503', 'appointment_holds_booking_link_fk'),
  (jsonb_build_object('kind', 'proposal', 'booking_link_id', NULL, 'appointment_id', appt3,
   'branch_id', ba2, 'performer_user_id', u2), '23503', 'appointment_holds_appointment_fk'),
  (jsonb_build_object('performer_user_id', u2), '23503', 'appointment_holds_performer_fk'),
  (jsonb_build_object('resource_id', res2), '23503', 'appointment_holds_resource_fk'),
  -- One unreleased hold per link and per proposed appointment.
  (jsonb_build_object('booking_link_id', lk), '23505', 'appointment_holds_open_link_key'),
  (jsonb_build_object('kind', 'proposal', 'booking_link_id', NULL, 'appointment_id', appt), '23505', 'appointment_holds_open_proposal_key'),
  (jsonb_build_object('tenant_id', b), '42501', NULL)
 ) AS v(p, c, k) LOOP
  BEGIN
   INSERT INTO appointment_holds SELECT (jsonb_populate_record(NULL::appointment_holds,
    hbase || jsonb_build_object('id', gen_random_uuid()) || patch)).*;
   RAISE EXCEPTION 'expected %: %', code, patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'expected %, got % (%): %', code, SQLSTATE, SQLERRM, patch; END IF;
   IF cname IS NOT NULL AND got IS DISTINCT FROM cname THEN RAISE EXCEPTION 'expected %, got constraint %: %', cname, got, patch; END IF;
  END;
 END LOOP;
 -- Released holds free the slot; released_at keeps its first value.
 UPDATE appointment_holds SET released_at = '2030-01-01 00:00+00', updated_at = now() WHERE id IN (h1, hp);
 UPDATE appointment_holds SET released_at = '2031-01-01 00:00+00' WHERE id = h1;
 SELECT released_at INTO ts FROM appointment_holds WHERE id = h1;
 IF ts IS DISTINCT FROM '2030-01-01 00:00+00'::timestamptz THEN RAISE EXCEPTION 'released_at became %', ts; END IF;
 INSERT INTO appointment_holds SELECT (jsonb_populate_record(NULL::appointment_holds,
  hbase || jsonb_build_object('id', h2, 'booking_link_id', lk))).*;
 INSERT INTO appointment_holds SELECT (jsonb_populate_record(NULL::appointment_holds,
  hbase || jsonb_build_object('id', gen_random_uuid(), 'kind', 'proposal', 'booking_link_id', NULL, 'appointment_id', appt))).*;
 -- Delete guard: a live hold stays (42501); a released or an expired one can go.
 BEGIN
  DELETE FROM appointment_holds WHERE id = h2;
  RAISE EXCEPTION 'expected 42501 on a live hold delete';
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> '42501' THEN RAISE EXCEPTION 'live delete: got % (%)', SQLSTATE, SQLERRM; END IF;
 END;
 DELETE FROM appointment_holds WHERE id = h1;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'released hold not deleted'; END IF;
 INSERT INTO appointment_holds SELECT (jsonb_populate_record(NULL::appointment_holds, hbase
  || jsonb_build_object('id', gen_random_uuid(), 'booking_link_id', lkp, 'created_at', now() - interval '1 hour',
   'expires_at', now() - interval '50 minutes'))).*;
 DELETE FROM appointment_holds WHERE booking_link_id = lkp AND expires_at <= now();
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'expired hold not deleted'; END IF;

 -- ===== S12-01a: portal holds (customer_id, no link) and customer_app appointments.
 hbase := jsonb_build_object('tenant_id', a, 'kind', 'portal', 'customer_id', cust, 'branch_id', ba,
  'performer_user_id', u1, 'starts_at', t0, 'ends_at', t0 + interval '1 hour',
  'blocked_until', t0 + interval '1 hour', 'expires_at', now() + interval '15 minutes',
  'created_at', now(), 'updated_at', now());
 INSERT INTO appointment_holds SELECT (jsonb_populate_record(NULL::appointment_holds,
  hbase || jsonb_build_object('id', gen_random_uuid()))).*;
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('customer_id', NULL), '23514', 'appointment_holds_kind_customer'),
  (jsonb_build_object('booking_link_id', lk), '23514', 'appointment_holds_kind_booking_link'),
  (jsonb_build_object('kind', 'booking', 'booking_link_id', lkp), '23514', 'appointment_holds_kind_customer'),
  (jsonb_build_object('expires_at', now() + interval '15 minutes 1 second'), '23514', 'appointment_holds_expiry_window'),
  (jsonb_build_object('customer_id', custb), '23503', 'appointment_holds_customer_fk'),
  (jsonb_build_object('starts_at', t0 + interval '2 hours', 'ends_at', t0 + interval '3 hours',
   'blocked_until', t0 + interval '3 hours'), '23505', 'appointment_holds_open_customer_key')
 ) AS v(p, c, k) LOOP
  BEGIN
   INSERT INTO appointment_holds SELECT (jsonb_populate_record(NULL::appointment_holds,
    hbase || jsonb_build_object('id', gen_random_uuid()) || patch)).*;
   RAISE EXCEPTION 'expected %: %', code, patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'portal hold: expected %, got % (%): %', code, SQLSTATE, SQLERRM, patch; END IF;
   IF got IS DISTINCT FROM cname THEN RAISE EXCEPTION 'portal hold: expected %, got constraint %: %', cname, got, patch; END IF;
  END;
 END LOOP;
 UPDATE appointment_holds SET released_at = now(), updated_at = now()
  WHERE kind = 'portal' AND customer_id = cust;
 DELETE FROM appointment_holds WHERE kind = 'portal' AND customer_id = cust;
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'portal hold not deleted'; END IF;
 abase := abase || jsonb_build_object('source', 'customer_app', 'booking_link_id', NULL,
  'consent_text_version', NULL, 'consented_at', NULL, 'idempotency_key', 'portal-key-0001');
 INSERT INTO appointments SELECT (jsonb_populate_record(NULL::appointments,
  abase || jsonb_build_object('id', gen_random_uuid()))).*;
 FOR patch, code, cname IN SELECT * FROM (VALUES
  (jsonb_build_object('booking_link_id', lk, 'idempotency_key', 'portal-key-0002'), '23514', 'appointments_source_link'),
  (jsonb_build_object('created_by', u1, 'idempotency_key', 'portal-key-0003'), '23514', 'appointments_source_creator'),
  (jsonb_build_object('status', 'cancelled'), '23505', 'appointments_customer_app_idempotency_key')
 ) AS v(p, c, k) LOOP
  BEGIN
   INSERT INTO appointments SELECT (jsonb_populate_record(NULL::appointments,
    abase || jsonb_build_object('id', gen_random_uuid()) || patch)).*;
   RAISE EXCEPTION 'expected %: %', code, patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> code THEN RAISE EXCEPTION 'customer_app: expected %, got % (%): %', code, SQLSTATE, SQLERRM, patch; END IF;
   IF got IS DISTINCT FROM cname THEN RAISE EXCEPTION 'customer_app: expected %, got constraint %: %', cname, got, patch; END IF;
  END;
 END LOOP;

 -- TRUNCATE guards for every role (42501); the statement names every referencing table.
 FOR stmt IN SELECT * FROM (VALUES
  ('TRUNCATE appointment_holds'),
   ('TRUNCATE booking_links, appointment_holds, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes, campaign_enrollments, campaign_recipients, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_package_usages, customer_clinical_photos, customer_clinical_session_metrics'),
  ('TRUNCATE booking_links CASCADE')
 ) AS v(s) LOOP
  BEGIN
   EXECUTE stmt;
   RAISE EXCEPTION 'expected 42501: %', stmt;
  EXCEPTION WHEN OTHERS THEN
   IF SQLSTATE <> '42501' THEN RAISE EXCEPTION 'expected 42501, got % (%): %', SQLSTATE, SQLERRM, stmt; END IF;
  END;
 END LOOP;
 -- FORCE RLS: each tenant sees its own rows only.
 FOR r IN SELECT * FROM (VALUES ('booking_links', 5, 1), ('appointment_holds', 3, 0)) AS v(t, na, nb) LOOP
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
