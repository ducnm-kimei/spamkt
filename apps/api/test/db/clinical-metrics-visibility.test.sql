-- S13-03a, migration 0109: exact owner-side catalog and ACL of customer_clinical_session_metrics and
-- customer_clinical_visibility, the two new guards, the consent guard on metrics, the appointment link
-- of photos and the app-consent pairing CHECKs of consents. Runs as spa_migrator (FORCE RLS applies:
-- app.tenant_id is set per tenant), always rolled back. Envelopes are fake bytes.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $catalog$
DECLARE
	r record;
	got text;
	col text;
	role_name text;
	priv text;
	want boolean;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'clinical-metrics-visibility suite must run as spa_migrator, not %', current_user;
	END IF;
	FOR r IN SELECT * FROM (VALUES
		('customer_clinical_session_metrics',
			'id:uuid:t:,tenant_id:uuid:t:,customer_id:uuid:t:,appointment_id:uuid:t:,metrics_enc:bytea:t:,key_version:integer:t:,version:integer:t:1,recorded_by:uuid:t:,updated_by:uuid:t:,created_at:timestamp with time zone:t:now(),updated_at:timestamp with time zone:t:now()',
			'SELECT',
			'id,tenant_id,customer_id,appointment_id,metrics_enc,key_version,recorded_by,updated_by',
			'metrics_enc,key_version,version,updated_by,updated_at',
			'appointment_guard:clinical_appointment_guard,consent_guard:clinical_consent_guard,no_truncate:refuse_truncate'),
		('customer_clinical_visibility',
			'tenant_id:uuid:t:,item_kind:text:t:,item_id:uuid:t:,customer_id:uuid:t:,visibility:text:t:,updated_by:uuid:t:,created_at:timestamp with time zone:t:now(),updated_at:timestamp with time zone:t:now()',
			'SELECT',
			'tenant_id,item_kind,item_id,customer_id,visibility,updated_by',
			'visibility,updated_by,updated_at',
			'item_guard:clinical_visibility_guard,no_truncate:refuse_truncate')
	) AS v(tbl, cols, tab, ins, upd, triggers) LOOP
		IF NOT EXISTS (SELECT FROM pg_class WHERE oid = to_regclass('public.' || r.tbl)
			AND relrowsecurity AND relforcerowsecurity AND pg_get_userbyid(relowner) = 'spa_migrator') THEN
			RAISE EXCEPTION '% owner/RLS differs', r.tbl;
		END IF;
		SELECT string_agg(polname || ':' || polcmd::text || ':' || polpermissive::text || ':' || polroles::regrole[]::text || ':' ||
				pg_get_expr(polqual, polrelid) || ':' || pg_get_expr(polwithcheck, polrelid), ';') INTO got
			FROM pg_policy WHERE polrelid = to_regclass('public.' || r.tbl);
		IF got IS DISTINCT FROM 'tenant_isolation:*:true:{-}:(tenant_id = (current_setting(''app.tenant_id''::text))::uuid):(tenant_id = (current_setting(''app.tenant_id''::text))::uuid)' THEN
			RAISE EXCEPTION '% policy: %', r.tbl, got;
		END IF;
		SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text::char(1)
				|| ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), ''), ',' ORDER BY a.attnum) INTO got
			FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
			WHERE a.attrelid = to_regclass('public.' || r.tbl) AND a.attnum > 0 AND NOT a.attisdropped;
		IF got IS DISTINCT FROM r.cols THEN RAISE EXCEPTION '% columns: %', r.tbl, got; END IF;
		SELECT string_agg(t.tgname || ':' || p.proname, ',' ORDER BY t.tgname COLLATE "C") INTO got
			FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
			WHERE t.tgrelid = to_regclass('public.' || r.tbl) AND NOT t.tgisinternal AND t.tgenabled = 'O';
		IF got IS DISTINCT FROM r.triggers THEN RAISE EXCEPTION '% triggers: %', r.tbl, got; END IF;
		FOREACH role_name IN ARRAY ARRAY['spa_app', 'spa_platform', 'spa_gateway', 'spa_relay'] LOOP
			FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
				want := role_name = 'spa_app' AND priv = ANY (string_to_array(r.tab, ','));
				IF has_table_privilege(role_name, 'public.' || r.tbl, priv) IS DISTINCT FROM want THEN
					RAISE EXCEPTION '% table privilege % of % differs', r.tbl, priv, role_name;
				END IF;
			END LOOP;
			FOR col IN SELECT attname::text FROM pg_attribute
				WHERE attrelid = to_regclass('public.' || r.tbl) AND attnum > 0 AND NOT attisdropped LOOP
				FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
					want := role_name = 'spa_app' AND (priv = 'SELECT'
						OR (priv = 'INSERT' AND col = ANY (string_to_array(r.ins, ',')))
						OR (priv = 'UPDATE' AND col = ANY (string_to_array(r.upd, ','))));
					IF has_column_privilege(role_name, 'public.' || r.tbl, col, priv) IS DISTINCT FROM want THEN
						RAISE EXCEPTION '%.% column privilege % of % differs', r.tbl, col, priv, role_name;
					END IF;
				END LOOP;
			END LOOP;
		END LOOP;
		IF EXISTS (SELECT FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = to_regclass('public.' || r.tbl) AND x.grantee = 0)
			OR EXISTS (SELECT FROM pg_attribute a, aclexplode(a.attacl) x
				WHERE a.attrelid = to_regclass('public.' || r.tbl) AND x.grantee = 0) THEN
			RAISE EXCEPTION '% has a PUBLIC ACL', r.tbl;
		END IF;
	END LOOP;
	-- The guards: INVOKER, fixed search_path, no EXECUTE for PUBLIC or an app role.
	FOR r IN SELECT * FROM (VALUES ('clinical_appointment_guard'), ('clinical_visibility_guard')) AS v(fn) LOOP
		IF NOT EXISTS (SELECT FROM pg_proc p WHERE p.oid = to_regprocedure('public.' || r.fn || '()')
				AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog']
				AND pg_get_userbyid(p.proowner) = 'spa_migrator' AND p.proacl IS NOT NULL)
			OR EXISTS (SELECT FROM pg_proc p, aclexplode(p.proacl) x
				WHERE p.oid = to_regprocedure('public.' || r.fn || '()') AND x.grantee <> p.proowner) THEN
			RAISE EXCEPTION 'function % differs', r.fn;
		END IF;
		FOREACH role_name IN ARRAY ARRAY['spa_app', 'spa_platform', 'spa_gateway', 'spa_relay'] LOOP
			IF has_function_privilege(role_name, 'public.' || r.fn || '()', 'EXECUTE') THEN
				RAISE EXCEPTION '% may EXECUTE %', role_name, r.fn;
			END IF;
		END LOOP;
	END LOOP;
	-- Photos: the appointment guard and the INSERT-only appointment_id.
	IF NOT EXISTS (SELECT FROM pg_trigger t WHERE t.tgrelid = 'public.customer_clinical_photos'::regclass
		AND t.tgname = 'appointment_guard' AND t.tgtype = 7 AND t.tgenabled = 'O'
		AND t.tgfoid = 'public.clinical_appointment_guard()'::regprocedure) THEN
		RAISE EXCEPTION 'customer_clinical_photos appointment_guard differs';
	END IF;
	IF has_column_privilege('spa_app', 'public.customer_clinical_photos', 'appointment_id', 'UPDATE')
		OR NOT has_column_privilege('spa_app', 'public.customer_clinical_photos', 'appointment_id', 'INSERT') THEN
		RAISE EXCEPTION 'customer_clinical_photos.appointment_id privileges differ';
	END IF;
