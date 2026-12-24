-- S31-04 (V9; erd.md §18; CLAUDE.md invariant 1; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot (the package tables have no Drizzle schema), only a journal entry.
-- An overdue customer package expires: status 'expired' (final: no reopening, no new expires_on) and,
-- per line, one append-only ledger row of kind 'expiry' whose sessions is what was forfeited (0 for a
-- used up line and for a 'time' package). expires_on is the last usable day, in Asia/Ho_Chi_Minh.
-- usage_guard refuses any use or reversal of an expired package and the reversal of an expiry row; an
-- expiry row is not a use. RLS and policies of 0108 are unchanged; spa_app gains only INSERT (sessions).
-- Safe in the migrator's single transaction: CHECKs are widened or hold for every existing row (no
-- 'expiry' row, sessions NULL), nullable column without default, a partial index that starts empty,
-- no enum value, FK or backfill.
-- Rollback (spa_migrator, one transaction), only while no 'expiry' row and no 'expired' package exists:
-- DROP TRIGGER expired_guard ON customer_packages; DROP FUNCTION
-- public.customer_package_expired_guard(); restore customer_package_usage_guard() of 0108;
-- DROP INDEX customer_package_usages_expiry_key; ALTER TABLE customer_package_usages DROP COLUMN
-- sessions (drops its CHECKs and grant) and restore the _kind, _actor_shape and _reason_shape CHECKs of
-- 0108; restore customer_packages_status without 'expired'.
ALTER TABLE "customer_packages" DROP CONSTRAINT "customer_packages_status";
--> statement-breakpoint
ALTER TABLE "customer_packages" ADD CONSTRAINT "customer_packages_status" CHECK ("status" IN ('active', 'completed', 'cancelled', 'expired'));
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD COLUMN "sessions" smallint;
--> statement-breakpoint
ALTER TABLE "customer_package_usages" DROP CONSTRAINT "customer_package_usages_kind";
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_kind" CHECK ("kind" IN ('auto', 'manual_use', 'manual_reversal', 'expiry'));
--> statement-breakpoint
ALTER TABLE "customer_package_usages" DROP CONSTRAINT "customer_package_usages_actor_shape";
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_actor_shape" CHECK (("kind" IN ('auto', 'expiry')) = ("actor_user_id" IS NULL));
--> statement-breakpoint
ALTER TABLE "customer_package_usages" DROP CONSTRAINT "customer_package_usages_reason_shape";
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_reason_shape" CHECK (("kind" IN ('auto', 'expiry')) = ("reason" IS NULL));
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_sessions_shape" CHECK (("kind" = 'expiry') = ("sessions" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_sessions_range" CHECK ("sessions" IS NULL OR "sessions" BETWEEN 0 AND 100);
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_package_usages_expiry_key" ON "customer_package_usages" USING btree ("tenant_id", "package_item_id") WHERE "kind" = 'expiry';
--> statement-breakpoint
-- As in 0108, plus: an 'expiry' row only on an active package past its last day, with exactly the
-- sessions left on the line; nothing else on an expired package; an expiry row is never reversed.
-- A missing package or item is left to the foreign keys.
CREATE OR REPLACE FUNCTION public.customer_package_usage_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
	package_status text;
	package_expires_on date;
	included integer;
	used integer;
BEGIN
	SELECT p.status, p.expires_on INTO package_status, package_expires_on FROM public.customer_packages AS p
		WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.package_id FOR UPDATE;
	IF NOT FOUND THEN RETURN NEW; END IF;
	SELECT i.sessions_included INTO included FROM public.customer_package_items AS i
		WHERE i.tenant_id = NEW.tenant_id AND i.package_id = NEW.package_id AND i.id = NEW.package_item_id;
	IF NOT FOUND THEN RETURN NEW; END IF;
	SELECT count(*) FILTER (WHERE u.kind IN ('auto', 'manual_use')) - count(*) FILTER (WHERE u.kind = 'manual_reversal')
		INTO used FROM public.customer_package_usages AS u
		WHERE u.tenant_id = NEW.tenant_id AND u.package_item_id = NEW.package_item_id;
	IF NEW.kind = 'expiry' THEN
		IF package_status <> 'active' THEN
			RAISE EXCEPTION 'customer_package_not_active' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_not_active';
		END IF;
		IF package_expires_on IS NULL OR package_expires_on >= (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
			RAISE EXCEPTION 'customer_package_not_expired' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_not_expired';
		END IF;
		-- A 'time' line has no session count, so it forfeits 0.
		IF NEW.sessions IS DISTINCT FROM coalesce(included - used, 0) THEN
			RAISE EXCEPTION 'customer_package_expiry_sessions' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_expiry_sessions';
		END IF;
		RETURN NEW;
	END IF;
	IF package_status IN ('cancelled', 'expired') OR (NEW.kind <> 'manual_reversal' AND package_status <> 'active') THEN
		RAISE EXCEPTION 'customer_package_not_active' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_not_active';
	END IF;
	IF NEW.kind <> 'manual_reversal' AND used >= included THEN
		RAISE EXCEPTION 'customer_package_usage_cap' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_usage_cap';
	END IF;
	IF NEW.kind = 'manual_reversal' THEN
		IF EXISTS (SELECT FROM public.customer_package_usages AS u
			WHERE u.tenant_id = NEW.tenant_id AND u.id = NEW.reverses_usage_id AND u.kind = 'manual_reversal') THEN
			RAISE EXCEPTION 'customer_package_reversal_of_reversal' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_reversal_of_reversal';
		END IF;
		IF EXISTS (SELECT FROM public.customer_package_usages AS u
			WHERE u.tenant_id = NEW.tenant_id AND u.id = NEW.reverses_usage_id AND u.kind = 'expiry') THEN
			RAISE EXCEPTION 'customer_package_reversal_of_expiry' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_reversal_of_expiry';
		END IF;
		IF used <= 0 THEN
			RAISE EXCEPTION 'customer_package_usage_cap' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_usage_cap';
		END IF;
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.customer_package_expired_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
BEGIN
	IF OLD.status = 'expired' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.expires_on IS DISTINCT FROM OLD.expires_on) THEN
		RAISE EXCEPTION 'customer_package_expired_final' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_expired_final';
	END IF;
	IF NEW.status = 'expired' AND OLD.status <> 'expired' AND (OLD.status <> 'active' OR NEW.expires_on IS NULL
			OR NEW.expires_on >= (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) THEN
		RAISE EXCEPTION 'customer_package_expire_invalid' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_expire_invalid';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.customer_package_expired_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "expired_guard" BEFORE UPDATE ON "public"."customer_packages" FOR EACH ROW EXECUTE FUNCTION public.customer_package_expired_guard();
--> statement-breakpoint
GRANT INSERT ("sessions") ON TABLE "customer_package_usages" TO spa_app;
