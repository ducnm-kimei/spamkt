CREATE TABLE "branches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branches_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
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
ALTER TABLE "branches" ADD CONSTRAINT "branches_tenant_fk" FOREIGN KEY ("tenant_id","tenant_id") REFERENCES "public"."tenants"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- ===== Hand-written below (CLAUDE.md invariant 1, tenant-data skill). Applied in the same
-- transaction as the tables above, so no table ever exists without its protections.
-- Policy for every role (FORCE: the owner spa_migrator included): rows of the tenant set by
-- withTenant with set_config('app.tenant_id', <id>, true). No missing_ok and no NULL fallback:
-- without the setting, current_setting() raises; after a SET LOCAL ended, the empty string fails
-- the uuid cast. (Even an empty table usually raises, from planning; tests use populated tables.)
ALTER TABLE "tenants" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tenants" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenants"
  USING ("tenant_id" = current_setting('app.tenant_id')::uuid)
  WITH CHECK ("tenant_id" = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "branches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "branches" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "branches"
  USING ("tenant_id" = current_setting('app.tenant_id')::uuid)
  WITH CHECK ("tenant_id" = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
-- Explicit per-table grants (no default privileges): CRUD only; no TRUNCATE (it bypasses RLS),
-- REFERENCES or TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "tenants", "branches" TO spa_app;