END $catalog$;

DO $setup$
DECLARE
	t uuid;
	label text;
	k text;
	n int := 0;
	starts timestamptz;
BEGIN
	FOREACH label IN ARRAY ARRAY['a', 'b'] LOOP
		t := gen_random_uuid();
		PERFORM set_config('test.' || label, t::text, true);
		PERFORM set_config('app.tenant_id', t::text, true);
		INSERT INTO tenants (id, tenant_id, name, slug) VALUES (t, t, 'S1303a ' || label, 's-' || replace(t::text, '-', ''));
		PERFORM set_config('test.branch_' || label, gen_random_uuid()::text, true);
		PERFORM set_config('test.user_' || label, gen_random_uuid()::text, true);
		PERFORM set_config('test.service_' || label, gen_random_uuid()::text, true);
		INSERT INTO branches (id, tenant_id, name) VALUES (current_setting('test.branch_' || label)::uuid, t, 'Branch');
		INSERT INTO users (id, tenant_id, full_name, email, status)
			VALUES (current_setting('test.user_' || label)::uuid, t, 'User', label || '-' || t || '@example.test', 'active');
		INSERT INTO services (id, tenant_id, name, duration_minutes)
			VALUES (current_setting('test.service_' || label)::uuid, t, 'Service', 30);
		INSERT INTO branch_services (tenant_id, branch_id, service_id)
			VALUES (t, current_setting('test.branch_' || label)::uuid, current_setting('test.service_' || label)::uuid);
		INSERT INTO branch_performers (tenant_id, branch_id, user_id)
			VALUES (t, current_setting('test.branch_' || label)::uuid, current_setting('test.user_' || label)::uuid);
	END LOOP;
	-- One customer and one past appointment (own time slot) per key; tenant b only needs 'x'.
	FOREACH k IN ARRAY ARRAY['a:c', 'a:none', 'a:wd', 'a:app', 'a:late', 'a:o', 'a:p', 'a:ch', 'a:mc', 'a:mk', 'b:x'] LOOP
		label := split_part(k, ':', 1);
		t := current_setting('test.' || label)::uuid;
		PERFORM set_config('app.tenant_id', t::text, true);
		PERFORM set_config('test.cust_' || split_part(k, ':', 2), gen_random_uuid()::text, true);
		PERFORM set_config('test.appt_' || split_part(k, ':', 2), gen_random_uuid()::text, true);
		INSERT INTO customers (id, tenant_id, source)
			VALUES (current_setting('test.cust_' || split_part(k, ':', 2))::uuid, t, 'manual');
		n := n + 1;
		starts := now() - make_interval(hours => 2 * n + 2);
		INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
				starts_at, ends_at, blocked_until, status, source, created_by)
			VALUES (current_setting('test.appt_' || split_part(k, ':', 2))::uuid, t,
				current_setting('test.cust_' || split_part(k, ':', 2))::uuid,
				current_setting('test.branch_' || label)::uuid, current_setting('test.service_' || label)::uuid,
				current_setting('test.user_' || label)::uuid,
				starts, starts + interval '30 minutes', starts + interval '30 minutes', 'completed', 'staff',
				current_setting('test.user_' || label)::uuid);
	END LOOP;
