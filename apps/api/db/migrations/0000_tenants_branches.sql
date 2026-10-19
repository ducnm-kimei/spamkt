CREATE TABLE "branches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branches_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "branches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenants_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "tenants_tenant_id_is_id" CHECK ("tenants"."tenant_id" = "tenants"."id")
);
--> statement-breakpoint
ALTER TABLE "tenants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "branches" ADD CONSTRAINT "branches_tenant_fk" FOREIGN KEY ("tenant_id","tenant_id") REFERENCES "public"."tenants"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "branches" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenants" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
-- ===== Hand-written below (CLAUDE.md invariant 1, tenant-data skill). drizzle-kit generated the
-- ENABLE RLS and tenant_isolation policies above from src/db/schema; FORCE and the GRANTs are not
-- expressible there. All of it runs in the migration's single transaction, so no table ever
-- exists without its protections.
-- FORCE makes the policies apply to the owner spa_migrator too: a later data/backfill migration
-- fails on these tables (no tenant context) unless it loops over tenants and, per tenant, runs
-- set_config('app.tenant_id', <id>, true) before touching that tenant's rows. Listing the tenant
-- ids is itself under RLS, so the loop needs them from a source outside these tables.
ALTER TABLE "tenants" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "branches" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Explicit per-table grants (no default privileges): CRUD only; no TRUNCATE (it bypasses RLS),
-- REFERENCES or TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "tenants", "branches" TO spa_app;
