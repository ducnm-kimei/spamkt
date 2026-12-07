-- S10-02c: customer audit actors (erd.md §18 decision 69, CLAUDE.md invariant 8).
-- Run as spa_migrator by make test-sql in the Compose migrate service.
-- All fixtures and the later partition roll back, including on assertion failure because
-- ON_ERROR_STOP closes the connection. No GRANT, RLS policy or trigger is changed.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	tenant uuid := gen_random_uuid();
	actor uuid := gen_random_uuid();
	event uuid;
	later timestamptz;
	at timestamptz;
	constraint_name text;
	kind text;
	actor_id_value uuid;
	state text;
	definition text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'audit-customer-actor suite must run as spa_migrator';
	END IF;
	PERFORM set_config('TimeZone', 'UTC', true);
	later := date_trunc('month', now()) + interval '20 years';
	PERFORM audit_logs_ensure_partitions();
	EXECUTE format('CREATE TABLE public.audit_logs_customer_suite_later PARTITION OF public.audit_logs FOR VALUES FROM (%L) TO (%L)', later, later + interval '1 month');
	SELECT pg_get_constraintdef(oid) INTO definition FROM pg_constraint
	 WHERE conrelid = 'public.audit_logs'::regclass AND conname = 'audit_logs_actor_kind';
	IF definition IS NULL OR definition NOT LIKE '%''customer''%' OR definition NOT LIKE '%''anonymous''%' THEN
		RAISE EXCEPTION 'actor kind CHECK must include customer and anonymous: %', definition;
	END IF;
	FOREACH constraint_name IN ARRAY ARRAY['audit_logs_actor_kind', 'audit_logs_customer_has_actor_id'] LOOP
		IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.audit_logs'::regclass
			AND conname = constraint_name AND convalidated)
		OR EXISTS (SELECT 1 FROM pg_inherits h WHERE h.inhparent = 'public.audit_logs'::regclass
			AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = h.inhrelid
				AND c.conname = constraint_name AND c.convalidated AND c.coninhcount = 1)) THEN
			RAISE EXCEPTION '% must be validated on parent and every partition', constraint_name;
		END IF;
	END LOOP;
	PERFORM set_config('app.tenant_id', tenant::text, true);
	INSERT INTO tenants (id, tenant_id, name, slug)
		VALUES (tenant, tenant, 'Customer actor suite', 's-' || replace(tenant::text, '-', ''));
	FOREACH at IN ARRAY ARRAY[now(), later] LOOP
		FOREACH kind IN ARRAY ARRAY['customer', 'robot', 'user'] LOOP
			FOREACH actor_id_value IN ARRAY ARRAY[NULL::uuid, actor] LOOP
				state := NULL;
				event := gen_random_uuid();
				BEGIN
					INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
						VALUES (event, tenant, 'audit.customer.clinical_viewed', 1, '{}');
					INSERT INTO audit_logs (id, tenant_id, created_at, outbox_event_id, actor_kind, actor_id, action, object_type, object_id)
						VALUES (event, tenant, at, event, kind, actor_id_value, 'customer.clinical_viewed', 'customer', actor);
				EXCEPTION WHEN OTHERS THEN
					GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
				END;
				IF state IS DISTINCT FROM (CASE WHEN kind = 'robot' OR actor_id_value IS NULL THEN '23514'::text END) THEN
					RAISE EXCEPTION 'actor % with id % at %: unexpected SQLSTATE %', kind, actor_id_value, at, state;
				END IF;
				IF state IS NULL AND NOT EXISTS (SELECT 1 FROM audit_logs WHERE id = event AND actor_kind = kind AND actor_id = actor_id_value) THEN
					RAISE EXCEPTION 'valid actor row missing';
				END IF;
			END LOOP;
		END LOOP;
	END LOOP;
	RAISE NOTICE 'audit-customer-actor: CHECK definitions, validation, inheritance and actor ids hold';
END
$suite$;

ROLLBACK;