END $setup$;

DO $rules$
DECLARE
	a uuid := current_setting('test.a')::uuid;
	b uuid := current_setting('test.b')::uuid;
	br uuid := current_setting('test.branch_a')::uuid;
	us uuid := current_setting('test.user_a')::uuid;
	c uuid := current_setting('test.cust_c')::uuid;
	c_none uuid := current_setting('test.cust_none')::uuid;
	c_wd uuid := current_setting('test.cust_wd')::uuid;
	c_app uuid := current_setting('test.cust_app')::uuid;
	c_late uuid := current_setting('test.cust_late')::uuid;
	c_o uuid := current_setting('test.cust_o')::uuid;
	c_p uuid := current_setting('test.cust_p')::uuid;
	c_ch uuid := current_setting('test.cust_ch')::uuid;
	c_mc uuid := current_setting('test.cust_mc')::uuid;
	c_mk uuid := current_setting('test.cust_mk')::uuid;
	ap_c uuid := current_setting('test.appt_c')::uuid;
	ap_none uuid := current_setting('test.appt_none')::uuid;
	ap_wd uuid := current_setting('test.appt_wd')::uuid;
	ap_app uuid := current_setting('test.appt_app')::uuid;
	ap_late uuid := current_setting('test.appt_late')::uuid;
	ap_o uuid := current_setting('test.appt_o')::uuid;
	ap_ch uuid := current_setting('test.appt_ch')::uuid;
	ap_mc uuid := current_setting('test.appt_mc')::uuid;
	env constant bytea := decode(repeat('ab', 40), 'hex');
	env_min constant bytea := decode(repeat('ab', 33), 'hex');
	env_max constant bytea := decode(repeat('ab', 16416), 'hex');
	env_short constant bytea := decode(repeat('ab', 32), 'hex');
	env_long constant bytea := decode(repeat('ab', 16417), 'hex');
	note_c uuid := gen_random_uuid();
	note_o uuid := gen_random_uuid();
	photo_c uuid := gen_random_uuid();
	note_mc uuid := gen_random_uuid();
	photo_mc uuid := gen_random_uuid();
	metrics_sql text;
	visibility_sql text;
	photo_sql text;
	consent_sql text;
	r record;
	got text;
	got_constraint text;
	n int;
