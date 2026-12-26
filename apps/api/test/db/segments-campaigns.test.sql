-- S6-03a/S7-03a: owner-side catalog and row constraints of segments and campaigns (0067, 0075).
-- Runtime role probes (spa_app, spa_platform, spa_gateway, spa_relay) live in migration.test.ts.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tenant uuid := gen_random_uuid(); branch uuid := gen_random_uuid(); other_branch uuid := gen_random_uuid();
 marketer uuid := gen_random_uuid(); account uuid := gen_random_uuid(); other_account uuid := gen_random_uuid();
 segment uuid := gen_random_uuid(); campaign uuid := gen_random_uuid();
 seg_base jsonb; draft jsonb; sched jsonb; continuous jsonb; flow_sched jsonb;
 max_trigger jsonb; max_steps jsonb; patch jsonb; state_patch jsonb;
 flow uuid := gen_random_uuid(); trigger_type text; flow_kind text;
 r record; got text; tbl regclass;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Catalog: owner, ENABLE + FORCE RLS, the one tenant policy, table and column ACL.
 FOR r IN SELECT * FROM (VALUES
  ('public.segments'::regclass,
   'archived_at:spa_app:UPDATE,filter:spa_app:UPDATE,filter_version:spa_app:UPDATE,name:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE'),
  ('public.campaigns'::regclass,
   'approved_at:spa_app:UPDATE,approved_by:spa_app:UPDATE,cancelled_at:spa_app:UPDATE,completed_at:spa_app:UPDATE,edited_since_approval:spa_app:UPDATE,ends_at:spa_app:UPDATE,filter_snapshot:spa_app:UPDATE,filter_version:spa_app:UPDATE,image_height:spa_app:UPDATE,image_key:spa_app:UPDATE,image_mime:spa_app:UPDATE,image_size:spa_app:UPDATE,image_width:spa_app:UPDATE,include_open_conversations:spa_app:UPDATE,include_recent_contacts:spa_app:UPDATE,last_tick_at:spa_app:UPDATE,link_origin:spa_app:UPDATE,lookup_unknown:spa_app:UPDATE,message_first:spa_app:UPDATE,name:spa_app:UPDATE,pause_reason:spa_app:UPDATE,paused_at:spa_app:UPDATE,paused_by:spa_app:UPDATE,rejection_reason:spa_app:UPDATE,rules_snapshot:spa_app:UPDATE,segment_baseline_at:spa_app:UPDATE,segment_id:spa_app:UPDATE,starts_at:spa_app:UPDATE,status:spa_app:UPDATE,steps:spa_app:UPDATE,template:spa_app:UPDATE,trigger:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE')
 ) AS v(tbl, column_acl) LOOP
  tbl := r.tbl;
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
   AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
   RAISE EXCEPTION '%: owner or ENABLE/FORCE RLS differs', tbl;
  END IF;
  SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
   polroles::regrole[]::text || ':' || pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
   INTO got FROM pg_policy WHERE polrelid = tbl;
  IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = tbl AND x.grantee <> c.relowner) AS acl;
  IF got IS DISTINCT FROM 'spa_app:INSERT,spa_app:SELECT' THEN RAISE EXCEPTION '%: table ACL is %', tbl, got; END IF;
  SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
   FROM (SELECT col.attname || ':' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
    || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN '+' ELSE '' END AS e
    FROM pg_attribute col, aclexplode(col.attacl) x WHERE col.attrelid = tbl) AS acl;
  IF got IS DISTINCT FROM r.column_acl THEN RAISE EXCEPTION '%: column ACL is %', tbl, got; END IF;
 END LOOP;

 FOR r IN SELECT * FROM (VALUES
  ('public.segments'::regclass, 'segments_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('public.segments'::regclass, 'segments_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id) ON DELETE RESTRICT'),
  ('public.segments'::regclass, 'segments_created_by_fk', 'FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id) ON DELETE RESTRICT'),
  ('public.campaigns'::regclass, 'campaigns_tenant_id_id_key', 'UNIQUE (tenant_id, id)'),
  ('public.campaigns'::regclass, 'campaigns_tenant_id_id_branch_id_key', 'UNIQUE (tenant_id, id, branch_id)'),
  ('public.campaigns'::regclass, 'campaigns_tenant_id_id_channel_account_id_key', 'UNIQUE (tenant_id, id, channel_account_id)'),
  ('public.campaigns'::regclass, 'campaigns_channel_account_fk', 'FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel_accounts(tenant_id, id) ON DELETE RESTRICT'),
  ('public.campaigns'::regclass, 'campaigns_branch_fk', 'FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id) ON DELETE RESTRICT'),
  ('public.campaigns'::regclass, 'campaigns_segment_fk', 'FOREIGN KEY (tenant_id, segment_id) REFERENCES segments(tenant_id, id) ON DELETE RESTRICT'),
  ('public.campaigns'::regclass, 'campaigns_created_by_fk', 'FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id) ON DELETE RESTRICT'),
  ('public.campaigns'::regclass, 'campaigns_approved_by_fk', 'FOREIGN KEY (tenant_id, approved_by) REFERENCES users(tenant_id, id) ON DELETE RESTRICT'),
  ('public.campaigns'::regclass, 'campaigns_paused_by_fk', 'FOREIGN KEY (tenant_id, paused_by) REFERENCES users(tenant_id, id) ON DELETE RESTRICT')
 ) AS v(tbl, name, def) LOOP
  SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint WHERE conrelid = r.tbl AND conname = r.name;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: definition is %', r.name, got; END IF;
 END LOOP;

 IF (SELECT count(*) FROM pg_index WHERE indrelid = 'public.segments'::regclass) <> 5 THEN
  RAISE EXCEPTION 'segments: expected two key indexes, the active name key and two lookup indexes';
 END IF;
 IF (SELECT count(*) FROM pg_index WHERE indrelid = 'public.campaigns'::regclass) <> 9 THEN
  RAISE EXCEPTION 'campaigns: expected four key indexes and five lookup indexes';
 END IF;
 FOR r IN SELECT * FROM (VALUES
  ('segments_active_name_key', 'CREATE UNIQUE INDEX segments_active_name_key ON public.segments USING btree (tenant_id, branch_id, name) NULLS NOT DISTINCT WHERE (status = ''active''::text)'),
  ('segments_branch_status_idx', 'CREATE INDEX segments_branch_status_idx ON public.segments USING btree (tenant_id, branch_id, status)'),
  ('segments_created_by_idx', 'CREATE INDEX segments_created_by_idx ON public.segments USING btree (tenant_id, created_by)'),
  ('campaigns_branch_status_idx', 'CREATE INDEX campaigns_branch_status_idx ON public.campaigns USING btree (tenant_id, branch_id, status)'),
  ('campaigns_status_starts_at_idx', 'CREATE INDEX campaigns_status_starts_at_idx ON public.campaigns USING btree (tenant_id, status, starts_at)'),
  ('campaigns_segment_idx', 'CREATE INDEX campaigns_segment_idx ON public.campaigns USING btree (tenant_id, segment_id)'),
  ('campaigns_created_by_idx', 'CREATE INDEX campaigns_created_by_idx ON public.campaigns USING btree (tenant_id, created_by)'),
  ('campaigns_channel_account_status_idx', 'CREATE INDEX campaigns_channel_account_status_idx ON public.campaigns USING btree (tenant_id, channel_account_id, status)')
 ) AS v(name, def) LOOP
  SELECT pg_get_indexdef(c.oid) INTO got FROM pg_class c WHERE c.relname = r.name AND c.relnamespace = 'public'::regnamespace;
  IF got IS DISTINCT FROM r.def THEN RAISE EXCEPTION '%: index is %', r.name, got; END IF;
 END LOOP;

 -- Triggers: identity guard and the 0097 primary-account link (SECURITY INVOKER, fixed search_path,
 -- owner spa_migrator) and no_truncate.
 SELECT string_agg(t.tgrelid::regclass::text || '.' || t.tgname || ':' || p.proname || '():' || p.prosecdef::text
   || ':' || array_to_string(p.proconfig, ',') || ':' || pg_get_userbyid(p.proowner), ';' ORDER BY t.tgrelid::regclass::text, t.tgname)
  INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE t.tgrelid IN ('public.segments'::regclass, 'public.campaigns'::regclass) AND NOT t.tgisinternal;
 IF got IS DISTINCT FROM 'campaigns.identity_final:campaigns_refuse_identity_change():false:search_path=pg_catalog:spa_migrator;campaigns.link_primary_account:campaigns_link_primary_account():false:search_path=pg_catalog, pg_temp:spa_migrator;campaigns.no_truncate:refuse_truncate():false:search_path=pg_catalog:spa_migrator;segments.no_truncate:refuse_truncate():false:search_path=pg_catalog:spa_migrator' THEN
  RAISE EXCEPTION 'segments/campaigns: triggers are %', got;
 END IF;
 IF has_function_privilege('spa_app', 'public.campaigns_refuse_identity_change()', 'EXECUTE') THEN
  RAISE EXCEPTION 'campaigns_refuse_identity_change: spa_app must not hold EXECUTE';
 END IF;
 BEGIN
  -- Include the referencing tables (0068, 0069, and booking_links of 0070 with its own referencing
  -- chain), plus S7 enrollments and the 0097 Zalo set, so the FK check reaches the TRUNCATE guard.
    TRUNCATE campaigns, campaign_channel_accounts, campaign_enrollments, campaign_status_history, campaign_recipients, booking_links, appointment_holds, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_package_usages, customer_clinical_photos, customer_clinical_session_metrics;
  RAISE EXCEPTION 'expected no_truncate guard on campaigns';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  -- Include the referencing table so the FK check reaches the TRUNCATE guard.
    TRUNCATE segments, campaigns, customer_imports, customer_import_rows, campaign_channel_accounts, campaign_enrollments, campaign_status_history, campaign_recipients, booking_links, appointment_holds, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_package_usages, customer_clinical_photos, customer_clinical_session_metrics;
  RAISE EXCEPTION 'expected no_truncate guard on segments';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;

 -- Fixture (owner is still subject to FORCE RLS: set the tenant).
 PERFORM set_config('app.tenant_id', tenant::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (tenant,tenant,'Test','s-' || replace(tenant::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (branch,tenant,'Branch'), (other_branch,tenant,'Other branch');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (marketer,tenant,'Marketer','marketer@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (account,tenant,branch,'zalo_personal'),
  (other_account,tenant,other_branch,'zalo_personal');

 -- segments: defaults, then one failing constraint per case.
 INSERT INTO segments (id,tenant_id,branch_id,name,filter,filter_version,created_by)
  VALUES (segment,tenant,branch,'VIP','{"tags":[]}',1,marketer);
 IF NOT EXISTS (SELECT 1 FROM segments WHERE id = segment AND status = 'active' AND archived_at IS NULL
  AND version = 1 AND created_at = now() AND updated_at = now()) THEN
  RAISE EXCEPTION 'segments: defaults differ';
 END IF;
 seg_base := jsonb_build_object('tenant_id', tenant, 'branch_id', branch, 'name', 'Base', 'filter', '{}'::jsonb,
  'filter_version', 1, 'status', 'active', 'created_by', marketer, 'version', 1, 'created_at', now(), 'updated_at', now());
 FOR r IN SELECT * FROM (VALUES
  ('{"filter": []}'::jsonb, '23514', 'segments_filter'),
  ('{"filter": "x"}', '23514', 'segments_filter'),
  (jsonb_build_object('filter', jsonb_build_object('k', repeat('a', 32760))), '23514', 'segments_filter'),
  ('{"name": ""}', '23514', 'segments_name'),
  (jsonb_build_object('name', repeat('n', 121)), '23514', 'segments_name'),
  ('{"filter_version": 0}', '23514', 'segments_filter_version'),
  ('{"status": "bogus"}', '23514', 'segments_status'),
  ('{"status": "archived"}', '23514', 'segments_archived'),
  (jsonb_build_object('archived_at', now()), '23514', 'segments_archived'),
  ('{"version": 0}', '23514', 'segments_version'),
  (jsonb_build_object('branch_id', gen_random_uuid()), '23503', 'segments_branch_fk'),
  (jsonb_build_object('created_by', gen_random_uuid()), '23503', 'segments_created_by_fk'),
  ('{"name": "VIP"}', '23505', 'segments_active_name_key')
 ) AS v(patch, code, constraint_name) LOOP
  BEGIN
   INSERT INTO segments SELECT * FROM jsonb_populate_record(NULL::segments, seg_base || jsonb_build_object('id', gen_random_uuid()) || r.patch);
   RAISE EXCEPTION 'expected %: % for %', r.code, r.constraint_name, r.patch;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> r.code OR got IS DISTINCT FROM r.constraint_name THEN
    RAISE EXCEPTION 'segments %: expected % (%), got % (%): %', r.patch, r.code, r.constraint_name, SQLSTATE, got, SQLERRM;
   END IF;
  END;
 END LOOP;
 -- Boundary (0105, S18-06a): a filter of exactly 32768 bytes is valid ({"k": "<32759 a>"}).
 INSERT INTO segments SELECT * FROM jsonb_populate_record(NULL::segments, seg_base
  || jsonb_build_object('id', gen_random_uuid(), 'name', 'Max filter', 'filter', jsonb_build_object('k', repeat('a', 32759))));
 IF (SELECT octet_length(filter::text) FROM segments WHERE name = 'Max filter') <> 32768 THEN
  RAISE EXCEPTION 'segments: boundary filter is not 32768 bytes';
 END IF;
 -- A v2 filter at its largest (200 + 200 customer ids, 20 + 20 tag ids) fits.
 INSERT INTO segments SELECT * FROM jsonb_populate_record(NULL::segments, seg_base
  || jsonb_build_object('id', gen_random_uuid(), 'name', 'Max v2 filter', 'filter_version', 2, 'filter', jsonb_build_object(
   'includeCustomerIds', (SELECT jsonb_agg(gen_random_uuid()::text) FROM generate_series(1, 200)),
   'excludeCustomerIds', (SELECT jsonb_agg(gen_random_uuid()::text) FROM generate_series(1, 200)),
   'tagIdsAny', (SELECT jsonb_agg(gen_random_uuid()::text) FROM generate_series(1, 20)),
   'tagIdsNone', (SELECT jsonb_agg(gen_random_uuid()::text) FROM generate_series(1, 20)))));
 -- Same name: allowed on another branch and next to an archived one; two spa-wide segments clash.
 INSERT INTO segments SELECT * FROM jsonb_populate_record(NULL::segments, seg_base
  || jsonb_build_object('id', gen_random_uuid(), 'name', 'VIP', 'branch_id', other_branch));
 INSERT INTO segments SELECT * FROM jsonb_populate_record(NULL::segments, seg_base
  || jsonb_build_object('id', gen_random_uuid(), 'name', 'VIP', 'status', 'archived', 'archived_at', now()));
 INSERT INTO segments SELECT * FROM jsonb_populate_record(NULL::segments, seg_base
  || jsonb_build_object('id', gen_random_uuid(), 'name', 'Spa-wide', 'branch_id', NULL));
 BEGIN
  INSERT INTO segments SELECT * FROM jsonb_populate_record(NULL::segments, seg_base
   || jsonb_build_object('id', gen_random_uuid(), 'name', 'Spa-wide', 'branch_id', NULL));
  RAISE EXCEPTION 'expected 23505 for two spa-wide segments with one name';
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
  IF got IS DISTINCT FROM 'segments_active_name_key' THEN RAISE EXCEPTION 'spa-wide clash on %', got; END IF;
 END;
 UPDATE segments SET status = 'archived', archived_at = now() WHERE id = segment;
 INSERT INTO segments SELECT * FROM jsonb_populate_record(NULL::segments, seg_base
  || jsonb_build_object('id', gen_random_uuid(), 'name', 'VIP'));

 -- campaigns: defaults, then one failing constraint per case.
 INSERT INTO campaigns (id,tenant_id,branch_id,channel_account_id,name,segment_id,template,created_by)
  VALUES (campaign,tenant,branch,account,'Campaign',segment,'Hello {ten_khach}',marketer);
 IF NOT EXISTS (SELECT 1 FROM campaigns WHERE id = campaign AND kind = 'broadcast' AND status = 'draft'
  AND NOT edited_since_approval AND version = 1 AND starts_at IS NULL AND ends_at IS NULL
  AND trigger IS NULL AND steps IS NULL AND segment_baseline_at IS NULL AND last_tick_at IS NULL
  AND created_at = now() AND updated_at = now()) THEN
  RAISE EXCEPTION 'campaigns: defaults differ';
 END IF;
 draft := jsonb_build_object('tenant_id', tenant, 'branch_id', branch, 'channel_account_id', account, 'kind', 'broadcast',
  'name', 'Campaign', 'status', 'draft', 'segment_id', segment, 'template', 'Hello', 'created_by', marketer,
  'message_first', false, 'include_open_conversations', false, 'include_recent_contacts', false, 'lookup_unknown', false,
  'edited_since_approval', false, 'version', 1, 'created_at', now(), 'updated_at', now());
 sched := draft || jsonb_build_object('status', 'scheduled', 'starts_at', '2030-01-07T03:00:00Z', 'filter_snapshot', '{}'::jsonb,
  'filter_version', 1, 'rules_snapshot', '{}'::jsonb, 'approved_by', marketer, 'approved_at', now());
 FOR r IN SELECT * FROM (VALUES
  (draft || '{"kind": "bogus"}', '23514', 'campaigns_kind'),
  (sched || '{"status": "bogus"}', '23514', 'campaigns_status'),
  (sched || '{"filter_snapshot": null, "filter_version": null}', '23514', 'campaigns_approved'),
  (sched || '{"rules_snapshot": null}', '23514', 'campaigns_approved'),
  (sched || '{"approved_by": null, "approved_at": null}', '23514', 'campaigns_approved'),
  (sched || '{"starts_at": null}', '23514', 'campaigns_starts_at'),
  (draft || '{"status": "pending_approval"}', '23514', 'campaigns_starts_at'),
  (sched || '{"status": "paused"}', '23514', 'campaigns_paused_status'),
  (sched || jsonb_build_object('status', 'paused', 'pause_reason', 'error_rate', 'paused_at', now()), '23514', 'campaigns_paused_manual'),
  (sched || jsonb_build_object('status', 'auto_paused', 'pause_reason', 'manual', 'paused_at', now()), '23514', 'campaigns_auto_paused_reason'),
  (sched || jsonb_build_object('status', 'auto_paused', 'pause_reason', 'other', 'paused_at', now()), '23514', 'campaigns_pause_reason'),
  (sched || '{"status": "paused", "pause_reason": "manual"}', '23514', 'campaigns_paused_at'),
  (draft || '{"status": "rejected", "starts_at": "2030-01-07T03:00:00Z"}', '23514', 'campaigns_rejected_reason'),
  (draft || jsonb_build_object('rejection_reason', repeat('r', 501)), '23514', 'campaigns_rejection_reason'),
  (sched || '{"status": "completed"}', '23514', 'campaigns_completed_at'),
  (draft || jsonb_build_object('completed_at', now()), '23514', 'campaigns_completed_at'),
  (draft || '{"status": "cancelled"}', '23514', 'campaigns_cancelled_at'),
  (sched || '{"filter_snapshot": []}', '23514', 'campaigns_filter_snapshot'),
  (sched || '{"filter_snapshot": "x"}', '23514', 'campaigns_filter_snapshot'),
  (sched || jsonb_build_object('filter_snapshot', jsonb_build_object('k', repeat('a', 32760))), '23514', 'campaigns_filter_snapshot'),
  (draft || '{"filter_version": 1}', '23514', 'campaigns_filter_pair'),
  (sched || '{"filter_version": 0}', '23514', 'campaigns_filter_version'),
  (sched || '{"rules_snapshot": []}', '23514', 'campaigns_rules_snapshot'),
  (draft || jsonb_build_object('approved_by', marketer), '23514', 'campaigns_approved_pair'),
  (draft || '{"name": ""}', '23514', 'campaigns_name'),
  (draft || jsonb_build_object('name', repeat('n', 121)), '23514', 'campaigns_name'),
  (draft || '{"template": ""}', '23514', 'campaigns_template'),
  (draft || jsonb_build_object('template', repeat('t', 1001)), '23514', 'campaigns_template'),
  (draft || '{"version": 0}', '23514', 'campaigns_version'),
  (draft || '{"lookup_unknown": true}', '23514', 'campaigns_lookup_unknown'),
  -- 0097: an account of another branch of the tenant is accepted; an unknown account is not.
  (draft || jsonb_build_object('channel_account_id', gen_random_uuid()), '23503', 'campaigns_channel_account_fk'),
  (draft || jsonb_build_object('segment_id', gen_random_uuid()), '23503', 'campaigns_segment_fk'),
  (draft || jsonb_build_object('created_by', gen_random_uuid()), '23503', 'campaigns_created_by_fk'),
  (sched || jsonb_build_object('approved_by', gen_random_uuid()), '23503', 'campaigns_approved_by_fk'),
  (sched || jsonb_build_object('status', 'paused', 'pause_reason', 'manual', 'paused_at', now(), 'paused_by', gen_random_uuid()), '23503', 'campaigns_paused_by_fk')
 ) AS v(row_value, code, constraint_name) LOOP
  BEGIN
   INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns, r.row_value || jsonb_build_object('id', gen_random_uuid()));
   RAISE EXCEPTION 'expected %: % for %', r.code, r.constraint_name, r.row_value;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS got = CONSTRAINT_NAME;
   IF SQLSTATE <> r.code OR got IS DISTINCT FROM r.constraint_name THEN
    RAISE EXCEPTION 'campaigns %: expected % (%), got % (%): %', r.row_value, r.code, r.constraint_name, SQLSTATE, got, SQLERRM;
   END IF;
  END;
 END LOOP;
 -- Valid rows: scheduled with snapshots (filter of exactly 32768 bytes), cancelled draft without start,
 -- paused manual, auto-paused by the system, rejected with a reason, completed.
 FOR r IN SELECT * FROM (VALUES
  (sched || jsonb_build_object('filter_snapshot', jsonb_build_object('k', repeat('a', 32759)))),
  (sched || jsonb_build_object('filter_snapshot', jsonb_build_object(
   'includeCustomerIds', (SELECT jsonb_agg(gen_random_uuid()::text) FROM generate_series(1, 200)),
   'excludeCustomerIds', (SELECT jsonb_agg(gen_random_uuid()::text) FROM generate_series(1, 200)),
   'tagIdsAny', (SELECT jsonb_agg(gen_random_uuid()::text) FROM generate_series(1, 20)),
   'tagIdsNone', (SELECT jsonb_agg(gen_random_uuid()::text) FROM generate_series(1, 20))))),
  (draft || jsonb_build_object('status', 'cancelled', 'cancelled_at', now())),
  (sched || jsonb_build_object('status', 'paused', 'pause_reason', 'manual', 'paused_at', now(), 'paused_by', marketer)),
  (sched || jsonb_build_object('status', 'auto_paused', 'pause_reason', 'channel_down', 'paused_at', now())),
  (draft || jsonb_build_object('status', 'rejected', 'starts_at', '2030-01-07T03:00:00Z', 'rejection_reason', 'Không phù hợp')),
  (sched || jsonb_build_object('status', 'completed', 'completed_at', now()))
 ) AS v(row_value) LOOP
  INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns, r.row_value || jsonb_build_object('id', gen_random_uuid()));
 END LOOP;
 IF (SELECT max(octet_length(filter_snapshot::text)) FROM campaigns WHERE tenant_id = tenant) <> 32768 THEN
  RAISE EXCEPTION 'campaigns: boundary snapshot is not 32768 bytes';
 END IF;

  -- S7: text kinds and nullable configuration columns, without changing S6 identity/index rules.
  FOR r IN SELECT * FROM (VALUES
   ('kind', 'text'), ('segment_id', 'uuid'), ('template', 'text'), ('trigger', 'jsonb'),
   ('steps', 'jsonb'), ('ends_at', 'timestamp with time zone'),
   ('segment_baseline_at', 'timestamp with time zone'), ('last_tick_at', 'timestamp with time zone')
  ) AS v(col, typ) LOOP
   IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.campaigns'::regclass
    AND attname = r.col AND atttypid = r.typ::regtype AND attnotnull = (r.col = 'kind') AND NOT attisdropped) THEN
    RAISE EXCEPTION 'campaigns: type/nullability differs for %', r.col;
   END IF;
  END LOOP;
  continuous := draft || jsonb_build_object('kind', 'event', 'segment_id', NULL, 'template', NULL,
   'trigger', '{"type":"birthday"}'::jsonb, 'steps', '[{"delayDays":0,"template":"x"}]'::jsonb);
  flow_sched := continuous || jsonb_build_object('status', 'scheduled', 'starts_at', '2030-01-07T03:00:00Z',
   'ends_at', '2030-02-07T03:00:00Z', 'rules_snapshot', '{}'::jsonb, 'approved_by', marketer, 'approved_at', now());

  -- Parameter validation is for the later API: minimal trigger objects are valid in the DB.
  -- Exercise every allowed kind/type combination, including a segment_entry with a segment.
  FOR flow_kind, trigger_type IN SELECT * FROM (VALUES
   ('event', 'appointment_completed'), ('event', 'birthday'), ('event', 'new_customer'),
   ('drip', 'appointment_completed'), ('drip', 'birthday'), ('drip', 'new_customer'),
   ('drip', 'segment_entry'), ('reactivation', 'reactivation')
  ) AS v(k, t) LOOP
   patch := jsonb_build_object('kind', flow_kind, 'trigger', jsonb_build_object('type', trigger_type));
   IF flow_kind = 'drip' THEN
    patch := patch || '{"steps":[{"delayDays":0,"template":"a"},{"delayDays":60,"template":"b"}]}';
   END IF;
   IF trigger_type = 'segment_entry' THEN patch := patch || jsonb_build_object('segment_id', segment); END IF;
   INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns,
    continuous || patch || jsonb_build_object('id', gen_random_uuid()));
  END LOOP;

  -- Build exact byte boundaries using the actual JSONB text encoding, including its overhead.
  max_trigger := jsonb_build_object('type', 'birthday', 'padding', repeat('x',
   4096 - octet_length(jsonb_build_object('type', 'birthday', 'padding', '')::text)));
  max_steps := jsonb_build_array(jsonb_build_object('delayDays', 0, 'template', 'x', 'padding', repeat('x',
   16384 - octet_length(jsonb_build_array(jsonb_build_object('delayDays', 0, 'template', 'x', 'padding', ''))::text))));
  IF octet_length(max_trigger::text) <> 4096 OR octet_length(max_steps::text) <> 16384 THEN
   RAISE EXCEPTION 'campaigns: JSON boundary fixture size differs';
  END IF;
  FOR patch IN SELECT * FROM (VALUES
   (jsonb_build_object('trigger', max_trigger, 'steps', max_steps)),
   (jsonb_build_object('steps', jsonb_build_array(jsonb_build_object('delayDays', 0, 'template', repeat('t', 1000))))),
   -- Five steps and unsorted delays are valid; only the documented per-step bounds apply.
   ('{"kind":"drip","steps":[{"delayDays":60,"template":"a"},{"delayDays":0,"template":"b"},{"delayDays":1,"template":"c"},{"delayDays":30,"template":"d"},{"delayDays":60,"template":"e"}]}'::jsonb),
   (jsonb_build_object('trigger', jsonb_build_object('type', 'new_customer', 'delayMinutes', 0)))
  ) AS v(p) LOOP
   INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns,
    continuous || patch || jsonb_build_object('id', gen_random_uuid()));
  END LOOP;
  -- Broadcast template boundaries still work after template becomes nullable.
  INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns,
   draft || jsonb_build_object('id', gen_random_uuid(), 'template', 'x'));
  INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns,
   draft || jsonb_build_object('id', gen_random_uuid(), 'template', repeat('t', 1000)));

  -- Every approved state accepts a continuous campaign without a segment/filter snapshot.
  -- The same states still require rules/approval, a start/end, and a filter when a segment exists.
  FOR state_patch IN SELECT * FROM (VALUES
   ('{}'::jsonb), ('{"status":"running"}'),
   (jsonb_build_object('status', 'paused', 'pause_reason', 'manual', 'paused_at', now(), 'paused_by', marketer)),
   (jsonb_build_object('status', 'auto_paused', 'pause_reason', 'error_rate', 'paused_at', now())),
   (jsonb_build_object('status', 'completed', 'completed_at', now()))
  ) AS v(p) LOOP
   INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns,
    flow_sched || state_patch || jsonb_build_object('id', gen_random_uuid()));
   INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns, flow_sched || state_patch
    || jsonb_build_object('id', gen_random_uuid(), 'segment_id', segment, 'filter_snapshot', '{}'::jsonb, 'filter_version', 1));
   FOR r IN SELECT * FROM (VALUES
    ('end required', '{"ends_at":null}'::jsonb), ('start required', '{"starts_at":null}'),
    ('rules required', '{"rules_snapshot":null}'), ('approval required', '{"approved_by":null,"approved_at":null}'),
    ('segment requires snapshot', jsonb_build_object('segment_id', segment))
   ) AS v(label, p) LOOP
    BEGIN
     INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns,
      flow_sched || state_patch || r.p || jsonb_build_object('id', gen_random_uuid()));
     RAISE EXCEPTION 'expected check_violation (%): %', r.label, state_patch;
    EXCEPTION WHEN check_violation THEN NULL; END;
   END LOOP;
  END LOOP;
  FOR patch IN SELECT * FROM (VALUES
   -- Draft (above), rejected and cancelled may omit ends_at; the existing starts_at rule remains.
   (jsonb_build_object('status', 'rejected', 'starts_at', '2030-01-07T03:00:00Z', 'rejection_reason', 'Không phù hợp')),
   (jsonb_build_object('status', 'cancelled', 'cancelled_at', now())),
   (jsonb_build_object('status', 'pending_approval', 'starts_at', '2030-01-07T03:00:00Z', 'ends_at', '2030-02-07T03:00:00Z'))
  ) AS v(p) LOOP
   INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns,
    continuous || patch || jsonb_build_object('id', gen_random_uuid()));
  END LOOP;

  FOR r IN SELECT * FROM (VALUES
   ('broadcast segment required', draft || '{"segment_id":null}'),
   ('broadcast template required', draft || '{"template":null}'),
   ('broadcast trigger forbidden', draft || '{"trigger":{"type":"birthday"}}'),
   ('broadcast steps forbidden', draft || '{"steps":[{"delayDays":0,"template":"x"}]}'),
   ('broadcast end forbidden', sched || '{"ends_at":"2030-02-07T03:00:00Z"}'),
   ('continuous template forbidden', continuous || '{"template":"x"}'),
   ('trigger required', continuous || '{"trigger":null}'),
   ('steps required', continuous || '{"steps":null}'),
   ('trigger array', continuous || '{"trigger":[]}'),
   ('trigger string', continuous || '{"trigger":"birthday"}'),
   ('trigger number', continuous || '{"trigger":1}'),
   ('trigger boolean', continuous || '{"trigger":true}'),
   ('trigger missing type', continuous || '{"trigger":{}}'),
   ('trigger null type', continuous || '{"trigger":{"type":null}}'),
   ('trigger boolean type', continuous || '{"trigger":{"type":true}}'),
   ('trigger numeric type', continuous || '{"trigger":{"type":1}}'),
   ('trigger array type', continuous || '{"trigger":{"type":["birthday"]}}'),
   ('trigger object type', continuous || '{"trigger":{"type":{}}}'),
   ('trigger unknown type', continuous || '{"trigger":{"type":"bogus"}}'),
   ('event segment_entry', continuous || '{"trigger":{"type":"segment_entry"}}' || jsonb_build_object('segment_id', segment)),
   ('event reactivation', continuous || '{"trigger":{"type":"reactivation"}}'),
   ('drip reactivation', continuous || '{"kind":"drip","trigger":{"type":"reactivation"},"steps":[{"delayDays":0,"template":"a"},{"delayDays":1,"template":"b"}]}'),
   ('segment_entry needs segment', continuous || '{"kind":"drip","trigger":{"type":"segment_entry"},"steps":[{"delayDays":0,"template":"a"},{"delayDays":1,"template":"b"}]}'),
   ('reactivation birthday', continuous || '{"kind":"reactivation"}'),
   ('trigger over 4096 bytes', continuous || jsonb_build_object('trigger', max_trigger || '{"extra":true}')),
   ('steps object', continuous || '{"steps":{}}'),
   ('steps string', continuous || '{"steps":"x"}'),
   ('steps number', continuous || '{"steps":1}'),
   ('steps boolean', continuous || '{"steps":true}'),
   ('zero steps', continuous || '{"steps":[]}'),
   ('six steps', continuous || jsonb_build_object('kind', 'drip', 'steps',
    '[{"delayDays":0,"template":"a"},{"delayDays":1,"template":"b"},{"delayDays":2,"template":"c"},{"delayDays":3,"template":"d"},{"delayDays":4,"template":"e"},{"delayDays":5,"template":"f"}]'::jsonb)),
   ('drip one step', continuous || '{"kind":"drip"}'),
   ('event two steps', continuous || '{"steps":[{"delayDays":0,"template":"a"},{"delayDays":1,"template":"b"}]}'),
   ('reactivation two steps', continuous || '{"kind":"reactivation","trigger":{"type":"reactivation"},"steps":[{"delayDays":0,"template":"a"},{"delayDays":1,"template":"b"}]}'),
   ('event delayed', continuous || '{"steps":[{"delayDays":1,"template":"x"}]}'),
   ('reactivation delayed', continuous || '{"kind":"reactivation","trigger":{"type":"reactivation"},"steps":[{"delayDays":1,"template":"x"}]}'),
   ('steps over 16384 bytes', continuous || jsonb_build_object('steps', jsonb_set(max_steps, '{0,padding}', to_jsonb(repeat('x', 16384))))),
   ('end equals start', flow_sched || '{"ends_at":"2030-01-07T03:00:00Z"}'),
   ('end before start', flow_sched || '{"ends_at":"2030-01-07T02:59:59Z"}'),
   ('drip needs end', flow_sched || '{"kind":"drip","ends_at":null,"steps":[{"delayDays":0,"template":"a"},{"delayDays":60,"template":"b"}]}'),
   ('reactivation needs end', flow_sched || '{"kind":"reactivation","ends_at":null,"trigger":{"type":"reactivation"}}'),
   ('pending approval needs end', continuous || '{"status":"pending_approval","starts_at":"2030-01-07T03:00:00Z"}'),
   ('rejected still needs start', continuous || '{"status":"rejected","rejection_reason":"reason"}')
  ) AS v(label, row_value) LOOP
   BEGIN
    INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns,
     r.row_value || jsonb_build_object('id', gen_random_uuid()));
    RAISE EXCEPTION 'expected check_violation: %', r.label;
   EXCEPTION WHEN check_violation THEN NULL; END;
  END LOOP;

  -- Malformed steps must be rejected anywhere in the array, including after a valid first step.
  -- Missing and JSON-null fields must not turn a CHECK into SQL NULL and silently pass.
  FOR patch IN SELECT * FROM (VALUES
   ('null'::jsonb), ('true'), ('1'), ('"x"'), ('[]'), ('{}'),
   ('{"template":"x"}'), ('{"delayDays":0}'),
   ('{"delayDays":null,"template":"x"}'), ('{"delayDays":0,"template":null}'),
   ('{"delayDays":-1,"template":"x"}'), ('{"delayDays":61,"template":"x"}'),
   ('{"delayDays":0.5,"template":"x"}'), ('{"delayDays":"0","template":"x"}'),
   ('{"delayDays":true,"template":"x"}'), ('{"delayDays":[],"template":"x"}'),
   ('{"delayDays":{},"template":"x"}'), ('{"delayDays":0,"template":""}'),
   ('{"delayDays":0,"template":1}'), ('{"delayDays":0,"template":true}'),
   ('{"delayDays":0,"template":[]}'), ('{"delayDays":0,"template":{}}'),
   (jsonb_build_object('delayDays', 0, 'template', repeat('t', 1001)))
  ) AS v(p) LOOP
   FOREACH flow_kind IN ARRAY ARRAY['event', 'drip', 'reactivation'] LOOP
    BEGIN
     INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns, continuous
      || jsonb_build_object('id', gen_random_uuid(), 'kind', flow_kind,
       'trigger', jsonb_build_object('type', CASE WHEN flow_kind = 'reactivation' THEN 'reactivation' ELSE 'birthday' END),
       'steps', CASE WHEN flow_kind = 'drip' THEN '[{"delayDays":0,"template":"valid"}]'::jsonb || jsonb_build_array(patch)
        ELSE jsonb_build_array(patch) END));
     RAISE EXCEPTION 'expected check_violation for % step: %', flow_kind, patch;
    EXCEPTION WHEN check_violation THEN NULL; END;
   END LOOP;
  END LOOP;

  INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns,
   continuous || jsonb_build_object('id', flow));
  -- jsonb_populate_record converts a top-level JSON null to SQL NULL. Use a direct JSONB write
  -- to test actual JSON null too, for both broadcast and continuous configuration.
  FOR r IN SELECT * FROM (VALUES
   (format('UPDATE campaigns SET trigger = ''null''::jsonb WHERE id = %L', flow)),
   (format('UPDATE campaigns SET steps = ''null''::jsonb WHERE id = %L', flow)),
   (format('UPDATE campaigns SET trigger = ''null''::jsonb WHERE id = %L', campaign)),
   (format('UPDATE campaigns SET steps = ''null''::jsonb WHERE id = %L', campaign))
  ) AS v(stmt) LOOP
   BEGIN
    EXECUTE r.stmt;
    RAISE EXCEPTION 'expected check_violation for JSON null: %', r.stmt;
   EXCEPTION WHEN check_violation THEN NULL; END;
  END LOOP;
  UPDATE campaigns SET trigger = '{"type":"new_customer"}', steps = '[{"delayDays":0,"template":"updated"}]',
   ends_at = '2030-02-07T03:00:00Z', segment_baseline_at = now(), last_tick_at = now()
   WHERE id = flow;
  IF NOT EXISTS (SELECT 1 FROM campaigns WHERE id = flow AND trigger->>'type' = 'new_customer'
   AND steps->0->>'template' = 'updated' AND ends_at = '2030-02-07T03:00:00Z'
   AND segment_baseline_at = now() AND last_tick_at = now() AND version = 1) THEN
   RAISE EXCEPTION 'campaigns: continuous configuration/tick fields did not update';
  END IF;

 -- identity_final stops the owner too (spa_app has no UPDATE grant on these columns).
 FOR r IN SELECT * FROM (VALUES
  (format('UPDATE campaigns SET branch_id = %L WHERE id = %L', other_branch, campaign)),
  (format('UPDATE campaigns SET channel_account_id = %L WHERE id = %L', other_account, campaign)),
  (format('UPDATE campaigns SET branch_id = %L, channel_account_id = %L WHERE id = %L', other_branch, other_account, campaign)),
  (format('UPDATE campaigns SET kind = %L WHERE id = %L', 'drip', campaign)),
  (format('UPDATE campaigns SET created_by = %L WHERE id = %L', gen_random_uuid(), campaign))
 ) AS v(stmt) LOOP
  BEGIN
   EXECUTE r.stmt;
   RAISE EXCEPTION 'expected identity_final to refuse: %', r.stmt;
  EXCEPTION WHEN insufficient_privilege THEN
   IF SQLERRM NOT LIKE '%cannot change%' THEN RAISE EXCEPTION 'unexpected error for %: %', r.stmt, SQLERRM; END IF;
  END;
 END LOOP;
 UPDATE campaigns SET name = 'Renamed', version = version + 1, updated_at = now() WHERE id = campaign;
 IF NOT EXISTS (SELECT 1 FROM campaigns WHERE id = campaign AND name = 'Renamed' AND version = 2) THEN
  RAISE EXCEPTION 'campaigns: a mutable column did not update';
 END IF;
END
$suite$;
ROLLBACK;
