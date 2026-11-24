-- S6-03a: owner-side catalog and row constraints of segments and campaigns (migration 0067).
-- Runtime role probes (spa_app, spa_platform, spa_gateway, spa_relay) live in migration.test.ts.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tenant uuid := gen_random_uuid(); branch uuid := gen_random_uuid(); other_branch uuid := gen_random_uuid();
 marketer uuid := gen_random_uuid(); account uuid := gen_random_uuid(); other_account uuid := gen_random_uuid();
 segment uuid := gen_random_uuid(); campaign uuid := gen_random_uuid();
 seg_base jsonb; draft jsonb; sched jsonb;
 r record; got text; tbl regclass;
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'suite must run as spa_migrator'; END IF;

 -- Catalog: owner, ENABLE + FORCE RLS, the one tenant policy, table and column ACL.
 FOR r IN SELECT * FROM (VALUES
  ('public.segments'::regclass,
   'archived_at:spa_app:UPDATE,filter:spa_app:UPDATE,filter_version:spa_app:UPDATE,name:spa_app:UPDATE,status:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE'),
  ('public.campaigns'::regclass,
   'approved_at:spa_app:UPDATE,approved_by:spa_app:UPDATE,cancelled_at:spa_app:UPDATE,completed_at:spa_app:UPDATE,edited_since_approval:spa_app:UPDATE,filter_snapshot:spa_app:UPDATE,filter_version:spa_app:UPDATE,link_origin:spa_app:UPDATE,name:spa_app:UPDATE,pause_reason:spa_app:UPDATE,paused_at:spa_app:UPDATE,paused_by:spa_app:UPDATE,rejection_reason:spa_app:UPDATE,rules_snapshot:spa_app:UPDATE,segment_id:spa_app:UPDATE,starts_at:spa_app:UPDATE,status:spa_app:UPDATE,template:spa_app:UPDATE,updated_at:spa_app:UPDATE,version:spa_app:UPDATE')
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
  ('public.campaigns'::regclass, 'campaigns_channel_account_fk', 'FOREIGN KEY (tenant_id, channel_account_id, branch_id) REFERENCES channel_accounts(tenant_id, id, branch_id) ON DELETE RESTRICT'),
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

 -- Triggers: identity guard (SECURITY INVOKER, fixed search_path, owner spa_migrator) and no_truncate.
 SELECT string_agg(t.tgrelid::regclass::text || '.' || t.tgname || ':' || p.proname || '():' || p.prosecdef::text
   || ':' || array_to_string(p.proconfig, ',') || ':' || pg_get_userbyid(p.proowner), ';' ORDER BY t.tgrelid::regclass::text, t.tgname)
  INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE t.tgrelid IN ('public.segments'::regclass, 'public.campaigns'::regclass) AND NOT t.tgisinternal;
 IF got IS DISTINCT FROM 'campaigns.identity_final:campaigns_refuse_identity_change():false:search_path=pg_catalog:spa_migrator;campaigns.no_truncate:refuse_truncate():false:search_path=pg_catalog:spa_migrator;segments.no_truncate:refuse_truncate():false:search_path=pg_catalog:spa_migrator' THEN
  RAISE EXCEPTION 'segments/campaigns: triggers are %', got;
 END IF;
 IF has_function_privilege('spa_app', 'public.campaigns_refuse_identity_change()', 'EXECUTE') THEN
  RAISE EXCEPTION 'campaigns_refuse_identity_change: spa_app must not hold EXECUTE';
 END IF;
 BEGIN
  -- Include the referencing tables (0068, 0069, and booking_links of 0070 with its own referencing
  -- chain) so the FK check reaches the TRUNCATE guard.
  TRUNCATE campaigns, campaign_status_history, campaign_recipients, booking_links, appointment_holds, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes;
  RAISE EXCEPTION 'expected no_truncate guard on campaigns';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  -- Include the referencing table so the FK check reaches the TRUNCATE guard.
  TRUNCATE segments, campaigns, campaign_status_history, campaign_recipients, booking_links, appointment_holds, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes;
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
  (jsonb_build_object('filter', jsonb_build_object('k', repeat('a', 8184))), '23514', 'segments_filter'),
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
 -- Boundary: a filter of exactly 8192 bytes is valid ({"k": "<8183 a>"}).
 INSERT INTO segments SELECT * FROM jsonb_populate_record(NULL::segments, seg_base
  || jsonb_build_object('id', gen_random_uuid(), 'name', 'Max filter', 'filter', jsonb_build_object('k', repeat('a', 8183))));
 IF (SELECT octet_length(filter::text) FROM segments WHERE name = 'Max filter') <> 8192 THEN
  RAISE EXCEPTION 'segments: boundary filter is not 8192 bytes';
 END IF;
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
  AND NOT edited_since_approval AND version = 1 AND starts_at IS NULL AND created_at = now() AND updated_at = now()) THEN
  RAISE EXCEPTION 'campaigns: defaults differ';
 END IF;
 draft := jsonb_build_object('tenant_id', tenant, 'branch_id', branch, 'channel_account_id', account, 'kind', 'broadcast',
  'name', 'Campaign', 'status', 'draft', 'segment_id', segment, 'template', 'Hello', 'created_by', marketer,
  'edited_since_approval', false, 'version', 1, 'created_at', now(), 'updated_at', now());
 sched := draft || jsonb_build_object('status', 'scheduled', 'starts_at', '2030-01-07T03:00:00Z', 'filter_snapshot', '{}'::jsonb,
  'filter_version', 1, 'rules_snapshot', '{}'::jsonb, 'approved_by', marketer, 'approved_at', now());
 FOR r IN SELECT * FROM (VALUES
  (draft || '{"kind": "drip"}', '23514', 'campaigns_kind'),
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
  (sched || jsonb_build_object('filter_snapshot', jsonb_build_object('k', repeat('a', 8184))), '23514', 'campaigns_filter_snapshot'),
  (draft || '{"filter_version": 1}', '23514', 'campaigns_filter_pair'),
  (sched || '{"filter_version": 0}', '23514', 'campaigns_filter_version'),
  (sched || '{"rules_snapshot": []}', '23514', 'campaigns_rules_snapshot'),
  (draft || jsonb_build_object('approved_by', marketer), '23514', 'campaigns_approved_pair'),
  (draft || '{"name": ""}', '23514', 'campaigns_name'),
  (draft || jsonb_build_object('name', repeat('n', 121)), '23514', 'campaigns_name'),
  (draft || '{"template": ""}', '23514', 'campaigns_template'),
  (draft || jsonb_build_object('template', repeat('t', 1001)), '23514', 'campaigns_template'),
  (draft || '{"version": 0}', '23514', 'campaigns_version'),
  (draft || jsonb_build_object('channel_account_id', other_account), '23503', 'campaigns_channel_account_fk'),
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
 -- Valid rows: scheduled with snapshots (filter of exactly 8192 bytes), cancelled draft without start,
 -- paused manual, auto-paused by the system, rejected with a reason, completed.
 FOR r IN SELECT * FROM (VALUES
  (sched || jsonb_build_object('filter_snapshot', jsonb_build_object('k', repeat('a', 8183)))),
  (draft || jsonb_build_object('status', 'cancelled', 'cancelled_at', now())),
  (sched || jsonb_build_object('status', 'paused', 'pause_reason', 'manual', 'paused_at', now(), 'paused_by', marketer)),
  (sched || jsonb_build_object('status', 'auto_paused', 'pause_reason', 'channel_down', 'paused_at', now())),
  (draft || jsonb_build_object('status', 'rejected', 'starts_at', '2030-01-07T03:00:00Z', 'rejection_reason', 'Không phù hợp')),
  (sched || jsonb_build_object('status', 'completed', 'completed_at', now()))
 ) AS v(row_value) LOOP
  INSERT INTO campaigns SELECT * FROM jsonb_populate_record(NULL::campaigns, r.row_value || jsonb_build_object('id', gen_random_uuid()));
 END LOOP;
 IF (SELECT max(octet_length(filter_snapshot::text)) FROM campaigns WHERE tenant_id = tenant) <> 8192 THEN
  RAISE EXCEPTION 'campaigns: boundary snapshot is not 8192 bytes';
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