BEGIN
	PERFORM set_config('app.tenant_id', a::text, true);
	-- customer_id, appointment_id, envelope
	metrics_sql := format('INSERT INTO customer_clinical_session_metrics (id, tenant_id, customer_id, appointment_id, metrics_enc, key_version, recorded_by, updated_by)
		VALUES (gen_random_uuid(), %L, %%L, %%L, %%L, 1, %L, %L)', a, us, us);
	-- item_kind, item_id, customer_id, visibility
	visibility_sql := format('INSERT INTO customer_clinical_visibility (tenant_id, item_kind, item_id, customer_id, visibility, updated_by)
		VALUES (%L, %%L, %%L, %%L, %%L, %L)', a, us);
	-- customer_id (twice: column and storage key), appointment_id
	photo_sql := format('INSERT INTO customer_clinical_photos (id, tenant_id, customer_id, kind, storage_key, mime_type, size_bytes, uploaded_by, appointment_id)
		VALUES (gen_random_uuid(), %L, %%L, ''before'', ''tenants/'' || %L || ''/clinical/'' || %%L || ''/'' || gen_random_uuid() || ''.jpg'', ''image/jpeg'', 10, %L, %%L)', a, a, us);
	-- customer_id, kind, method, recorded_by
	consent_sql := format('INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status, text_version, method, recorded_by)
		VALUES (gen_random_uuid(), %L, %%L, %L, %%L, ''granted'', ''v1'', %%L, %%L)', a, br);

	-- Consents: granted for c, o, p (and through p for its merged child), c_wd then withdrawn, c_late
	-- granted (withdrawn below); c_app holds only the app consent; c_none nothing.
	EXECUTE format(consent_sql, c, 'clinical_data', 'staff_attested', us);
	EXECUTE format(consent_sql, c_o, 'clinical_data', 'staff_attested', us);
	EXECUTE format(consent_sql, c_p, 'clinical_data', 'staff_attested', us);
	EXECUTE format(consent_sql, c_late, 'clinical_data', 'staff_attested', us);
	EXECUTE format(consent_sql, c_wd, 'clinical_data', 'staff_attested', us);
	INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status, text_version, method, recorded_by)
		VALUES (gen_random_uuid(), a, c_wd, br, 'clinical_data', 'withdrawn', 'v1', 'staff_attested', us);
	-- An app consent row: no staff recorder, and it never counts as clinical_data consent.
	EXECUTE format(consent_sql, c_app, 'portal_clinical_view', 'customer_app', NULL);
	UPDATE customers SET merged_into_id = c_p, merged_at = now() WHERE id = c_ch;
	-- Merged-away fixture: c_mc has its own consent, a metrics row, a note and a photo; it is then merged
	-- into c_mk, which holds the only live consent (a later grant). Rows keep customer_id = c_mc.
	EXECUTE format(consent_sql, c_mc, 'clinical_data', 'staff_attested', us);
	EXECUTE format(metrics_sql, c_mc, ap_mc, env);
	INSERT INTO customer_clinical_notes (id, tenant_id, customer_id, branch_id, kind, body_enc, key_version, author_user_id)
		VALUES (note_mc, a, c_mc, br, 'doctor_note', env, 1, us);
	INSERT INTO customer_clinical_photos (id, tenant_id, customer_id, kind, storage_key, mime_type, size_bytes, uploaded_by)
		VALUES (photo_mc, a, c_mc, 'before', 'tenants/' || a || '/clinical/' || c_mc || '/p.jpg', 'image/jpeg', 10, us);
	UPDATE customers SET merged_into_id = c_mk, merged_at = now() WHERE id = c_mc;
	EXECUTE format(consent_sql, c_mk, 'clinical_data', 'staff_attested', us);

	-- Metrics: own appointment, the merged child's appointment on the kept customer, envelope limits.
	EXECUTE format(metrics_sql, c, ap_c, env);
	EXECUTE format(metrics_sql, c_p, ap_ch, env_min);
	EXECUTE format(metrics_sql, c_o, ap_o, env_max);
	EXECUTE format(metrics_sql, c_late, ap_late, env);
	UPDATE customer_clinical_session_metrics SET metrics_enc = env_min, key_version = 2, version = version + 1,
		updated_by = us, updated_at = now() WHERE customer_id = c;
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 1 THEN RAISE EXCEPTION 'metrics UPDATE with consent row count %', n; END IF;
	-- After a withdrawal the envelope is frozen, the version still moves.
	INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status, text_version, method, recorded_by)
		VALUES (gen_random_uuid(), a, c_late, br, 'clinical_data', 'withdrawn', 'v1', 'staff_attested', us);
	UPDATE customer_clinical_session_metrics SET version = version + 1, updated_at = now() WHERE customer_id = c_late;
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 1 THEN RAISE EXCEPTION 'metrics version UPDATE after withdrawal row count %', n; END IF;

	-- A merged-away customer's metrics stay on its customer_id and can be corrected while the kept
	-- customer's lineage consent is granted.
	UPDATE customer_clinical_session_metrics SET metrics_enc = env_min, key_version = 2, version = version + 1,
		updated_by = us, updated_at = now() WHERE customer_id = c_mc;
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 1 THEN RAISE EXCEPTION 'merged-away metrics UPDATE with kept consent row count %', n; END IF;
	-- Visibility of a pre-merge note and photo is filed on the kept customer.
	EXECUTE format(visibility_sql, 'note', note_mc, c_mk, 'customer');
	EXECUTE format(visibility_sql, 'photo', photo_mc, c_mk, 'internal');
	-- Withdrawal on the kept customer freezes the merged-away envelope.
	INSERT INTO consents (id, tenant_id, customer_id, branch_id, kind, status, text_version, method, recorded_by)
		VALUES (gen_random_uuid(), a, c_mk, br, 'clinical_data', 'withdrawn', 'v1', 'staff_attested', us);

	-- Items: notes and a photo of c, a note of o; photos with the own appointment, the merged child's
	-- appointment and no appointment.
	INSERT INTO customer_clinical_notes (id, tenant_id, customer_id, branch_id, kind, body_enc, key_version, author_user_id)
		VALUES (note_c, a, c, br, 'doctor_note', env, 1, us), (note_o, a, c_o, br, 'doctor_note', env, 1, us);
	INSERT INTO customer_clinical_photos (id, tenant_id, customer_id, kind, storage_key, mime_type, size_bytes, uploaded_by, appointment_id)
		VALUES (photo_c, a, c, 'before', 'tenants/' || a || '/clinical/' || c || '/p.jpg', 'image/jpeg', 10, us, ap_c);
	EXECUTE format(photo_sql, c_p, c_p, ap_ch);
	EXECUTE format(photo_sql, c, c, NULL);
	EXECUTE format(visibility_sql, 'note', note_c, c, 'customer');
	EXECUTE format(visibility_sql, 'photo', photo_c, c, 'internal');
	UPDATE customer_clinical_visibility SET visibility = 'customer', updated_by = us, updated_at = now()
		WHERE item_id = photo_c;
	GET DIAGNOSTICS n = ROW_COUNT;
	IF n <> 1 THEN RAISE EXCEPTION 'visibility UPDATE row count %', n; END IF;
	-- Consent pairing: the app row of a customer in the same tenant, recorded by nobody.
	EXECUTE format(consent_sql, c, 'portal_clinical_view', 'customer_app', NULL);

	-- name, state, constraint (NULL: any), statement
	FOR r IN SELECT * FROM (VALUES
		('second metrics row of an appointment', '23505', 'customer_clinical_session_metrics_appointment_key', format(metrics_sql, c, ap_c, env)),
		('metrics without any consent', '23514', NULL, format(metrics_sql, c_none, ap_none, env)),
		('metrics after a withdrawal', '23514', NULL, format(metrics_sql, c_wd, ap_wd, env)),
		('metrics with only the app consent', '23514', NULL, format(metrics_sql, c_app, ap_app, env)),
		('metrics for a merged customer', '23514', NULL, format(metrics_sql, c_ch, ap_ch, env)),
		('metrics envelope update of a merged-away customer after the kept withdrawal', '23514', NULL, format('UPDATE customer_clinical_session_metrics SET metrics_enc = %L WHERE customer_id = %L', env, c_mc)),
		('metrics insert for a merged-away customer', '23514', NULL, format(metrics_sql, c_mc, ap_mc, env)),
		('metrics on another customer''s appointment', '23514', NULL, format(metrics_sql, c, ap_o, env)),
		('metrics on an unknown appointment', '23503', NULL, format(metrics_sql, c, gen_random_uuid(), env)),
		('metrics envelope of 32 bytes', '23514', 'customer_clinical_session_metrics_metrics_envelope', format(metrics_sql, c_o, current_setting('test.appt_o'), env_short)),
		('metrics envelope of 16417 bytes', '23514', 'customer_clinical_session_metrics_metrics_envelope', format(metrics_sql, c_o, current_setting('test.appt_o'), env_long)),
		('metrics key version 0', '23514', 'customer_clinical_session_metrics_key_version_positive', format('UPDATE customer_clinical_session_metrics SET key_version = 0 WHERE customer_id = %L', c)),
		('metrics version 0', '23514', 'customer_clinical_session_metrics_version_positive', format('UPDATE customer_clinical_session_metrics SET version = 0 WHERE customer_id = %L', c)),
		('metrics envelope update after a withdrawal', '23514', NULL, format('UPDATE customer_clinical_session_metrics SET metrics_enc = %L WHERE customer_id = %L', env, c_late)),
		('metrics row of another tenant', '42501', NULL, format('INSERT INTO customer_clinical_session_metrics (id, tenant_id, customer_id, appointment_id, metrics_enc, key_version, recorded_by, updated_by)
			VALUES (gen_random_uuid(), %L, %L, %L, %L, 1, %L, %L)', b, current_setting('test.cust_x'), current_setting('test.appt_x'), env, current_setting('test.user_b'), current_setting('test.user_b'))),
		('visibility of another customer''s item', '23514', NULL, format(visibility_sql, 'note', note_o, c, 'customer')),
		('visibility of a merged-away note on an unrelated customer', '23514', NULL, format(visibility_sql, 'note', note_mc, c, 'customer')),
		('visibility of a merged-away photo on an unrelated customer', '23514', NULL, format(visibility_sql, 'photo', photo_mc, c, 'customer')),
		('visibility of a missing note', '23503', NULL, format(visibility_sql, 'note', gen_random_uuid(), c, 'customer')),
		('visibility of a missing photo', '23503', NULL, format(visibility_sql, 'photo', gen_random_uuid(), c, 'customer')),
		('visibility of a photo under the note kind', '23503', NULL, format(visibility_sql, 'note', photo_c, c, 'customer')),
		('second visibility row of an item', '23505', 'customer_clinical_visibility_pkey', format(visibility_sql, 'note', note_c, c, 'internal')),
		('visibility of an unknown kind', '23514', 'customer_clinical_visibility_item_kind', format(visibility_sql, 'profile', note_c, c, 'customer')),
		('unknown visibility', '23514', 'customer_clinical_visibility_visibility', format(visibility_sql, 'note', note_c, c, 'public')),
		('photo on another customer''s appointment', '23514', NULL, format(photo_sql, c, c, ap_o)),
		('photo on an unknown appointment', '23503', 'customer_clinical_photos_appointment_fk', format(photo_sql, c, c, gen_random_uuid())),
		('photo on an appointment of another tenant', '23503', 'customer_clinical_photos_appointment_fk', format(photo_sql, c, c, current_setting('test.appt_x'))),
		('app consent as clinical_data', '23514', 'consents_portal_view_method', format(consent_sql, c, 'clinical_data', 'customer_app', NULL)),
		('app consent with a staff method', '23514', 'consents_portal_view_method', format(consent_sql, c, 'portal_clinical_view', 'staff_attested', us)),
		('app consent with a staff recorder', '23514', 'consents_customer_app_recorder', format(consent_sql, c, 'portal_clinical_view', 'customer_app', us)),
		('staff consent without a recorder', '23514', 'consents_customer_app_recorder', format(consent_sql, c, 'clinical_data', 'staff_attested', NULL)),
		('unknown consent kind', '23514', 'consents_kind', format(consent_sql, c, 'marketing', 'staff_attested', us)),
		('truncate metrics', '42501', NULL, 'TRUNCATE customer_clinical_session_metrics'),
		('truncate visibility', '42501', NULL, 'TRUNCATE customer_clinical_visibility')
	) AS v(name, state, con, stmt) LOOP
		got := 'accepted';
		got_constraint := NULL;
		BEGIN
			EXECUTE r.stmt;
		EXCEPTION WHEN OTHERS THEN
			got := SQLSTATE;
			GET STACKED DIAGNOSTICS got_constraint = CONSTRAINT_NAME;
		END;
		IF got <> r.state OR (r.con IS NOT NULL AND got_constraint IS DISTINCT FROM r.con) THEN
			RAISE EXCEPTION '%: expected % %, got % %', r.name, r.state, r.con, got, got_constraint;
		END IF;
	END LOOP;

	-- FORCE RLS: context b sees nothing of a.
	PERFORM set_config('app.tenant_id', b::text, true);
	IF EXISTS (SELECT FROM customer_clinical_session_metrics WHERE tenant_id = a)
		OR EXISTS (SELECT FROM customer_clinical_visibility WHERE tenant_id = a) THEN
		RAISE EXCEPTION 'tenant b reads rows of tenant a';
	END IF;
END $rules$;

ROLLBACK;
