-- portal_products: publication of retail products on the public customer app (clone of
-- portal_packages, 0111). Hand-written, no drizzle snapshot (no Drizzle schema), only a journal entry.
-- FORCE RLS, column grants for spa_app only; spa_gateway, spa_platform and spa_relay get nothing.
-- Safe in the migrator's single transaction: one new empty table; no enum value.
-- Rollback (spa_migrator): DROP TABLE portal_products.
CREATE TABLE "portal_products" (
	"tenant_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"published" boolean DEFAULT false NOT NULL,
	"public_description" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "portal_products_pkey" PRIMARY KEY ("tenant_id", "product_id"),
	CONSTRAINT "portal_products_product_fk" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "portal_products_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "portal_products_public_description_length" CHECK (char_length("public_description") <= 1000),
	CONSTRAINT "portal_products_version_positive" CHECK ("version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "portal_products" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "portal_products" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "portal_products" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "portal_products" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "portal_products" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("published", "public_description", "sort_order", "version", "updated_by", "updated_at") ON TABLE "portal_products" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."portal_products" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
