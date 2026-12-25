-- S2-03, migration 0032: owner-side schema contract, always rolled back.
-- 1. Catalog: exact RLS, ACLs, invoker functions and triggers.
-- 2. Account constraints and tenant-leading FKs, uniqueness and 1–n branches.
-- 3. Immutable identity, final removal, atomic session wipe and TRUNCATE guards.
-- 4. Append-only status history, server timestamps and 90-day owner retention.
-- 5. FORCE RLS hides A from owner context B. Runtime coverage: isolation/channel-accounts.test.ts.
\set ON_ERROR_STOP 1
BEGIN;
DO $suite$
DECLARE
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
 ba uuid := gen_random_uuid(); ba2 uuid := gen_random_uuid(); bb uuid := gen_random_uuid();
 ua uuid := gen_random_uuid(); ub uuid := gen_random_uuid();
 ca uuid := gen_random_uuid(); cb uuid := gen_random_uuid(); wipe uuid := gen_random_uuid();
 ev uuid := gen_random_uuid(); oldev uuid := gen_random_uuid();
 tbl regclass; got text; n int; role text; priv text;
 expected_policy constant text := 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)';
 tables constant regclass[] := ARRAY['public.channel_accounts'::regclass, 'public.channel_account_status_events'::regclass];
BEGIN
 IF current_user <> 'spa_migrator' THEN RAISE EXCEPTION 'channel suite must run as spa_migrator'; END IF;
	-- 1. Catalog.
	FOREACH tbl IN ARRAY tables LOOP
		SELECT count(*) INTO n FROM pg_class
		 WHERE oid = tbl AND relrowsecurity AND relforcerowsecurity
		   AND pg_get_userbyid(relowner) = 'spa_migrator';
		IF n <> 1 THEN RAISE EXCEPTION '%: owner spa_migrator with ENABLE + FORCE RLS missing', tbl; END IF;
		SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' ||
		                  polroles::regrole[]::text || ':' ||
		                  pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';')
		  INTO got FROM pg_policy WHERE polrelid = tbl;
		IF got IS DISTINCT FROM expected_policy THEN RAISE EXCEPTION '%: policies are %', tbl, got; END IF;
		SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
		  FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
		               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
		          FROM pg_class c, aclexplode(c.relacl) a
		         WHERE c.oid = tbl AND a.grantee <> c.relowner) AS acl;
		IF got IS DISTINCT FROM (CASE WHEN tbl = 'public.channel_accounts'::regclass THEN NULL::text ELSE 'spa_app:SELECT' END) THEN
			RAISE EXCEPTION '%: table ACL is %', tbl, got;
		END IF;
		FOREACH role IN ARRAY ARRAY['spa_platform', 'spa_relay'] LOOP
			FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
				IF has_table_privilege(role, tbl, priv) OR (priv IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
						AND has_any_column_privilege(role, tbl, priv)) THEN
					RAISE EXCEPTION '%: % has %', tbl, role, priv;
				END IF;
			END LOOP;
		END LOOP;
	END LOOP;
	-- S2-07a, migration 0037: exact gateway column grants (erd.md §2.1), no table-wide ACL.
	SELECT string_agg(e, ',' ORDER BY e COLLATE "C") INTO got
	  FROM (SELECT c.relname || '.' || col.attname || ':' || pg_get_userbyid(a.grantee) || ':' ||
	               a.privilege_type || CASE WHEN a.is_grantable THEN '+' ELSE '' END AS e
	          FROM pg_class c JOIN pg_attribute col ON col.attrelid = c.oid, aclexplode(col.attacl) a
	         WHERE c.oid = ANY (tables)) AS acl;
	IF got IS DISTINCT FROM
		'channel_account_status_events.at:spa_app:INSERT,'
		'channel_account_status_events.channel_account_id:spa_app:INSERT,'
		'channel_account_status_events.close_code:spa_app:INSERT,'
		'channel_account_status_events.from_state:spa_app:INSERT,'
		'channel_account_status_events.id:spa_app:INSERT,'
		'channel_account_status_events.reason:spa_app:INSERT,'
		'channel_account_status_events.tenant_id:spa_app:INSERT,'
		'channel_account_status_events.to_state:spa_app:INSERT,'
		'channel_accounts.branch_id:spa_app:INSERT,'
		'channel_accounts.branch_id:spa_app:SELECT,'
		'channel_accounts.close_code:spa_app:SELECT,'
		'channel_accounts.close_code:spa_app:UPDATE,'
		'channel_accounts.created_at:spa_app:SELECT,'
		'channel_accounts.created_by:spa_app:INSERT,'
		'channel_accounts.created_by:spa_app:SELECT,'
		'channel_accounts.desired_state:spa_app:SELECT,'
		'channel_accounts.desired_state:spa_app:UPDATE,'
		'channel_accounts.desired_state:spa_gateway:SELECT,'
		'channel_accounts.display_name:spa_app:SELECT,'
		'channel_accounts.display_name:spa_gateway:UPDATE,'
		'channel_accounts.id:spa_app:INSERT,'
		'channel_accounts.id:spa_app:SELECT,'
		'channel_accounts.id:spa_gateway:SELECT,'
		'channel_accounts.kind:spa_app:INSERT,'
		'channel_accounts.kind:spa_app:SELECT,'
		'channel_accounts.kind:spa_gateway:SELECT,'
		'channel_accounts.last_connected_at:spa_app:SELECT,'
		'channel_accounts.last_connected_at:spa_app:UPDATE,'
		'channel_accounts.last_event_at:spa_app:SELECT,'
		'channel_accounts.last_event_at:spa_app:UPDATE,'
		'channel_accounts.last_probe_at:spa_app:SELECT,'
		'channel_accounts.last_probe_at:spa_app:UPDATE,'
		'channel_accounts.last_status_at:spa_app:SELECT,'
		'channel_accounts.last_status_at:spa_app:UPDATE,'
		'channel_accounts.lifecycle:spa_app:SELECT,'
		'channel_accounts.lifecycle:spa_app:UPDATE,'
		'channel_accounts.lifecycle:spa_gateway:SELECT,'
		'channel_accounts.removed_at:spa_app:SELECT,'
		'channel_accounts.removed_at:spa_app:UPDATE,'
		'channel_accounts.self_uid:spa_app:SELECT,'
		'channel_accounts.self_uid:spa_gateway:SELECT,'
		'channel_accounts.self_uid:spa_gateway:UPDATE,'
		'channel_accounts.send_limits:spa_app:SELECT,'
		'channel_accounts.session_enc:spa_gateway:SELECT,'
		'channel_accounts.session_enc:spa_gateway:UPDATE,'
		'channel_accounts.session_key_version:spa_app:SELECT,'
		'channel_accounts.session_key_version:spa_gateway:SELECT,'
		'channel_accounts.session_key_version:spa_gateway:UPDATE,'
		'channel_accounts.session_state:spa_app:SELECT,'
		'channel_accounts.session_state:spa_app:UPDATE,'
		'channel_accounts.status_changed_at:spa_app:SELECT,'
		'channel_accounts.status_changed_at:spa_app:UPDATE,'
		'channel_accounts.status_reason:spa_app:SELECT,'
		'channel_accounts.status_reason:spa_app:UPDATE,'
		'channel_accounts.tenant_id:spa_app:INSERT,'
		'channel_accounts.tenant_id:spa_app:SELECT,'
		'channel_accounts.tenant_id:spa_gateway:SELECT,'
		'channel_accounts.updated_at:spa_app:SELECT,'
		'channel_accounts.updated_at:spa_app:UPDATE,'
		'channel_accounts.updated_at:spa_gateway:UPDATE'
	THEN RAISE EXCEPTION 'channel column ACL is %', got; END IF;

 FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
  IF has_column_privilege('spa_app', 'public.channel_accounts', 'session_enc', priv) THEN
   RAISE EXCEPTION 'spa_app has session privilege %', priv;
  END IF;
 END LOOP;
 SELECT string_agg(t.tgrelid::regclass::text || '.' || t.tgname || ':' || p.oid::regprocedure::text || ':' ||
    p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '') || ':' ||
    pg_get_userbyid(p.proowner), ';' ORDER BY t.tgname COLLATE "C", t.tgrelid::regclass::text COLLATE "C")
 INTO got FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
 WHERE t.tgrelid = ANY(tables) AND NOT t.tgisinternal;
 IF got IS DISTINCT FROM
 'channel_account_status_events.append_only:channel_account_status_events_append_only():false:search_path=pg_catalog:spa_migrator;'
 'channel_accounts.branch_link:channel_account_branches_link():false:search_path=pg_catalog, pg_temp:spa_migrator;'
 'channel_accounts.guard:channel_accounts_guard():false:search_path=pg_catalog:spa_migrator;'
 'channel_account_status_events.no_truncate:refuse_truncate():false:search_path=pg_catalog:spa_migrator;'
 'channel_accounts.no_truncate:refuse_truncate():false:search_path=pg_catalog:spa_migrator;'
 'channel_accounts.removed_at_final:keep_once_set():false:search_path=pg_catalog:spa_migrator;'
 'channel_accounts.unset_default:channel_account_branches_unset_default():false:search_path=pg_catalog, pg_temp:spa_migrator' THEN
  RAISE EXCEPTION 'channel triggers differ: %', got;
 END IF;

 PERFORM set_config('app.tenant_id', b::text, true);
 INSERT INTO tenants (id, tenant_id, name, slug) VALUES (b,b,'Channel B','s-' || replace(b::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (bb,b,'B');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ub,b,'B','b@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,self_uid) VALUES (cb,b,bb,'zalo_personal','same');
 PERFORM set_config('app.tenant_id', a::text, true);
 INSERT INTO tenants (id,tenant_id,name,slug) VALUES (a,a,'Channel A','s-' || replace(a::text,'-',''));
 INSERT INTO branches (id,tenant_id,name) VALUES (ba,a,'A'),(ba2,a,'A2');
 INSERT INTO users (id,tenant_id,full_name,email) VALUES (ua,a,'A','a@spa.vn');
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,self_uid,created_by) VALUES (ca,a,ba,'zalo_personal','same',ua);
 IF NOT EXISTS (SELECT 1 FROM channel_accounts WHERE id=ca AND lifecycle='active' AND desired_state='running'
   AND session_state='qr_required' AND send_limits='{}'::jsonb) THEN RAISE EXCEPTION 'account defaults differ'; END IF;
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (gen_random_uuid(),a,ba,'zalo_oa');
 -- Multiple active accounts per branch and reuse of a removed uid are both intentional.
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,self_uid,lifecycle,desired_state,removed_at)
 VALUES (gen_random_uuid(),a,ba,'zalo_personal','same','removed','stopped',now());
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (gen_random_uuid(),a,ba,'unknown');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,lifecycle) VALUES (gen_random_uuid(),a,ba,'zalo_personal','removed');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,lifecycle,removed_at) VALUES (gen_random_uuid(),a,ba,'zalo_personal','removed',now());
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,session_enc) VALUES (gen_random_uuid(),a,ba,'zalo_personal','x'::bytea);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,session_enc,session_key_version) VALUES (gen_random_uuid(),a,ba,'zalo_personal','x'::bytea,0);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,status_reason) VALUES (gen_random_uuid(),a,ba,'zalo_personal','Bad Reason');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,close_code) VALUES (gen_random_uuid(),a,ba,'zalo_personal',999);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,send_limits) VALUES (gen_random_uuid(),a,ba,'zalo_personal','[]'::jsonb);
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,display_name) VALUES (gen_random_uuid(),a,ba,'zalo_personal','');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,self_uid) VALUES (gen_random_uuid(),a,ba,'zalo_personal','');
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind) VALUES (gen_random_uuid(),a,bb,'zalo_personal');
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,created_by) VALUES (gen_random_uuid(),a,ba,'zalo_personal',ub);
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,self_uid) VALUES (gen_random_uuid(),a,ba,'zalo_personal','same');
  RAISE EXCEPTION 'expected unique_violation';
 EXCEPTION WHEN unique_violation THEN NULL;
 END;
 BEGIN
  UPDATE channel_accounts SET branch_id=ba2 WHERE id=ca;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  UPDATE channel_accounts SET kind='zalo_oa' WHERE id=ca;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  UPDATE channel_accounts SET self_uid='changed' WHERE id=ca;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 UPDATE channel_accounts SET session_enc='x'::bytea,session_key_version=1 WHERE id=ca;
 UPDATE channel_accounts SET lifecycle='removed',desired_state='stopped',removed_at=now() WHERE id=ca;
 IF NOT EXISTS (SELECT 1 FROM channel_accounts WHERE id=ca AND session_enc IS NULL AND session_key_version IS NULL AND self_uid='same') THEN
  RAISE EXCEPTION 'removal did not wipe session and preserve uid'; END IF;
 UPDATE channel_accounts SET removed_at=now()+interval '1 day' WHERE id=ca;
 IF NOT EXISTS (SELECT 1 FROM channel_accounts WHERE id=ca AND removed_at=now()) THEN RAISE EXCEPTION 'removed_at changed'; END IF;
 INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,self_uid,session_enc,session_key_version)
 VALUES (wipe,a,ba,'zalo_personal','clear','x'::bytea,1);
 UPDATE channel_accounts SET lifecycle='removed',desired_state='stopped',removed_at=now(),self_uid=NULL WHERE id=wipe;
 IF NOT EXISTS (SELECT 1 FROM channel_accounts WHERE id=wipe AND self_uid IS NULL AND session_enc IS NULL AND session_key_version IS NULL) THEN
  RAISE EXCEPTION 'removal with uid clear failed'; END IF;
 BEGIN
  UPDATE channel_accounts SET lifecycle='active',removed_at=NULL WHERE id=ca;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  UPDATE channel_accounts SET session_enc='x'::bytea,session_key_version=1 WHERE id=ca;
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  -- Include the referencing table so the FK check reaches the TRUNCATE guard.
    TRUNCATE channel_accounts, customer_imports, customer_import_rows, channel_account_branches, customer_verification_codes, customer_verification_tickets, portal_settings, channel_events_raw, channel_account_status_events, customer_global_ids, channel_contacts, channel_avatars, customer_identity_conflicts, customer_identities, zalo_profile_lookups, conversations, conversation_reads, messages, message_keys, attachments, customer_assignee_events, conversation_response_events, internal_notes, internal_note_mentions, notifications, booking_links, appointment_holds, appointments, appointment_reminders, appointment_status_history, customer_clinical_notes, campaigns, campaign_channel_accounts, campaign_status_history, campaign_recipients, campaign_enrollments, stock_documents, stock_auto_deduction_claims, stock_pending_issues, stock_pending_issue_resolutions, stock_movements, customer_package_usages, customer_clinical_photos, customer_clinical_session_metrics;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_account_status_events (id,tenant_id,channel_account_id,to_state,at) VALUES (gen_random_uuid(),a,ca,'unknown',now());
  RAISE EXCEPTION 'expected check_violation';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO channel_account_status_events (id,tenant_id,channel_account_id,to_state,at) VALUES (gen_random_uuid(),a,cb,'connected',now());
  RAISE EXCEPTION 'expected foreign_key_violation';
 EXCEPTION WHEN foreign_key_violation THEN NULL;
 END;
 INSERT INTO channel_account_status_events (id,tenant_id,channel_account_id,from_state,to_state,at)
 VALUES (ev,a,ca,NULL,'connected',now());
 INSERT INTO channel_account_status_events (id,tenant_id,channel_account_id,to_state,at,created_at)
 VALUES (oldev,a,ca,'disconnected',now()-interval '91 days',now()-interval '91 days');
 BEGIN
  UPDATE channel_account_status_events SET reason='test' WHERE id=ev;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  DELETE FROM channel_account_status_events WHERE id=ev;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 DELETE FROM channel_account_status_events WHERE id=oldev;
 IF FOUND IS NOT TRUE THEN RAISE EXCEPTION 'old event not deleted'; END IF;
 BEGIN
  TRUNCATE channel_account_status_events;
  RAISE EXCEPTION 'expected insufficient_privilege';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 PERFORM set_config('app.tenant_id', b::text, true);
 IF EXISTS (SELECT 1 FROM channel_accounts WHERE tenant_id=a) OR
    EXISTS (SELECT 1 FROM channel_account_status_events WHERE tenant_id=a) THEN
  RAISE EXCEPTION 'owner FORCE RLS leaked tenant A'; END IF;
END;
$suite$;
ROLLBACK;
