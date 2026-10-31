-- S1-16c (docs/plan/erd.md §2 and §4; CLAUDE.md invariants 1 (exception 3) and 8; Q-14 (a), Q-17 (a);
-- tenant-data skill). A custom migration (drizzle-kit generate --custom): no table or column
-- changes, so the snapshot is unchanged apart from its id. Adds the 'platform' audit actor and ONE
-- narrow SECURITY DEFINER function, the only way spa_platform writes audit_logs / outbox_events:
--   public.platform_record_tenant_audit(tenant, admin, action, object, before, after, ip, request)
--   - owner spa_migrator (not a superuser, NOBYPASSRLS; FORCE RLS still applies to it), SET
--     search_path = pg_catalog, pg_temp, every object schema-qualified; EXECUTE for spa_platform
--     alone (PUBLIC revoked; spa_app and spa_relay hold nothing).
--   - writes, in the CALLER's transaction, exactly three rows: the outbox event `audit.<action>`,
--     its audit_logs row (actor_kind 'platform', actor_id = the admin) and the platform_audit_logs
--     row (same id), so tenant audit, outbox event and platform audit commit or roll back together.
--   - closed catalogue: 7 actions, each with its object type and exact before/after key sets; a
--     value is a uuid, a non-negative count below 10^9 or an active|suspended status, never text.
--     Anything else (unknown action, extra/missing/mistyped key, text, token, JSON null) fails 22023
--     with a fixed message. The tenant must exist (P0002) and the admin must exist and be active.
--   - never sets app.tenant_id: the caller must already be inside withPlatformTenant(<that tenant>),
--     so the context equals the tenant argument or the call fails 42501 (a forged or missing
--     context cannot redirect the rows); FORCE RLS then confines the owner's inserts to that tenant.
--     It touches no other table (tenants and platform_admins are only read).
-- audit_logs_platform_actor (trigger) lets only the owner role insert actor_kind 'platform', so a
-- tenant user (spa_app) cannot forge a platform actor in their own audit trail.
--
-- Rollback (as spa_migrator, one transaction): DROP FUNCTION public.platform_record_tenant_audit(
--   uuid, uuid, text, uuid, jsonb, jsonb, inet, uuid); DROP FUNCTION public.platform_audit_shape_ok(
--   jsonb, jsonb); DROP TRIGGER audit_logs_platform_actor ON audit_logs; DROP FUNCTION
--   public.audit_logs_platform_actor(); then re-add audit_logs_actor_kind as in 0004 and drop
--   audit_logs_platform_has_actor_id (only valid while no 'platform' row exists).
ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_actor_kind";--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_kind" CHECK (actor_kind IN ('user', 'system', 'gateway', 'anonymous', 'platform')) NOT VALID;--> statement-breakpoint
ALTER TABLE "audit_logs" VALIDATE CONSTRAINT "audit_logs_actor_kind";--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_platform_has_actor_id" CHECK (actor_kind <> 'platform' OR actor_id IS NOT NULL) NOT VALID;--> statement-breakpoint
ALTER TABLE "audit_logs" VALIDATE CONSTRAINT "audit_logs_platform_has_actor_id";--> statement-breakpoint
-- ===== Hand-written below.
CREATE FUNCTION public.audit_logs_platform_actor() RETURNS trigger
	LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
	IF NEW.actor_kind OPERATOR(pg_catalog.=) 'platform' AND current_user OPERATOR(pg_catalog.<>) 'spa_migrator' THEN
		RAISE EXCEPTION 'audit_logs: the platform actor is written by the approved function only' USING ERRCODE = '42501';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.audit_logs_platform_actor() FROM PUBLIC;
--> statement-breakpoint
-- A row trigger on the partitioned parent is cloned to every partition, existing and future.
CREATE TRIGGER "audit_logs_platform_actor" BEFORE INSERT ON "audit_logs"
	FOR EACH ROW EXECUTE FUNCTION public.audit_logs_platform_actor();
