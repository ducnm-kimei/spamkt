-- S33-01a (owner decision V10, docs/plan/decisions/2026-12-23-balance-voucher-walkin.md; erd.md §7
-- decision 104, §18; CLAUDE.md invariants 1, 8, 11; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot (the package tables have no Drizzle schema), only a journal entry.
-- The package ledger takes two more kinds: 'conversion' turns `sessions` (>= 1) of one line into
-- customer balance and may name the balance grant it paid out (grant_id, null when the value is 0);
-- 'conversion_reversal' gives exactly those sessions back, once, after the grant was voided. Neither is
-- a use: "used" keeps its meaning, the cap and what an expiry forfeits also subtract what is converted.
-- RLS and policies of 0108 are unchanged; spa_app gains only INSERT (grant_id), the table stays
-- append-only.
-- Safe in the migrator's single transaction: nullable column without default, CHECKs that every
-- existing row satisfies (no conversion row, grant_id NULL), a partial unique index that starts empty,
-- no enum value, no backfill. The FK validates row by row: the owner's SELECT is revoked and restored
-- around it, as in 0130.
-- Rollback (spa_migrator, one transaction), only while no conversion row exists: restore
-- customer_package_usage_guard() of 0134; ALTER TABLE customer_package_usages DROP COLUMN grant_id
-- (drops its FK, index, _grant_shape CHECK and grant), DROP CONSTRAINT _conversion_sessions, and restore
-- the _kind and _sessions_shape CHECKs of 0134 and the _reversal_shape CHECK of 0108.
ALTER TABLE "customer_package_usages" ADD COLUMN "grant_id" uuid;
--> statement-breakpoint
ALTER TABLE "customer_package_usages" DROP CONSTRAINT "customer_package_usages_kind";
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_kind" CHECK ("kind" IN ('auto', 'manual_use', 'manual_reversal', 'expiry', 'conversion', 'conversion_reversal'));
--> statement-breakpoint
ALTER TABLE "customer_package_usages" DROP CONSTRAINT "customer_package_usages_reversal_shape";
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_reversal_shape" CHECK (("kind" IN ('manual_reversal', 'conversion_reversal')) = ("reverses_usage_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "customer_package_usages" DROP CONSTRAINT "customer_package_usages_sessions_shape";
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_sessions_shape" CHECK (("kind" IN ('expiry', 'conversion', 'conversion_reversal')) = ("sessions" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_conversion_sessions" CHECK ("kind" NOT IN ('conversion', 'conversion_reversal') OR "sessions" >= 1);
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_grant_shape" CHECK ("grant_id" IS NULL OR "kind" = 'conversion');
--> statement-breakpoint
REVOKE SELECT ON TABLE "customer_package_usages" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ADD CONSTRAINT "customer_package_usages_grant_fk" FOREIGN KEY ("tenant_id", "grant_id") REFERENCES "public"."customer_payments" ("tenant_id", "id") ON DELETE RESTRICT;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_package_usages" TO spa_migrator;
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_package_usages_grant_key" ON "customer_package_usages" USING btree ("tenant_id", "grant_id") WHERE "grant_id" IS NOT NULL;
--> statement-breakpoint
GRANT INSERT ("grant_id") ON TABLE "customer_package_usages" TO spa_app;
--> statement-breakpoint
-- As in 0134, plus: converted sessions are neither usable nor forfeited; a conversion needs a counted
-- line of a package that is active and not past its last day, enough sessions left and, when it names a
-- grant, a 'session_conversion' grant of the same customer (same merge lineage, as in 0130); its
-- reversal needs the same sessions and the grant voided. A 'manual_reversal' never targets a conversion
-- or its reversal. A missing package or item is left to the foreign keys, a missing count to the CHECKs.
CREATE OR REPLACE FUNCTION public.customer_package_usage_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
	package_status text;
	package_expires_on date;
	package_customer uuid;
	included integer;
	used integer;
	converted integer;
	original_kind text;
	original_sessions integer;
	original_grant uuid;
BEGIN
	SELECT p.status, p.expires_on, p.customer_id INTO package_status, package_expires_on, package_customer
		FROM public.customer_packages AS p
		WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.package_id FOR UPDATE;
	IF NOT FOUND THEN RETURN NEW; END IF;
	SELECT i.sessions_included INTO included FROM public.customer_package_items AS i
		WHERE i.tenant_id = NEW.tenant_id AND i.package_id = NEW.package_id AND i.id = NEW.package_item_id;
	IF NOT FOUND THEN RETURN NEW; END IF;
	SELECT count(*) FILTER (WHERE u.kind IN ('auto', 'manual_use')) - count(*) FILTER (WHERE u.kind = 'manual_reversal'),
			coalesce(sum(u.sessions) FILTER (WHERE u.kind = 'conversion'), 0)
				- coalesce(sum(u.sessions) FILTER (WHERE u.kind = 'conversion_reversal'), 0)
		INTO used, converted FROM public.customer_package_usages AS u
		WHERE u.tenant_id = NEW.tenant_id AND u.package_item_id = NEW.package_item_id;
	IF NEW.kind = 'expiry' THEN
		IF package_status <> 'active' THEN
			RAISE EXCEPTION 'customer_package_not_active' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_not_active';
		END IF;
		IF package_expires_on IS NULL OR package_expires_on >= (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
			RAISE EXCEPTION 'customer_package_not_expired' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_not_expired';
		END IF;
		-- A 'time' line has no session count, so it forfeits 0.
		IF NEW.sessions IS DISTINCT FROM coalesce(included - used - converted, 0) THEN
			RAISE EXCEPTION 'customer_package_expiry_sessions' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_expiry_sessions';
		END IF;
		RETURN NEW;
	END IF;
	IF package_status IN ('cancelled', 'expired')
		OR (NEW.kind NOT IN ('manual_reversal', 'conversion_reversal') AND package_status <> 'active') THEN
		RAISE EXCEPTION 'customer_package_not_active' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_not_active';
	END IF;
	IF NEW.kind IN ('auto', 'manual_use') AND used + converted >= included THEN
		RAISE EXCEPTION 'customer_package_usage_cap' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_usage_cap';
	END IF;
	IF NEW.kind IN ('manual_reversal', 'conversion_reversal') THEN
		SELECT u.kind, u.sessions, u.grant_id INTO original_kind, original_sessions, original_grant
			FROM public.customer_package_usages AS u
			WHERE u.tenant_id = NEW.tenant_id AND u.id = NEW.reverses_usage_id;
	END IF;
	IF NEW.kind = 'manual_reversal' THEN
		IF original_kind = 'manual_reversal' THEN
			RAISE EXCEPTION 'customer_package_reversal_of_reversal' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_reversal_of_reversal';
		END IF;
		IF original_kind = 'expiry' THEN
			RAISE EXCEPTION 'customer_package_reversal_of_expiry' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_reversal_of_expiry';
		END IF;
		IF original_kind IN ('conversion', 'conversion_reversal') THEN
			RAISE EXCEPTION 'customer_package_reversal_target' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_reversal_target';
		END IF;
		IF used <= 0 THEN
			RAISE EXCEPTION 'customer_package_usage_cap' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_usage_cap';
		END IF;
	END IF;
	IF NEW.kind = 'conversion' THEN
		IF included IS NULL THEN
			RAISE EXCEPTION 'customer_package_not_convertible' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_not_convertible';
		END IF;
		IF package_expires_on < (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
			RAISE EXCEPTION 'customer_package_not_active' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_not_active';
		END IF;
		IF NEW.sessions > included - used - converted THEN
			RAISE EXCEPTION 'customer_package_usage_cap' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_usage_cap';
		END IF;
		IF NEW.grant_id IS NOT NULL AND NOT EXISTS (SELECT FROM public.customer_payments AS g
			JOIN public.customers AS gc ON gc.tenant_id = g.tenant_id AND gc.id = g.customer_id
			JOIN public.customers AS pc ON pc.tenant_id = g.tenant_id AND pc.id = package_customer
			WHERE g.tenant_id = NEW.tenant_id AND g.id = NEW.grant_id
				AND g.kind = 'grant' AND g.grant_source = 'session_conversion'
				AND coalesce(gc.merged_into_id, gc.id) = coalesce(pc.merged_into_id, pc.id)) THEN
			RAISE EXCEPTION 'customer_package_conversion_grant' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_conversion_grant';
		END IF;
	END IF;
	IF NEW.kind = 'conversion_reversal' THEN
		IF original_kind IS DISTINCT FROM 'conversion' THEN
			RAISE EXCEPTION 'customer_package_reversal_target' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_reversal_target';
		END IF;
		IF NEW.sessions IS DISTINCT FROM original_sessions THEN
			RAISE EXCEPTION 'customer_package_conversion_sessions' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_conversion_sessions';
		END IF;
		IF original_grant IS NOT NULL AND NOT EXISTS (SELECT FROM public.customer_payments AS g
			WHERE g.tenant_id = NEW.tenant_id AND g.grant_id = original_grant
				AND g.kind = 'grant_close' AND g.close_reason = 'voided') THEN
			RAISE EXCEPTION 'customer_package_conversion_grant_open' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_conversion_grant_open';
		END IF;
	END IF;
	RETURN NEW;
END $$;
