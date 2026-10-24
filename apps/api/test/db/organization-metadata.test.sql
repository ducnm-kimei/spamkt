-- S1-04a owner-side suite (migration 0010; docs/plan/erd.md §3; CLAUDE.md invariant 1), run as
-- spa_migrator in the Compose migrate service, in one transaction that is always rolled back
-- (ROLLBACK at the end, or psql stopping on the first failure). Tenant rows are written under their
-- own app.tenant_id (FORCE RLS applies to the owner too).
--   1. Catalog: the new branches / tenant_domains columns, defaults and partial unique indexes; the
--      routing privileges are unchanged (spa_app none, spa_platform SELECT, INSERT, DELETE).
--   2. branches: status defaults to active; names collide case-insensitively only among the active
--      branches of one tenant; another tenant and archived branches may reuse a name; reactivation
--      into a collision fails (23505); status, archived_at and phone_e164 CHECKs (23514).
--   3. tenant_domains: at most one default per tenant (23505), non-default extras allowed, each
--      tenant its own default; lookup_tenant() resolves default and non-default hostnames alike.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	tenant_a uuid := gen_random_uuid();
	tenant_b uuid := gen_random_uuid();
	b1 uuid := gen_random_uuid();
	b2 uuid := gen_random_uuid();
	state text;
	n int;
	priv text;
	stmt text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'organization-metadata suite must run as spa_migrator, not %', current_user;
	END IF;

	-- 1. Catalog.
	SELECT count(*) INTO n FROM information_schema.columns
	 WHERE table_schema = 'public' AND (table_name, column_name, data_type, is_nullable, coalesce(column_default, '')) IN (
		('branches', 'address', 'text', 'YES', ''),
		('branches', 'phone_e164', 'text', 'YES', ''),
		('branches', 'status', 'text', 'NO', '''active''::text'),
		('branches', 'archived_at', 'timestamp with time zone', 'YES', ''),
		('tenant_domains', 'is_default', 'boolean', 'NO', 'false'));
	IF n <> 5 THEN RAISE EXCEPTION 'organization metadata: % of 5 columns as expected', n; END IF;
	SELECT count(*) INTO n FROM pg_indexes
	 WHERE schemaname = 'public' AND (indexname, indexdef) IN (
		('branches_tenant_id_active_name_key',
		 'CREATE UNIQUE INDEX branches_tenant_id_active_name_key ON public.branches USING btree (tenant_id, lower(name)) WHERE (status = ''active''::text)'),
		('tenant_domains_tenant_id_default_key',
		 'CREATE UNIQUE INDEX tenant_domains_tenant_id_default_key ON public.tenant_domains USING btree (tenant_id) WHERE is_default'));
	IF n <> 2 THEN RAISE EXCEPTION 'organization metadata: % of 2 partial unique indexes as expected', n; END IF;
	FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
		IF has_table_privilege('spa_app', 'public.tenant_domains', priv)
			OR (priv <> 'DELETE' AND has_any_column_privilege('spa_app', 'public.tenant_domains', priv)) THEN
			RAISE EXCEPTION 'tenant_domains: spa_app has %', priv;
		END IF;
		IF has_table_privilege('spa_platform', 'public.tenant_domains', priv) IS DISTINCT FROM (priv <> 'UPDATE')
			OR (priv = 'UPDATE' AND has_any_column_privilege('spa_platform', 'public.tenant_domains', 'UPDATE')) THEN
			RAISE EXCEPTION 'tenant_domains: spa_platform % privilege changed', priv;
		END IF;
	END LOOP;

	PERFORM set_config('app.tenant_id', tenant_a::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (tenant_a, tenant_a, 'S104a A', 's-' || replace(tenant_a::text, '-', ''));
	PERFORM set_config('app.tenant_id', tenant_b::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug) VALUES (tenant_b, tenant_b, 'S104a B', 's-' || replace(tenant_b::text, '-', ''));

	-- 2. branches.
	PERFORM set_config('app.tenant_id', tenant_a::text, true);
	INSERT INTO branches (id, tenant_id, name) VALUES (b1, tenant_a, 'Quan 1');
	SELECT count(*) INTO n FROM branches
	 WHERE id = b1 AND status = 'active' AND archived_at IS NULL AND address IS NULL AND phone_e164 IS NULL;
	IF n <> 1 THEN RAISE EXCEPTION 'branches: defaults are not active / NULL'; END IF;

	FOREACH stmt IN ARRAY ARRAY[
		format('INSERT INTO branches (id, tenant_id, name) VALUES (%L, %L, %L)', gen_random_uuid(), tenant_a, 'QUAN 1'),
		format('INSERT INTO branches (id, tenant_id, name) VALUES (%L, %L, %L)', gen_random_uuid(), tenant_a, 'quan 1')
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23505' THEN
			RAISE EXCEPTION 'branches: active name collision expected 23505, got %', coalesce(state, 'success');
		END IF;
	END LOOP;

	-- Another tenant reuses the name.
	PERFORM set_config('app.tenant_id', tenant_b::text, true);
	INSERT INTO branches (id, tenant_id, name) VALUES (gen_random_uuid(), tenant_b, 'Quan 1');

	-- Archiving frees the name; reactivating into the collision fails; another archived copy is fine.
	PERFORM set_config('app.tenant_id', tenant_a::text, true);
	UPDATE branches SET status = 'archived', archived_at = now() WHERE id = b1;
	INSERT INTO branches (id, tenant_id, name) VALUES (b2, tenant_a, 'quan 1');
	INSERT INTO branches (id, tenant_id, name, status, archived_at)
		VALUES (gen_random_uuid(), tenant_a, 'QUAN 1', 'archived', now());
	state := NULL;
	BEGIN
		UPDATE branches SET status = 'active', archived_at = NULL WHERE id = b1;
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23505' THEN
		RAISE EXCEPTION 'branches: reactivation collision expected 23505, got %', coalesce(state, 'success');
	END IF;
	-- Once the active one is renamed, reactivation succeeds.
	UPDATE branches SET name = 'Quan 1 moi' WHERE id = b2;
	UPDATE branches SET status = 'active', archived_at = NULL WHERE id = b1;

	-- CHECKs: status set, archived_at exactly when archived, E.164 phone.
	FOREACH stmt IN ARRAY ARRAY[
		format('UPDATE branches SET status = %L WHERE id = %L', 'deleted', b1),
		format('UPDATE branches SET status = %L WHERE id = %L', 'archived', b1),
		format('UPDATE branches SET archived_at = now() WHERE id = %L', b1),
		format('UPDATE branches SET phone_e164 = %L WHERE id = %L', '0901234567', b1),
		format('UPDATE branches SET phone_e164 = %L WHERE id = %L', '+0901234567', b1),
		format('UPDATE branches SET phone_e164 = %L WHERE id = %L', '+84 901234567', b1),
		format('UPDATE branches SET phone_e164 = %L WHERE id = %L', '+8490123456789012', b1)
	] LOOP
		state := NULL;
		BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE; END;
		IF state IS DISTINCT FROM '23514' THEN
			RAISE EXCEPTION 'branches: expected 23514 for [%], got %', stmt, coalesce(state, 'success');
		END IF;
	END LOOP;
	UPDATE branches SET phone_e164 = '+84901234567', address = '1 Le Loi, Quan 1' WHERE id = b1;
	UPDATE branches SET phone_e164 = NULL WHERE id = b1;

	-- 3. tenant_domains (no RLS: the routing directory).
	INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
		VALUES (gen_random_uuid(), tenant_a, 's104a-a.spa.localhost', true);
	INSERT INTO tenant_domains (id, tenant_id, hostname)
		VALUES (gen_random_uuid(), tenant_a, 's104a-a-custom.example.vn');
	IF (SELECT is_default FROM tenant_domains WHERE hostname = 's104a-a-custom.example.vn') THEN
		RAISE EXCEPTION 'tenant_domains: is_default does not default to false';
	END IF;
	state := NULL;
	BEGIN
		INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
			VALUES (gen_random_uuid(), tenant_a, 's104a-a2.spa.localhost', true);
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23505' THEN
		RAISE EXCEPTION 'tenant_domains: second default expected 23505, got %', coalesce(state, 'success');
	END IF;
	state := NULL;
	BEGIN
		UPDATE tenant_domains SET is_default = true WHERE hostname = 's104a-a-custom.example.vn';
	EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23505' THEN
		RAISE EXCEPTION 'tenant_domains: promoting a second default expected 23505, got %', coalesce(state, 'success');
	END IF;
	INSERT INTO tenant_domains (id, tenant_id, hostname, is_default)
		VALUES (gen_random_uuid(), tenant_b, 's104a-b.spa.localhost', true);
	PERFORM set_config('app.tenant_id', '', true);
	IF public.lookup_tenant('s104a-a.spa.localhost') IS DISTINCT FROM tenant_a
		OR public.lookup_tenant('s104a-a-custom.example.vn') IS DISTINCT FROM tenant_a
		OR public.lookup_tenant('s104a-b.spa.localhost') IS DISTINCT FROM tenant_b THEN
		RAISE EXCEPTION 'tenant_domains: lookup_tenant changed with is_default';
	END IF;

	RAISE NOTICE 'organization-metadata: columns + indexes; active-name uniqueness (case, tenant, archive, reactivation); CHECKs; one default domain per tenant; lookup unchanged';
END
$suite$;

ROLLBACK;
