-- S13-01a (erd.md §18 and §20; CLAUDE.md invariants 1 and 8; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot (no Drizzle schema), only a journal entry.
-- (a) customer_packages, customer_package_items (service line snapshot) and customer_package_usages
--     (append-only per-item ledger): FORCE RLS, column grants for spa_app only, spa_gateway,
--     spa_platform and spa_relay get nothing. catalog_package_id has no FK until the catalogue
--     tables exist (S13-08).
-- (b) Guards (SECURITY INVOKER, both lock the package row FOR UPDATE first): a usage never exceeds
--     the item's sessions, never goes into a cancelled package and never reverses a reversal; item
--     lines are frozen once the package has any usage.
-- (c) 0106 debt: FK and index of customer_order_items.customer_package_id. The owner's SELECT is
--     revoked around the FK so validation does not join FORCE RLS tables without a tenant (as 0107).
--     The API refused package order lines until now, so every existing row holds NULL.
-- Safe in the migrator's single transaction: new empty tables, one FK and one empty partial index
-- on customer_order_items; no enum value.
-- Rollback (spa_migrator, one transaction): DROP INDEX customer_order_items_package_idx; ALTER TABLE
-- customer_order_items DROP CONSTRAINT customer_order_items_package_fk; DROP TABLE
-- customer_package_usages, customer_package_items, customer_packages; DROP FUNCTION
-- public.customer_package_usage_guard(), public.customer_package_items_guard().
CREATE TABLE "customer_packages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"title" text NOT NULL,
	"catalog_package_id" uuid,
	"branch_id" uuid,
	"expires_on" date,
	"reference_price_vnd" bigint,
	"internal_note" text,
	"status" text DEFAULT 'active' NOT NULL,
	"cancel_reason" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_packages_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "customer_packages_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_packages_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_packages_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_packages_title_text" CHECK (char_length("title") <= 120 AND btrim("title") <> ''),
	CONSTRAINT "customer_packages_price_nonneg" CHECK ("reference_price_vnd" >= 0),
	CONSTRAINT "customer_packages_note_length" CHECK (char_length("internal_note") <= 500),
	CONSTRAINT "customer_packages_status" CHECK ("status" IN ('active', 'completed', 'cancelled')),
	CONSTRAINT "customer_packages_cancel_reason_pair" CHECK (("status" = 'cancelled') = ("cancel_reason" IS NOT NULL)),
	CONSTRAINT "customer_packages_cancel_reason_text" CHECK (char_length("cancel_reason") <= 300 AND btrim("cancel_reason") <> ''),
	CONSTRAINT "customer_packages_version_positive" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "customer_package_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"package_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"sessions_included" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_package_items_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "customer_package_items_service_key" UNIQUE ("tenant_id", "package_id", "service_id"),
	CONSTRAINT "customer_package_items_package_key" UNIQUE ("tenant_id", "package_id", "id"),
	CONSTRAINT "customer_package_items_package_fk" FOREIGN KEY ("tenant_id", "package_id") REFERENCES "public"."customer_packages" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_package_items_service_fk" FOREIGN KEY ("tenant_id", "service_id") REFERENCES "public"."services" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_package_items_sessions_range" CHECK ("sessions_included" BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "customer_package_usages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"package_id" uuid NOT NULL,
	"package_item_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"appointment_id" uuid,
	"reverses_usage_id" uuid,
	"reason" text,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "customer_package_usages_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "customer_package_usages_item_key" UNIQUE ("tenant_id", "package_item_id", "id"),
	CONSTRAINT "customer_package_usages_package_fk" FOREIGN KEY ("tenant_id", "package_id") REFERENCES "public"."customer_packages" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_package_usages_item_fk" FOREIGN KEY ("tenant_id", "package_id", "package_item_id") REFERENCES "public"."customer_package_items" ("tenant_id", "package_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_package_usages_reverses_fk" FOREIGN KEY ("tenant_id", "package_item_id", "reverses_usage_id") REFERENCES "public"."customer_package_usages" ("tenant_id", "package_item_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_package_usages_appointment_fk" FOREIGN KEY ("tenant_id", "appointment_id") REFERENCES "public"."appointments" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_package_usages_actor_user_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "customer_package_usages_kind" CHECK ("kind" IN ('auto', 'manual_use', 'manual_reversal')),
	CONSTRAINT "customer_package_usages_appointment_shape" CHECK (("kind" = 'auto') = ("appointment_id" IS NOT NULL)),
	CONSTRAINT "customer_package_usages_actor_shape" CHECK (("kind" = 'auto') = ("actor_user_id" IS NULL)),
	CONSTRAINT "customer_package_usages_reason_shape" CHECK (("kind" = 'auto') = ("reason" IS NULL)),
	CONSTRAINT "customer_package_usages_reversal_shape" CHECK (("kind" = 'manual_reversal') = ("reverses_usage_id" IS NOT NULL)),
	CONSTRAINT "customer_package_usages_reason_text" CHECK (char_length("reason") <= 300 AND btrim("reason") <> '')
);
--> statement-breakpoint
CREATE INDEX "customer_packages_status_idx" ON "customer_packages" USING btree ("tenant_id", "customer_id", "status");
--> statement-breakpoint
CREATE INDEX "customer_package_usages_recent_idx" ON "customer_package_usages" USING btree ("tenant_id", "package_id", "created_at", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_package_usages_auto_key" ON "customer_package_usages" USING btree ("tenant_id", "appointment_id") WHERE "kind" = 'auto';
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_package_usages_reverses_key" ON "customer_package_usages" USING btree ("tenant_id", "reverses_usage_id") WHERE "reverses_usage_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "customer_packages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_packages" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_packages" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_packages" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_packages" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "customer_id", "title", "catalog_package_id", "branch_id", "expires_on", "reference_price_vnd", "internal_note", "created_by") ON TABLE "customer_packages" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("title", "branch_id", "expires_on", "reference_price_vnd", "internal_note", "status", "cancel_reason", "version", "updated_at") ON TABLE "customer_packages" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_packages" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
ALTER TABLE "customer_package_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_package_items" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_package_items" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_package_items" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT, DELETE ON TABLE "customer_package_items" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "package_id", "service_id", "sessions_included") ON TABLE "customer_package_items" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("sessions_included", "updated_at") ON TABLE "customer_package_items" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_package_items" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
ALTER TABLE "customer_package_usages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_package_usages" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_package_usages" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_package_usages" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_package_usages" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "package_id", "package_item_id", "kind", "appointment_id", "reverses_usage_id", "reason", "actor_user_id") ON TABLE "customer_package_usages" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."customer_package_usages" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_package_usages" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
-- A missing package or item is left to the foreign keys.
CREATE FUNCTION public.customer_package_usage_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
	package_status text;
	included integer;
	used integer;
BEGIN
	SELECT p.status INTO package_status FROM public.customer_packages AS p
		WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.package_id FOR UPDATE;
	IF NOT FOUND THEN RETURN NEW; END IF;
	SELECT i.sessions_included INTO included FROM public.customer_package_items AS i
		WHERE i.tenant_id = NEW.tenant_id AND i.package_id = NEW.package_id AND i.id = NEW.package_item_id;
	IF NOT FOUND THEN RETURN NEW; END IF;
	SELECT count(*) FILTER (WHERE u.kind <> 'manual_reversal') - count(*) FILTER (WHERE u.kind = 'manual_reversal')
		INTO used FROM public.customer_package_usages AS u
		WHERE u.tenant_id = NEW.tenant_id AND u.package_item_id = NEW.package_item_id;
	IF package_status = 'cancelled' OR (NEW.kind <> 'manual_reversal' AND package_status <> 'active') THEN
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
		IF used <= 0 THEN
			RAISE EXCEPTION 'customer_package_usage_cap' USING ERRCODE = '23514', CONSTRAINT = 'customer_package_usage_cap';
		END IF;
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.customer_package_usage_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "usage_guard" BEFORE INSERT ON "public"."customer_package_usages" FOR EACH ROW EXECUTE FUNCTION public.customer_package_usage_guard();
--> statement-breakpoint
CREATE FUNCTION public.customer_package_items_guard() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
	ids uuid[];
	target uuid;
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
	IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.customer_package_items_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "items_guard" BEFORE INSERT OR UPDATE OR DELETE ON "public"."customer_package_items" FOR EACH ROW EXECUTE FUNCTION public.customer_package_items_guard();
--> statement-breakpoint
REVOKE SELECT ON TABLE "customer_order_items" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "customer_order_items" ADD CONSTRAINT "customer_order_items_package_fk" FOREIGN KEY ("tenant_id", "customer_package_id") REFERENCES "public"."customer_packages" ("tenant_id", "id") ON DELETE RESTRICT;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_order_items" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "customer_order_items_package_idx" ON "customer_order_items" USING btree ("tenant_id", "customer_package_id") WHERE "customer_package_id" IS NOT NULL;