--> statement-breakpoint
-- Private helper (no grant to anyone: only the definer below calls it, as the owner): does `doc`
-- have exactly the keys of `shape`, each with a value of the kind named by the shape?
-- A NULL shape means the document must be absent (SQL NULL; a JSON null is refused).
CREATE FUNCTION public.platform_audit_shape_ok(doc jsonb, shape jsonb) RETURNS boolean
	LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
	SELECT CASE
		WHEN $2 IS NULL OR $2 = 'null'::jsonb THEN $1 IS NULL
		WHEN $1 IS NULL OR jsonb_typeof($1) <> 'object' THEN false
		ELSE (SELECT count(*) FROM jsonb_object_keys($1)) = (SELECT count(*) FROM jsonb_object_keys($2))
			AND NOT EXISTS (
				SELECT 1 FROM jsonb_each($2) AS s(k, kind)
				WHERE NOT coalesce(CASE s.kind #>> '{}'
					WHEN 'uuid' THEN jsonb_typeof($1 -> s.k) = 'string'
						AND ($1 ->> s.k) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
					WHEN 'count' THEN jsonb_typeof($1 -> s.k) = 'number' AND ($1 ->> s.k) ~ '^(0|[1-9][0-9]{0,8})$'
					WHEN 'status' THEN jsonb_typeof($1 -> s.k) = 'string' AND ($1 ->> s.k) IN ('active', 'suspended')
					ELSE false END, false))
		END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.platform_audit_shape_ok(jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.platform_record_tenant_audit(
	p_tenant_id uuid, p_admin_id uuid, p_action text, p_object_id uuid,
	p_before jsonb, p_after jsonb, p_ip inet, p_request_id uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
	catalogue constant jsonb := '{
		"platform.tenant.created": {"object": "tenant", "before": null,
			"after": {"planId": "uuid", "branchQuota": "count", "userQuota": "count"}},
		"platform.tenant.suspended": {"object": "tenant", "before": {"status": "status"}, "after": {"status": "status"}},
		"platform.tenant.reactivated": {"object": "tenant", "before": {"status": "status"}, "after": {"status": "status"}},
		"platform.tenant.domain_added": {"object": "tenant_domain", "before": null, "after": null},
		"platform.tenant.domain_removed": {"object": "tenant_domain", "before": null, "after": null},
		"platform.tenant.subscription_changed": {"object": "subscription",
			"before": {"planId": "uuid", "branchQuota": "count", "userQuota": "count"},
			"after": {"planId": "uuid", "branchQuota": "count", "userQuota": "count"}},
		"platform.tenant.owner_link_issued": {"object": "user", "before": null, "after": null}
	}';
	rule jsonb := catalogue -> p_action;
	otype text := rule ->> 'object';
	oid uuid := CASE WHEN otype = 'tenant' THEN p_tenant_id ELSE p_object_id END;
	event uuid := encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
		PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
		FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid;
BEGIN
	IF p_tenant_id IS NULL OR p_admin_id IS NULL OR p_action IS NULL THEN
		RAISE EXCEPTION 'platform_record_tenant_audit: tenant, admin and action are required' USING ERRCODE = '22004';
	END IF;
	IF rule IS NULL OR oid IS NULL OR (otype = 'tenant' AND p_object_id IS NOT NULL)
	   OR NOT public.platform_audit_shape_ok(p_before, rule -> 'before')
	   OR NOT public.platform_audit_shape_ok(p_after, rule -> 'after') THEN
		RAISE EXCEPTION 'platform_record_tenant_audit: event outside the closed catalogue' USING ERRCODE = '22023';
	END IF;
	IF NOT EXISTS (SELECT 1 FROM public.platform_admins AS a WHERE a.id = p_admin_id AND a.status = 'active') THEN
		RAISE EXCEPTION 'platform_record_tenant_audit: unknown or inactive admin' USING ERRCODE = 'P0002';
	END IF;
	-- The caller's tenant context must be the target (withPlatformTenant): no set_config here.
	IF current_setting('app.tenant_id', true) IS DISTINCT FROM p_tenant_id::text THEN
		RAISE EXCEPTION 'platform_record_tenant_audit: the tenant context is not the target tenant' USING ERRCODE = '42501';
	END IF;
	IF NOT EXISTS (SELECT 1 FROM public.tenants AS t WHERE t.id = p_tenant_id) THEN
		RAISE EXCEPTION 'platform_record_tenant_audit: unknown tenant' USING ERRCODE = 'P0002';
	END IF;
	INSERT INTO public.outbox_events (id, tenant_id, event_type, payload_version, payload)
	VALUES (event, p_tenant_id, 'audit.' || p_action, 1, jsonb_build_object(
		'action', p_action, 'actor', jsonb_build_object('kind', 'platform', 'id', p_admin_id),
		'object', jsonb_build_object('type', otype, 'id', oid),
		'before', coalesce(p_before, 'null'::jsonb), 'after', coalesce(p_after, 'null'::jsonb)));
	INSERT INTO public.audit_logs (id, tenant_id, outbox_event_id, actor_kind, actor_id, action,
		object_type, object_id, before, after, ip, request_id)
	VALUES (event, p_tenant_id, event, 'platform', p_admin_id, p_action, otype, oid,
		p_before, p_after, p_ip, p_request_id);
	INSERT INTO public.platform_audit_logs (id, admin_id, action, target_tenant_id, before, after, ip, request_id)
	VALUES (event, p_admin_id, p_action, p_tenant_id, p_before, p_after, p_ip, p_request_id);
	RETURN event;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.platform_record_tenant_audit(uuid, uuid, text, uuid, jsonb, jsonb, inet, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.platform_record_tenant_audit(uuid, uuid, text, uuid, jsonb, jsonb, inet, uuid) TO spa_platform;
