-- S1-08 follow-up #244 (0021 follow-up; docs/plan/erd.md §4 rbac_revisions "Thứ tự khóa";
-- CLAUDE.md invariants 1-3; tenant-data skill; owner decision 2a on #236). A custom migration
-- (drizzle-kit generate --custom): no schema change, only functions and triggers.
--
-- ONE LOCK, ONE FUNCTION: rbac_revision_lock_current() locks the caller tenant's rbac_revisions
-- row FOR UPDATE (creating it when the tenant has none) and returns its revision. It is the only
-- lock-or-create path: the statement triggers below, lockRbacRevision(tx) (revision-lock.ts, which
-- only SELECTs it) and provision_tenant (S1-16) all call it. SECURITY INVOKER, search_path pinned,
-- the caller's app.tenant_id only (never set_config). Fails closed: app.tenant_id never defined
-- 42704, empty 42501, not a uuid 22P02, the tenant row not visible to the caller or no row locked
-- 42501 (never "lock nothing"). spa_app gets EXECUTE (it already holds what the body needs: SELECT, INSERT
-- (tenant_id), UPDATE (updated_at) on rbac_revisions, sequence USAGE, SELECT on tenants).
--
-- LOCK ORDER, ENFORCED: 0021 asked every RBAC-changing transaction to call lockRbacRevision(tx)
-- before its first RBAC statement; a forgotten call let two RBAC transactions deadlock (40P01). A
-- BEFORE ... FOR EACH STATEMENT trigger rbac_revision_lock now takes the row BEFORE the statement
-- locks any row of its own (including unique-index waits on another transaction's new row):
--   role_permissions, user_branch_roles  INSERT, UPDATE, DELETE (cascades included);
--   roles                                INSERT, UPDATE, DELETE (unique (tenant_id, lower(name)));
--   branches                             INSERT, DELETE, UPDATE OF tenant_id, id, status, name
--                                        (name: unique (tenant_id, lower(name)) of active
--                                        branches; other settings edits stay off the RBAC mutex);
--   users                                INSERT (unique email / phone), UPDATE OF every column
--                                        except last_login_at and updated_at: the login stamp
--                                        (SET last_login_at, updated_at) never takes the lock;
--                                        a test pins this list against the table's columns.
-- An update listing none of those columns (branches: settings; users: login stamp) is not ordered
-- and must not run inside an RBAC transaction before its first RBAC statement. The lock fires even
-- for a statement that changes no row. The bump triggers of 0021 still advance the revision.
--
-- WHAT IT DOES NOT COVER (lockRbacRevision stays required):
--   * a quota lock on subscriptions ... FOR UPDATE (S1-12 branches, S1-13 users) comes first,
--     before the first RBAC statement;
--   * SELECT ... FOR UPDATE / FOR SHARE on RBAC rows, and read-then-write logic (LAST_OWNER and
--     "an active owner remains" checks of S1-09 / S1-13, the replace-the-set of S1-13, role edits
--     of S1-14 with the escalation check, provision_tenant of S1-16): the statement trigger runs
--     after its statement took its snapshot, so it waits correctly but does not see what the
--     transaction it waited for committed. Such transactions call lockRbacRevision(tx) first (its
--     own statement, so the following statements see a fresh snapshot);
--   * a DELETE of users (spa_app has none) cascading into user_branch_roles.
-- Rule 3 of 0021 (no FOR UPDATE / FOR SHARE on tenants in an RBAC transaction) is unchanged.
--
-- WHO WRITES RBAC ROWS (corrects 0021's header): the bump and the lock run with the caller's
-- privileges, and spa_platform has none on rbac_revisions, rbac_revision_seq or these functions
-- (erd.md §2). So RBAC rows are written only by spa_app through withTenant, or by a SECURITY
-- DEFINER function owned by spa_migrator that sets the new tenant's app.tenant_id itself
-- (provision_tenant, S1-16), never under withPlatformTenant.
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
-- rbac_revision_bump_row(): same checks and one draw as rbac_revision_bump(), once per changed row
-- (still at least once per changing statement; the cost of many-row updates: follow-up #240).
--
-- Rollback (in one transaction): DROP TRIGGER "rbac_revision_lock" ON "role_permissions",
--   "user_branch_roles", "branches", "roles", "users"; DROP TRIGGER "rbac_revision_truncate" ON
--   "role_permissions", "user_branch_roles"; DROP TRIGGER "rbac_revision_update" ON "users"; DROP
--   FUNCTION "public"."rbac_revision_lock"(), "public"."rbac_revision_lock_current"(),
--   "public"."rbac_revision_bump_row"(); recreate 0021's statement trigger "rbac_revision_update"
--   ON "users"; lockRbacRevision must then be reverted with this migration.
CREATE FUNCTION "public"."rbac_revision_lock_current"() RETURNS bigint
	LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
	ctx text := pg_catalog.current_setting('app.tenant_id');
	rev bigint;
BEGIN
	IF ctx = '' THEN
		RAISE EXCEPTION 'rbac_revision_lock_current: no tenant context' USING ERRCODE = '42501';
	END IF;
	SELECT r.revision INTO rev FROM public.rbac_revisions AS r WHERE r.tenant_id = ctx::uuid FOR UPDATE;
	IF NOT FOUND THEN
		IF NOT EXISTS (SELECT 1 FROM public.tenants AS t WHERE t.id = ctx::uuid) THEN
			RAISE EXCEPTION 'rbac_revision_lock_current: tenant not visible' USING ERRCODE = '42501';
		END IF;
		-- First lock of this tenant: create the row (revision_forward draws its value). A concurrent
		-- creator makes this wait for it, then do nothing; the lock then waits on its row.
		INSERT INTO public.rbac_revisions (tenant_id) VALUES (ctx::uuid) ON CONFLICT (tenant_id) DO NOTHING;
		SELECT r.revision INTO rev FROM public.rbac_revisions AS r WHERE r.tenant_id = ctx::uuid FOR UPDATE;
		IF rev IS NULL THEN
			-- Never "locked nothing" (e.g. ON CONFLICT met a row this snapshot cannot see).
			RAISE EXCEPTION 'rbac_revision_lock_current: revision row not locked' USING ERRCODE = '42501';
		END IF;
	END IF;
	RETURN rev;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."rbac_revision_lock_current"() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "public"."rbac_revision_lock_current"() TO spa_app;
--> statement-breakpoint
CREATE FUNCTION "public"."rbac_revision_lock"() RETURNS trigger
	LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
	IF TG_TABLE_SCHEMA <> 'public' OR TG_LEVEL <> 'STATEMENT' OR TG_WHEN <> 'BEFORE' THEN
		RAISE EXCEPTION 'rbac_revision_lock: unexpected use on %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
			USING ERRCODE = '55000';
	END IF;
	PERFORM public.rbac_revision_lock_current();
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
CREATE TRIGGER "rbac_revision_lock" BEFORE INSERT OR UPDATE OR DELETE ON "public"."roles"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."rbac_revision_lock"();
--> statement-breakpoint
CREATE TRIGGER "rbac_revision_lock"
	BEFORE INSERT OR DELETE OR UPDATE OF "tenant_id", "id", "status", "name" ON "public"."branches"
	FOR EACH STATEMENT EXECUTE FUNCTION "public"."rbac_revision_lock"();
--> statement-breakpoint
CREATE TRIGGER "rbac_revision_lock"
	BEFORE INSERT OR UPDATE OF "id", "tenant_id", "full_name", "phone_e164", "email", "status",
		"disabled_at", "created_at" ON "public"."users"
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
		RAISE EXCEPTION 'rbac_revision_bump_row: RBAC change without a tenant context' USING ERRCODE = '42501';
	END IF;
	IF OLD.tenant_id <> ctx::uuid OR NEW.tenant_id <> ctx::uuid THEN
		RAISE EXCEPTION 'rbac_revision_bump_row: RBAC change outside the tenant context' USING ERRCODE = '42501';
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
