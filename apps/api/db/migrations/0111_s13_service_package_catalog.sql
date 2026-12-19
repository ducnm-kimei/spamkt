-- S13-08a (erd.md §18; CLAUDE.md invariants 1 and 8; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot (no Drizzle schema), only a journal entry.
-- (a) The service package catalogue: service_packages (template, archived rows are frozen),
--     service_package_items (1-5 service lines), portal_packages (publication, clone of
--     portal_services) and service_package_imports (xlsx import state, clone of customer_imports
--     without branch_ids and the one-running index). FORCE RLS, column grants for spa_app only;
--     spa_gateway, spa_platform and spa_relay get nothing. No DELETE on packages and imports.
-- (b) Guards (SECURITY INVOKER, fixed search_path, errors 23514 with the constraint name = message):
--     archived_guard (BEFORE UPDATE on packages) refuses any change of an archived package except
--     a restore (status active, archived_at NULL, content columns unchanged); items_guard (BEFORE
--     INSERT/UPDATE/DELETE on lines) locks the package row FOR UPDATE, refuses lines of an archived
--     package, and on INSERT refuses a service that is not active (locked FOR SHARE) and a sixth line.
-- (c) 0108 debt: FK customer_packages.catalog_package_id -> service_packages and its partial index.
--     The owner's SELECT is revoked around the FK so validation does not join the FORCE RLS table
--     without a tenant (as 0107 and 0108). Existing rows hold NULL (no catalogue before this).
-- Safe in the migrator's single transaction: new empty tables, one FK and one empty partial index on
-- customer_packages; no enum value.
-- Rollback (spa_migrator, one transaction): DROP INDEX customer_packages_catalog_idx; ALTER TABLE
-- customer_packages DROP CONSTRAINT customer_packages_catalog_package_fk; DROP TABLE
-- service_package_imports, portal_packages, service_package_items, service_packages; DROP FUNCTION
-- public.service_package_items_guard(), public.service_package_archived_guard().
CREATE TABLE "service_packages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"image_key" text,
	"reference_price_vnd" bigint,
	"status" text DEFAULT 'active' NOT NULL,
	"archived_at" timestamp with time zone,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_packages_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "service_packages_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "service_packages_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "service_packages_name_text" CHECK (char_length("name") BETWEEN 1 AND 120 AND "name" = btrim("name")),
	CONSTRAINT "service_packages_description_length" CHECK (char_length("description") <= 1000),
	CONSTRAINT "service_packages_image_key_format" CHECK ("image_key" ~ ('^tenants/' || "tenant_id"::text || '/portal/[0-9a-f-]{36}\.(png|jpg|webp)$')),
	CONSTRAINT "service_packages_price_nonneg" CHECK ("reference_price_vnd" >= 0),
	CONSTRAINT "service_packages_status" CHECK ("status" IN ('active', 'archived')),
	CONSTRAINT "service_packages_archived_pair" CHECK (("status" = 'archived') = ("archived_at" IS NOT NULL)),
	CONSTRAINT "service_packages_version_positive" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "service_package_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"package_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"sessions_included" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_package_items_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "service_package_items_service_key" UNIQUE ("tenant_id", "package_id", "service_id"),
	CONSTRAINT "service_package_items_package_fk" FOREIGN KEY ("tenant_id", "package_id") REFERENCES "public"."service_packages" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "service_package_items_service_fk" FOREIGN KEY ("tenant_id", "service_id") REFERENCES "public"."services" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "service_package_items_sessions_range" CHECK ("sessions_included" BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "portal_packages" (
	"tenant_id" uuid NOT NULL,
	"package_id" uuid NOT NULL,
	"published" boolean DEFAULT false NOT NULL,
	"public_description" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "portal_packages_pkey" PRIMARY KEY ("tenant_id", "package_id"),
	CONSTRAINT "portal_packages_package_fk" FOREIGN KEY ("tenant_id", "package_id") REFERENCES "public"."service_packages" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "portal_packages_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "portal_packages_public_description_length" CHECK (char_length("public_description") <= 1000),
	CONSTRAINT "portal_packages_version_positive" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "service_package_imports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"status" text DEFAULT 'previewed' NOT NULL,
	"file_key" text NOT NULL,
	"file_bytes" integer NOT NULL,
	"row_count" integer NOT NULL,
	"preview_valid" integer NOT NULL,
	"preview_duplicate" integer NOT NULL,
	"preview_invalid" integer NOT NULL,
	"processed_rows" integer DEFAULT 0 NOT NULL,
	"created_count" integer DEFAULT 0 NOT NULL,
	"updated_count" integer DEFAULT 0 NOT NULL,
	"invalid_count" integer DEFAULT 0 NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"failure_code" text,
	"file_expires_at" timestamp with time zone NOT NULL,
	"file_deleted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_package_imports_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "service_package_imports_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "service_package_imports_confirmed_by_fk" FOREIGN KEY ("tenant_id", "confirmed_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "service_package_imports_confirmed_pair" CHECK (("confirmed_by" IS NULL) = ("confirmed_at" IS NULL)),
	CONSTRAINT "service_package_imports_confirmed_by_creator" CHECK ("confirmed_by" IS NULL OR "confirmed_by" = "created_by"),
	CONSTRAINT "service_package_imports_status" CHECK ("status" IN ('previewed', 'running', 'completed', 'failed', 'expired')),
	CONSTRAINT "service_package_imports_confirmed_state" CHECK (("status" IN ('running', 'completed', 'failed')) = ("confirmed_by" IS NOT NULL)),
	CONSTRAINT "service_package_imports_file_key_format" CHECK ("file_key" ~ ('^tenants/' || "tenant_id"::text || '/package-imports/[0-9a-f-]{36}\.xlsx$')),
	CONSTRAINT "service_package_imports_file_bytes" CHECK ("file_bytes" BETWEEN 1 AND 5242880),
	CONSTRAINT "service_package_imports_row_count" CHECK ("row_count" BETWEEN 0 AND 5000),
	CONSTRAINT "service_package_imports_preview_counts" CHECK ("preview_valid" >= 0 AND "preview_duplicate" >= 0 AND "preview_invalid" >= 0),
	CONSTRAINT "service_package_imports_progress_counts" CHECK ("processed_rows" >= 0 AND "created_count" >= 0 AND "updated_count" >= 0 AND "invalid_count" >= 0),
	CONSTRAINT "service_package_imports_errors" CHECK (jsonb_typeof("errors") = 'array' AND octet_length("errors"::text) <= 262144),
	CONSTRAINT "service_package_imports_failure_code_format" CHECK ("failure_code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "service_package_imports_failure_code_state" CHECK (("status" = 'failed') = ("failure_code" IS NOT NULL)),
	CONSTRAINT "service_package_imports_completed_at" CHECK (("status" IN ('completed', 'failed')) = ("completed_at" IS NOT NULL)),
	CONSTRAINT "service_package_imports_file_expiry" CHECK ("file_expires_at" > "created_at" AND "file_expires_at" <= "created_at" + interval '168 hours'),
	CONSTRAINT "service_package_imports_file_deleted_state" CHECK ("file_deleted_at" IS NULL OR "status" IN ('completed', 'failed', 'expired')),
	CONSTRAINT "service_package_imports_expired_deleted" CHECK ("status" <> 'expired' OR "file_deleted_at" IS NOT NULL),
	CONSTRAINT "service_package_imports_version" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "service_packages_name_key" ON "service_packages" USING btree ("tenant_id", lower("name")) WHERE "status" = 'active';
--> statement-breakpoint
CREATE INDEX "service_packages_status_idx" ON "service_packages" USING btree ("tenant_id", "status", "sort_order");
--> statement-breakpoint
CREATE INDEX "service_package_items_service_idx" ON "service_package_items" USING btree ("tenant_id", "service_id");
--> statement-breakpoint
CREATE INDEX "service_package_imports_created_idx" ON "service_package_imports" USING btree ("tenant_id", "created_at");
--> statement-breakpoint
CREATE INDEX "service_package_imports_creator_idx" ON "service_package_imports" USING btree ("tenant_id", "created_by", "created_at");
--> statement-breakpoint
ALTER TABLE "service_packages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "service_packages" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "service_packages" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "service_packages" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "service_packages" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "name", "description", "reference_price_vnd", "sort_order", "created_by", "updated_by") ON TABLE "service_packages" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("name", "description", "image_key", "reference_price_vnd", "status", "archived_at", "sort_order", "version", "updated_by", "updated_at") ON TABLE "service_packages" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."service_packages" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
ALTER TABLE "service_package_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "service_package_items" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "service_package_items" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "service_package_items" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT, DELETE ON TABLE "service_package_items" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "package_id", "service_id", "sessions_included") ON TABLE "service_package_items" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("sessions_included", "updated_at") ON TABLE "service_package_items" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."service_package_items" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
ALTER TABLE "portal_packages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal_packages" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "portal_packages" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "portal_packages" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "portal_packages" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("published", "public_description", "sort_order", "version", "updated_by", "updated_at") ON TABLE "portal_packages" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."portal_packages" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
ALTER TABLE "service_package_imports" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "service_package_imports" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "service_package_imports" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "service_package_imports" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "service_package_imports" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "created_by", "file_key", "file_bytes", "row_count", "preview_valid", "preview_duplicate", "preview_invalid", "errors", "file_expires_at") ON TABLE "service_package_imports" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("confirmed_by", "confirmed_at", "status", "processed_rows", "created_count", "updated_count", "invalid_count", "errors", "failure_code", "file_deleted_at", "completed_at", "version", "updated_at") ON TABLE "service_package_imports" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."service_package_imports" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE FUNCTION public.service_package_archived_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
BEGIN
	IF OLD.status = 'archived' AND NOT (
		NEW.status = 'active' AND NEW.archived_at IS NULL
		AND NEW.name IS NOT DISTINCT FROM OLD.name
		AND NEW.description IS NOT DISTINCT FROM OLD.description
		AND NEW.image_key IS NOT DISTINCT FROM OLD.image_key
		AND NEW.reference_price_vnd IS NOT DISTINCT FROM OLD.reference_price_vnd
		AND NEW.sort_order IS NOT DISTINCT FROM OLD.sort_order
	) THEN
		RAISE EXCEPTION 'service_package_archived' USING ERRCODE = '23514', CONSTRAINT = 'service_package_archived';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.service_package_archived_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "archived_guard" BEFORE UPDATE ON "public"."service_packages" FOR EACH ROW EXECUTE FUNCTION public.service_package_archived_guard();
--> statement-breakpoint
-- A missing package or service is left to the foreign keys.
CREATE FUNCTION public.service_package_items_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
	target_tenant uuid;
	target_package uuid;
	package_status text;
	service_status text;
BEGIN
	IF TG_OP = 'DELETE' THEN
		target_tenant := OLD.tenant_id;
		target_package := OLD.package_id;
	ELSE
		target_tenant := NEW.tenant_id;
		target_package := NEW.package_id;
	END IF;
	SELECT p.status INTO package_status FROM public.service_packages AS p
		WHERE p.tenant_id = target_tenant AND p.id = target_package FOR UPDATE;
	IF NOT FOUND THEN
		IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
		RETURN NEW;
	END IF;
	IF package_status = 'archived' THEN
		RAISE EXCEPTION 'service_package_archived' USING ERRCODE = '23514', CONSTRAINT = 'service_package_archived';
	END IF;
	IF TG_OP = 'INSERT' THEN
		SELECT s.status INTO service_status FROM public.services AS s
			WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.service_id FOR SHARE;
		IF FOUND AND service_status <> 'active' THEN
			RAISE EXCEPTION 'service_package_item_service_inactive' USING ERRCODE = '23514', CONSTRAINT = 'service_package_item_service_inactive';
		END IF;
		IF (SELECT count(*) FROM public.service_package_items AS i
			WHERE i.tenant_id = NEW.tenant_id AND i.package_id = NEW.package_id) >= 5 THEN
			RAISE EXCEPTION 'service_package_items_cap' USING ERRCODE = '23514', CONSTRAINT = 'service_package_items_cap';
		END IF;
	END IF;
	IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.service_package_items_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "items_guard" BEFORE INSERT OR UPDATE OR DELETE ON "public"."service_package_items" FOR EACH ROW EXECUTE FUNCTION public.service_package_items_guard();
--> statement-breakpoint
REVOKE SELECT ON TABLE "customer_packages" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "customer_packages" ADD CONSTRAINT "customer_packages_catalog_package_fk" FOREIGN KEY ("tenant_id", "catalog_package_id") REFERENCES "public"."service_packages" ("tenant_id", "id") ON DELETE RESTRICT;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_packages" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "customer_packages_catalog_idx" ON "customer_packages" USING btree ("tenant_id", "catalog_package_id") WHERE "catalog_package_id" IS NOT NULL;
