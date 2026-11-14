-- S4-02a; erd.md §2.2, §7 decision 34, §14; CLAUDE.md invariant 1; tenant-data and
-- db-migration skills. Hand-written, no snapshot (as 0030-0051).
-- Service catalogue, per-branch services and resources (opening hours, closures and booking
-- settings follow in the next migration, S4-02a2). spa_app only: SELECT, INSERT, column UPDATE, no
-- DELETE (archive or disable instead); no right for spa_platform, spa_gateway or spa_relay; no
-- SECURITY DEFINER, no RLS exception. resources.branch_id is final (refuse_column_change).
-- Safe in one transaction: only new tables, indexes, triggers and GRANTs.
-- Rollback: BEGIN; DROP TABLE "resources"; DROP TABLE "branch_services"; DROP TABLE "services";
-- COMMIT; (no other table references them yet).
CREATE TABLE "services" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"category" text,
	"description" text,
	"duration_minutes" integer NOT NULL,
	"cleanup_minutes" integer DEFAULT 0 NOT NULL,
	"price_vnd" integer,
	"requires_doctor" boolean DEFAULT false NOT NULL,
	"resource_kind" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "services_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "services_name_length" CHECK (char_length("name") BETWEEN 1 AND 120),
	CONSTRAINT "services_category_length" CHECK (char_length("category") BETWEEN 1 AND 60),
	CONSTRAINT "services_description_length" CHECK (char_length("description") <= 500),
	CONSTRAINT "services_duration_minutes_range" CHECK ("duration_minutes" BETWEEN 5 AND 600 AND "duration_minutes" % 5 = 0),
	CONSTRAINT "services_cleanup_minutes_range" CHECK ("cleanup_minutes" BETWEEN 0 AND 120),
	CONSTRAINT "services_price_vnd_nonnegative" CHECK ("price_vnd" >= 0),
	CONSTRAINT "services_resource_kind" CHECK ("resource_kind" IN ('room','bed','machine')),
	CONSTRAINT "services_status" CHECK ("status" IN ('active','archived')),
	CONSTRAINT "services_archived_at_matches_status" CHECK (("status" = 'archived') = ("archived_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "services" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE UNIQUE INDEX "services_name_key" ON "services" USING btree ("tenant_id", lower("name")) WHERE "status" = 'active';
--> statement-breakpoint
CREATE TABLE "branch_services" (
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"duration_minutes" integer,
	"cleanup_minutes" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branch_services_pkey" PRIMARY KEY("tenant_id","branch_id","service_id"),
	CONSTRAINT "branch_services_duration_minutes_range" CHECK ("duration_minutes" BETWEEN 5 AND 600 AND "duration_minutes" % 5 = 0),
	CONSTRAINT "branch_services_cleanup_minutes_range" CHECK ("cleanup_minutes" BETWEEN 0 AND 120),
	CONSTRAINT "branch_services_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id"),
	CONSTRAINT "branch_services_service_fk" FOREIGN KEY ("tenant_id","service_id") REFERENCES "public"."services"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "branch_services" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "branch_services_service_idx" ON "branch_services" USING btree ("tenant_id", "service_id");
--> statement-breakpoint
CREATE TABLE "resources" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"capacity" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resources_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "resources_tenant_id_branch_id_id_key" UNIQUE("tenant_id","branch_id","id"),
	CONSTRAINT "resources_name_length" CHECK (char_length("name") BETWEEN 1 AND 100),
	CONSTRAINT "resources_kind" CHECK ("kind" IN ('room','bed','machine')),
	CONSTRAINT "resources_capacity_range" CHECK ("capacity" BETWEEN 1 AND 20),
	CONSTRAINT "resources_status" CHECK ("status" IN ('active','archived')),
	CONSTRAINT "resources_archived_at_matches_status" CHECK (("status" = 'archived') = ("archived_at" IS NOT NULL)),
	CONSTRAINT "resources_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "resources" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE UNIQUE INDEX "resources_name_key" ON "resources" USING btree ("tenant_id", "branch_id", lower("name")) WHERE "status" = 'active';
--> statement-breakpoint
CREATE TRIGGER "branch_id_final" BEFORE UPDATE ON "public"."resources" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_column_change"('branch_id');
--> statement-breakpoint
-- ===== RLS, grants (erd.md §2.2), TRUNCATE guard. FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "services" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "services" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "services" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "services" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("archived_at", "category", "cleanup_minutes", "description", "duration_minutes", "name", "price_vnd", "requires_doctor", "resource_kind", "sort_order", "status", "updated_at") ON TABLE "services" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."services" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "branch_services" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "branch_services" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "branch_services" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "branch_services" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("cleanup_minutes", "duration_minutes", "enabled", "updated_at") ON TABLE "branch_services" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."branch_services" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "resources" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "resources" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "resources" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "resources" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("archived_at", "capacity", "kind", "name", "status", "updated_at") ON TABLE "resources" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."resources" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
