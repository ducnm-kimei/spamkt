-- S31-03 (Q-101, V9; erd.md §18; CLAUDE.md invariant 1; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot (the four package tables have no Drizzle schema), only a journal
-- entry. A package is 'sessions' or 'time' and may carry valid_days (copied to the customer package at
-- sale). A 'time' package has no session cap: its lines store sessions_included NULL, and it always
-- has a validity period. kind is set on INSERT only; spa_app may UPDATE valid_days of the catalogue
-- package, never of a customer package. RLS and policy of 0108 and 0111 are unchanged, and
-- customer_package_usage_guard stays as is (used >= NULL never raises).
-- Safe in the migrator's single transaction: constant DEFAULT (no rewrite), nullable column without
-- default, CHECKs every existing row passes (all 'sessions', valid_days NULL), no enum, FK or backfill.
-- Rollback (spa_migrator, one transaction), only while no 'time' row exists: restore
-- customer_package_items_guard() of 0108 and service_package_items_guard() and
-- service_package_archived_guard() of 0111; ALTER TABLE customer_package_items and
-- service_package_items ALTER COLUMN sessions_included SET NOT NULL; ALTER TABLE service_packages and
-- customer_packages DROP COLUMN kind, DROP COLUMN valid_days (drops their CHECKs and grants).
ALTER TABLE "service_packages" ADD COLUMN "kind" text NOT NULL DEFAULT 'sessions';
--> statement-breakpoint
ALTER TABLE "service_packages" ADD COLUMN "valid_days" integer;
--> statement-breakpoint
ALTER TABLE "customer_packages" ADD COLUMN "kind" text NOT NULL DEFAULT 'sessions';
--> statement-breakpoint
ALTER TABLE "customer_packages" ADD COLUMN "valid_days" integer;
--> statement-breakpoint
ALTER TABLE "service_packages" ADD CONSTRAINT "service_packages_kind" CHECK ("kind" IN ('sessions', 'time'));
--> statement-breakpoint
ALTER TABLE "service_packages" ADD CONSTRAINT "service_packages_valid_days_range" CHECK ("valid_days" IS NULL OR "valid_days" BETWEEN 1 AND 3650);
--> statement-breakpoint
ALTER TABLE "service_packages" ADD CONSTRAINT "service_packages_time_days" CHECK ("kind" <> 'time' OR "valid_days" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "customer_packages" ADD CONSTRAINT "customer_packages_kind" CHECK ("kind" IN ('sessions', 'time'));
--> statement-breakpoint
ALTER TABLE "customer_packages" ADD CONSTRAINT "customer_packages_valid_days_range" CHECK ("valid_days" IS NULL OR "valid_days" BETWEEN 1 AND 3650);
--> statement-breakpoint
ALTER TABLE "customer_packages" ADD CONSTRAINT "customer_packages_time_expiry" CHECK ("kind" <> 'time' OR ("expires_on" IS NOT NULL AND "valid_days" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "customer_package_items" ALTER COLUMN "sessions_included" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "service_package_items" ALTER COLUMN "sessions_included" DROP NOT NULL;
--> statement-breakpoint
-- As in 0108, plus: a line has a session count exactly when its package is not a 'time' package.
-- A missing package is left to the foreign keys.
CREATE OR REPLACE FUNCTION public.customer_package_items_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
	ids uuid[];
	target uuid;
	package_kind text;
BEGIN
	IF TG_OP = 'INSERT' THEN ids := ARRAY[NEW.package_id];
	ELSIF TG_OP = 'DELETE' THEN ids := ARRAY[OLD.package_id];
	ELSE ids := ARRAY[OLD.package_id, NEW.package_id];
	END IF;
	FOREACH target IN ARRAY ids LOOP
		PERFORM 1 FROM public.customer_packages AS p WHERE p.id = target FOR UPDATE;
		IF EXISTS (SELECT FROM public.customer_package_usages AS u WHERE u.package_id = target) THEN
			RAISE EXCEPTION 'customer_package_items_in_use' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_items_in_use';
		END IF;
	END LOOP;
	IF TG_OP <> 'DELETE' THEN
		SELECT p.kind INTO package_kind FROM public.customer_packages AS p
			WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.package_id;
		IF FOUND AND (package_kind = 'time') IS DISTINCT FROM (NEW.sessions_included IS NULL) THEN
			RAISE EXCEPTION 'customer_package_items_sessions_kind' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_items_sessions_kind';
		END IF;
	END IF;
	IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
-- As in 0111, plus the same rule for catalogue lines.
CREATE OR REPLACE FUNCTION public.service_package_items_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
	target_tenant uuid;
	target_package uuid;
	package_status text;
	package_kind text;
	service_status text;
BEGIN
	IF TG_OP = 'DELETE' THEN
		target_tenant := OLD.tenant_id;
		target_package := OLD.package_id;
	ELSE
		target_tenant := NEW.tenant_id;
		target_package := NEW.package_id;
	END IF;
	SELECT p.status, p.kind INTO package_status, package_kind FROM public.service_packages AS p
		WHERE p.tenant_id = target_tenant AND p.id = target_package FOR UPDATE;
	IF NOT FOUND THEN
		IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
		RETURN NEW;
	END IF;
	IF package_status = 'archived' THEN
		RAISE EXCEPTION 'service_package_archived' USING ERRCODE = '23514', CONSTRAINT = 'service_package_archived';
	END IF;
	IF TG_OP <> 'DELETE' THEN
		IF (package_kind = 'time') IS DISTINCT FROM (NEW.sessions_included IS NULL) THEN
			RAISE EXCEPTION 'service_package_items_sessions_kind' USING ERRCODE = '23514', CONSTRAINT = 'service_package_items_sessions_kind';
		END IF;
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
-- As in 0111, plus kind and valid_days: a restore changes no content column.
CREATE OR REPLACE FUNCTION public.service_package_archived_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
BEGIN
	IF OLD.status = 'archived' AND NOT (
		NEW.status = 'active' AND NEW.archived_at IS NULL
		AND NEW.name IS NOT DISTINCT FROM OLD.name
		AND NEW.description IS NOT DISTINCT FROM OLD.description
		AND NEW.image_key IS NOT DISTINCT FROM OLD.image_key
		AND NEW.reference_price_vnd IS NOT DISTINCT FROM OLD.reference_price_vnd
		AND NEW.sort_order IS NOT DISTINCT FROM OLD.sort_order
		AND NEW.kind IS NOT DISTINCT FROM OLD.kind
		AND NEW.valid_days IS NOT DISTINCT FROM OLD.valid_days
	) THEN
		RAISE EXCEPTION 'service_package_archived' USING ERRCODE = '23514', CONSTRAINT = 'service_package_archived';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
GRANT INSERT ("kind", "valid_days") ON TABLE "service_packages" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("kind", "valid_days") ON TABLE "customer_packages" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("valid_days") ON TABLE "service_packages" TO spa_app;
