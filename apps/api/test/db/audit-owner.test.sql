-- S0-07a owner-side suite (CLAUDE.md invariant 8): the append-only triggers of audit_logs stop the
-- table owner spa_migrator too, through the parent and through a partition, with tenant context and
-- visible rows (so a zero-row statement cannot pass for a blocked one). Run by `make test` (make
-- test-sql) with psql as spa_migrator in the Compose migrate service, the only container holding
-- that credential. Everything happens in one transaction that is always rolled back: on success by
-- the final ROLLBACK, on the first failed assertion by psql stopping (ON_ERROR_STOP) and closing the
-- connection. Nothing is committed.
\set ON_ERROR_STOP 1
\set VERBOSITY terse
BEGIN;

DO $suite$
DECLARE
	tenant uuid := gen_random_uuid();
	event uuid := gen_random_uuid();
	part text := 'audit_logs_' || to_char(now() AT TIME ZONE 'UTC', '"y"YYYY"m"MM');
	n int;
	attempt text;
	state text;
	message text;
BEGIN
	IF current_user <> 'spa_migrator' THEN
		RAISE EXCEPTION 'audit-owner suite must run as spa_migrator, not %', current_user;
	END IF;
	PERFORM set_config('app.tenant_id', tenant::text, true);
	INSERT INTO tenants (id, tenant_id, name) VALUES (tenant, tenant, 'Owner suite');
	INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
		VALUES (event, tenant, 'role.updated', 1, '{}');
	INSERT INTO audit_logs (id, tenant_id, outbox_event_id, actor_kind, action, object_type)
		VALUES (gen_random_uuid(), tenant, event, 'system', 'role.updated', 'role');
	EXECUTE format('SELECT count(*) FROM public.%I', part) INTO n;
	IF n <> 1 OR (SELECT count(*) FROM audit_logs) <> 1 THEN
		RAISE EXCEPTION 'fixture row not visible through % and the parent', part;
	END IF;

	FOREACH attempt IN ARRAY ARRAY[
		'UPDATE public.audit_logs SET action = ''role.deleted''',
		'UPDATE public.audit_logs SET action = action', -- no-op update
		'DELETE FROM public.audit_logs',
		format('UPDATE public.%I SET action = ''role.deleted''', part),
		format('UPDATE public.%I SET action = action', part),
		format('DELETE FROM public.%I', part),
		'TRUNCATE public.audit_logs',
		format('TRUNCATE public.%I', part)
	] LOOP
		state := NULL;
		BEGIN
			EXECUTE attempt;
		EXCEPTION WHEN OTHERS THEN
			GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE, message = MESSAGE_TEXT;
		END;
		IF state IS DISTINCT FROM '42501' OR message IS DISTINCT FROM 'audit_logs is append-only' THEN
			RAISE EXCEPTION 'owner statement "%" was not blocked by the append-only trigger (%: %)',
				attempt, coalesce(state, 'succeeded'), message;
		END IF;
	END LOOP;

	-- An outbox event cannot be deleted while its audit row references it (NO ACTION).
	state := NULL;
	BEGIN
		DELETE FROM outbox_events WHERE id = event;
	EXCEPTION WHEN OTHERS THEN
		GET STACKED DIAGNOSTICS state = RETURNED_SQLSTATE;
	END;
	IF state IS DISTINCT FROM '23503' THEN
		RAISE EXCEPTION 'deleting a referenced outbox event: expected 23503, got %', coalesce(state, 'success');
	END IF;

	IF (SELECT count(*) FROM audit_logs WHERE action = 'role.updated') <> 1 THEN
		RAISE EXCEPTION 'the audit row changed';
	END IF;
	RAISE NOTICE 'audit-owner: append-only holds for spa_migrator on audit_logs and %', part;
END
$suite$;

ROLLBACK;
