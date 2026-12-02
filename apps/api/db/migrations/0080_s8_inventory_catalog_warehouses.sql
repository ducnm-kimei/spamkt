-- S8-03b; CLAUDE.md invariants 1 and 9; erd.md §§2.4 and 17; decisions 54 and 60.
-- Adds tenant-scoped warehouse, service norm, inventory setting and minimum-level catalogs only.
-- All five tables are new and empty; composite foreign keys and forced RLS are installed atomically,
-- so this is safe when all pending migrations run in one transaction. No platform, gateway or relay grants.
-- Rollback before dependent migrations: BEGIN; DROP TABLE "stock_min_levels"; DROP TABLE "inventory_settings";
-- DROP TABLE "service_material_norms"; DROP TABLE "service_material_norm_sets"; DROP TABLE "warehouses"; COMMIT.
CREATE TABLE "warehouses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "warehouses_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "warehouses_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "warehouses_name_length" CHECK (char_length("name") BETWEEN 1 AND 100),
	CONSTRAINT "warehouses_status" CHECK ("status" IN ('active', 'archived')),
	CONSTRAINT "warehouses_archived_at_matches_status" CHECK (("status" = 'archived') = ("archived_at" IS NOT NULL)),
	CONSTRAINT "warehouses_default_rule" CHECK (NOT "is_default" OR ("branch_id" IS NOT NULL AND "status" = 'active'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "warehouses_default_key" ON "warehouses" USING btree ("tenant_id", "branch_id") WHERE "is_default";
--> statement-breakpoint
CREATE UNIQUE INDEX "warehouses_name_key" ON "warehouses" USING btree ("tenant_id", COALESCE("branch_id", '00000000-0000-0000-0000-000000000000'::uuid), lower("name"));
--> statement-breakpoint
ALTER TABLE "warehouses" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "warehouses" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "warehouses" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "warehouses" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "warehouses" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("name", "is_default", "status", "archived_at", "version", "updated_at") ON TABLE "warehouses" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."warehouses" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "service_material_norm_sets" (
	"tenant_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_material_norm_sets_pkey" PRIMARY KEY ("tenant_id", "service_id"),
	CONSTRAINT "service_material_norm_sets_service_fk" FOREIGN KEY ("tenant_id", "service_id") REFERENCES "public"."services" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "service_material_norm_sets_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT
);
--> statement-breakpoint
ALTER TABLE "service_material_norm_sets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "service_material_norm_sets" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "service_material_norm_sets" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "service_material_norm_sets" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "service_material_norm_sets" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("version", "updated_by", "updated_at") ON TABLE "service_material_norm_sets" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."service_material_norm_sets" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "service_material_norms" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"quantity" numeric(14,3) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_material_norms_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "service_material_norms_service_fk" FOREIGN KEY ("tenant_id", "service_id") REFERENCES "public"."service_material_norm_sets" ("tenant_id", "service_id") ON DELETE RESTRICT,
	CONSTRAINT "service_material_norms_product_fk" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "service_material_norms_quantity_positive" CHECK ("quantity" > 0),
	CONSTRAINT "service_material_norms_service_product_key" UNIQUE ("tenant_id", "service_id", "product_id")
);
--> statement-breakpoint
ALTER TABLE "service_material_norms" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "service_material_norms" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "service_material_norms" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "service_material_norms" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "service_material_norms" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."service_material_norms" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "inventory_settings" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"auto_deduct_enabled" boolean DEFAULT false NOT NULL,
	"auto_deduct_enabled_at" timestamp with time zone,
	"expiry_alert_days" integer DEFAULT 30 NOT NULL,
	"require_second_approver" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_settings_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "inventory_settings_auto_deduct_enabled_at" CHECK (NOT "auto_deduct_enabled" OR "auto_deduct_enabled_at" IS NOT NULL),
	CONSTRAINT "inventory_settings_expiry_alert_days" CHECK ("expiry_alert_days" BETWEEN 7 AND 180)
);
--> statement-breakpoint
ALTER TABLE "inventory_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inventory_settings" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "inventory_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "inventory_settings" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "inventory_settings" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("auto_deduct_enabled", "auto_deduct_enabled_at", "expiry_alert_days", "require_second_approver", "version", "updated_by", "updated_at") ON TABLE "inventory_settings" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."inventory_settings" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "stock_min_levels" (
	"tenant_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"min_quantity" numeric(14,3) NOT NULL,
	"updated_by" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_min_levels_pkey" PRIMARY KEY ("tenant_id", "warehouse_id", "product_id"),
	CONSTRAINT "stock_min_levels_warehouse_fk" FOREIGN KEY ("tenant_id", "warehouse_id") REFERENCES "public"."warehouses" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_min_levels_product_fk" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_min_levels_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_min_levels_min_quantity_nonnegative" CHECK ("min_quantity" >= 0)
);
--> statement-breakpoint
ALTER TABLE "stock_min_levels" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stock_min_levels" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "stock_min_levels" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "stock_min_levels" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "stock_min_levels" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("min_quantity", "updated_by", "version", "updated_at") ON TABLE "stock_min_levels" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."stock_min_levels" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
