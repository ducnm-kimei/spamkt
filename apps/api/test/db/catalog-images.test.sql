-- S28-02a: catalog image_key on services and products (migration 0122): exact column, CHECK
-- definition and column ACL. Runs as spa_migrator and always rolls back. Runtime probes as spa_app
-- (CHECK refusals, grants, RLS) live in catalog-images.test.ts.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $catalog$
DECLARE
	t text;
	role_name text;
	got text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'catalog-images suite must run as spa_migrator, not %', current_user;
	END IF;
	FOREACH t IN ARRAY ARRAY['services', 'products'] LOOP
		SELECT format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text INTO got
			FROM pg_attribute a
			WHERE a.attrelid = ('public.' || t)::regclass AND a.attname = 'image_key' AND NOT a.attisdropped;
		IF got IS DISTINCT FROM 'text:false' THEN
			RAISE EXCEPTION '%.image_key is %', t, got;
		END IF;
		SELECT pg_get_constraintdef(oid) INTO got FROM pg_constraint
			WHERE conrelid = ('public.' || t)::regclass AND conname = t || '_image_key_format';
		IF got IS NULL OR got NOT LIKE '%tenant_id%/portal/[0-9a-f-]{36}%(png|jpg|webp)%' THEN
			RAISE EXCEPTION '%_image_key_format is %', t, got;
		END IF;
		IF NOT has_column_privilege('spa_app', ('public.' || t)::regclass, 'image_key', 'UPDATE') THEN
			RAISE EXCEPTION '% image_key: spa_app lacks UPDATE', t;
		END IF;
		-- spa_app already holds table-level INSERT on both tables (migrations 0052, 0079): the
		-- migration adds no INSERT grant, and the CHECK is what bounds an inserted key.
		FOREACH role_name IN ARRAY ARRAY['spa_platform', 'spa_gateway', 'spa_relay'] LOOP
			IF has_column_privilege(role_name, ('public.' || t)::regclass, 'image_key', 'UPDATE')
				OR has_column_privilege(role_name, ('public.' || t)::regclass, 'image_key', 'INSERT') THEN
				RAISE EXCEPTION '% image_key: % can write', t, role_name;
			END IF;
		END LOOP;
	END LOOP;
END
$catalog$;

ROLLBACK;
