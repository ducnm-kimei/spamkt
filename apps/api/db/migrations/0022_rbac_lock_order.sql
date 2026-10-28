-- S1-08 follow-up #244 (0021 follow-up; docs/plan/erd.md §4 rbac_revisions "Thứ tự khóa";
-- CLAUDE.md invariants 1-3; tenant-data skill; owner decision 2a on #236). A custom migration
-- (drizzle-kit generate --custom): no schema change, only functions and triggers.
--
-- LOCK ORDER, ENFORCED: 0021 asked every RBAC-changing transaction to call lockRbacRevision(tx)
-- before its first RBAC statement; a forgotten call let two multi-statement RBAC transactions
-- deadlock (40P01). Here a BEFORE ... FOR EACH STATEMENT trigger rbac_revision_lock on every RBAC
-- source statement takes the caller tenant's rbac_revisions row FOR UPDATE (creating it when the
-- tenant has none) BEFORE the statement locks any row of its own, so concurrent RBAC transactions
-- of one tenant queue on that row first, whatever the application forgets:
--   role_permissions, user_branch_roles, branches  INSERT, UPDATE, DELETE (cascades included);
--   roles                                          UPDATE, DELETE (a role edit and a role delete
--                                                  lock the role row: S1-14);
--   users                                          UPDATE OF status (login stamps never lock).
-- It fires even for a statement that changes no row (a zero-row RBAC statement still serializes).
-- SECURITY INVOKER, search_path pinned, the caller's app.tenant_id only (never set_config): no
-- tenant context raises 42501 (fail closed, as the bump of 0021); a context naming no existing
-- tenant locks nothing (such a statement can change no row under RLS). Rows stay as 0021 left them.
--
-- WHAT IT DOES NOT COVER (lockRbacRevision stays, apps/api/src/modules/rbac/revision-lock.ts):
--   * locks taken before the first RBAC statement: a quota lock on subscriptions ... FOR UPDATE
--     (S1-12 branches, S1-13 users) still comes first, never after an RBAC statement;
--   * SELECT ... FOR UPDATE / FOR SHARE on RBAC rows, and read-then-write logic (LAST_OWNER and
--     "an active owner remains" checks of S1-09 / S1-13, the replace-the-set of S1-13, role edits
--     of S1-14 with the escalation check, provision_tenant of S1-16): the statement trigger runs
--     after the statement took its snapshot, so the statement waits correctly but does not see
--     what the transaction it waited for committed. Such transactions call lockRbacRevision(tx)
--     first (its own statement, so the following statements see a fresh snapshot);
--   * a DELETE of users (spa_app has none) cascading into user_branch_roles.
-- Rule 3 of 0021 (no FOR UPDATE / FOR SHARE on tenants in an RBAC transaction) is unchanged.
--
-- WHO WRITES RBAC ROWS (corrects 0021's header): the bump and this lock write rbac_revisions with
-- the caller's privileges, and spa_platform has none on rbac_revisions or rbac_revision_seq
-- (erd.md §2). So RBAC rows (branches, roles, grants, assignments, users' status) are written only
-- by spa_app through withTenant, or by a SECURITY DEFINER function owned by spa_migrator that sets
-- the new tenant's app.tenant_id itself (provision_tenant, S1-16), never under withPlatformTenant.
--
-- TRUNCATE: statement triggers on TRUNCATE see no rows, so a TRUNCATE could never advance the
-- right tenants. The no_truncate triggers of 0015 / 0016 refuse it, but their escape hatch allowed
-- disabling no_truncate; rbac_revision_truncate below refuses it again under its own name, and the
-- escape hatch of 0015 / 0016 never disables it: remove rows with DELETE under each tenant's
-- app.tenant_id instead (which advances that tenant).
--
-- USERS BUMP (#240): 0021's AFTER UPDATE statement trigger on users captured transition tables on
-- every users update, login stamps included. It becomes a row trigger AFTER UPDATE OF tenant_id,
-- id, status WHEN that projection changed (transition tables cannot take a column list), calling
-- rbac_revision_bump_row(): same checks and the same one draw as rbac_revision_bump(), once per
-- changed row (still at least once per changing statement).
--
-- Rollback (in one transaction): DROP TRIGGER "rbac_revision_lock" ON "role_permissions",
--   "user_branch_roles", "branches", "roles", "users"; DROP TRIGGER "rbac_revision_truncate" ON
--   "role_permissions", "user_branch_roles"; DROP TRIGGER "rbac_revision_update" ON "users"; DROP
--   FUNCTION "public"."rbac_revision_lock"(), "public"."rbac_revision_bump_row"(); recreate
--   0021's statement trigger "rbac_revision_update" ON "users".
CREATE FUNCTION "public"."rbac_revision_lock"() RETURNS trigger
	LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
	ctx text;
BEGIN
	IF TG_TABLE_SCHEMA <> 'public' THEN
		RAISE EXCEPTION 'rbac_revision_lock: unexpected table %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
			USING ERRCODE = '55000';
	END IF;
	ctx := pg_catalog.current_setting('app.tenant_id', true);
	IF coalesce(ctx, '') = '' THEN
		RAISE EXCEPTION 'rbac_revision_lock: RBAC statement without a tenant context' USING ERRCODE = '42501';
	END IF;
	PERFORM 1 FROM public.rbac_revisions WHERE tenant_id = ctx::uuid FOR UPDATE;
	IF NOT FOUND THEN
		-- First RBAC statement of this tenant: create the row (revision_forward draws its value). A
		-- concurrent creator makes this wait for it, then do nothing; the lock then waits on its row.
		INSERT INTO public.rbac_revisions (tenant_id)
			SELECT t.id FROM public.tenants AS t WHERE t.id = ctx::uuid
			ON CONFLICT (tenant_id) DO NOTHING;
		PERFORM 1 FROM public.rbac_revisions WHERE tenant_id = ctx::uuid FOR UPDATE;
	END IF;
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."rbac_revision_lock"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "rbac_revision_lock" BEFORE INSERT OR UPDATE OR DELETE ON "public"."role_permissions"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."rbac_revision_lock"();
--> statement-breakpoint
CREATE TRIGGER "rbac_revision_lock" BEFORE INSERT OR UPDATE OR DELETE ON "public"."user_branch_roles"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."rbac_revision_lock"();
--> statement-breakpoint
CREATE TRIGGER "rbac_revision_lock" BEFORE INSERT OR UPDATE OR DELETE ON "public"."branches"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."rbac_revision_lock"();
--> statement-breakpoint
CREATE TRIGGER "rbac_revision_lock" BEFORE UPDATE OR DELETE ON "public"."roles"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."rbac_revision_lock"();
--> statement-breakpoint
CREATE TRIGGER "rbac_revision_lock" BEFORE UPDATE OF "status" ON "public"."users"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."rbac_revision_lock"();
--> statement-breakpoint
CREATE TRIGGER "rbac_revision_truncate" BEFORE TRUNCATE ON "public"."role_permissions"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TRIGGER "rbac_revision_truncate" BEFORE TRUNCATE ON "public"."user_branch_roles"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
-- The users bump per changed row (header, USERS BUMP): the caller's tenant only, one draw.
CREATE FUNCTION "public"."rbac_revision_bump_row"() RETURNS trigger
	LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
	ctx text;
BEGIN
	IF TG_TABLE_SCHEMA <> 'public' OR TG_LEVEL <> 'ROW' OR TG_OP <> 'UPDATE' THEN
		RAISE EXCEPTION 'rbac_revision_bump_row: unexpected use on %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
			USING ERRCODE = '55000';
	END IF;
	ctx := pg_catalog.current_setting('app.tenant_id', true);
	IF coalesce(ctx, '') = '' THEN
		RAISE EXCEPTION 'rbac_revision_bump: RBAC change without a tenant context' USING ERRCODE = '42501';
	END IF;
	IF OLD.tenant_id <> ctx::uuid OR NEW.tenant_id <> ctx::uuid THEN
		RAISE EXCEPTION 'rbac_revision_bump: RBAC change outside the tenant context' USING ERRCODE = '42501';
	END IF;
	UPDATE public.rbac_revisions SET updated_at = pg_catalog.now() WHERE tenant_id = ctx::uuid;
	IF NOT FOUND THEN
		INSERT INTO public.rbac_revisions AS r (tenant_id) VALUES (ctx::uuid)
			ON CONFLICT (tenant_id) DO UPDATE SET updated_at = pg_catalog.now();
	END IF;
	RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."rbac_revision_bump_row"() FROM PUBLIC;
--> statement-breakpoint
DROP TRIGGER "rbac_revision_update" ON "public"."users";
--> statement-breakpoint
CREATE TRIGGER "rbac_revision_update" AFTER UPDATE OF "tenant_id", "id", "status" ON "public"."users"
	FOR EACH ROW
	WHEN ((OLD.tenant_id, OLD.id, OLD.status) IS DISTINCT FROM (NEW.tenant_id, NEW.id, NEW.status))
	EXECUTE FUNCTION "public"."rbac_revision_bump_row"();
