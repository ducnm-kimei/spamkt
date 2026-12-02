-- S8-03a; CLAUDE.md invariants 1 and 9; erd.md §§2.4 and 17.
-- Tenant catalog tables only: forced RLS and the minimal spa_app grants are installed atomically.
-- The tables are new and empty; composite foreign keys are declared in CREATE TABLE so this is
-- safe when all pending migrations run in one transaction. No platform, gateway or relay grants.
-- Rollback before dependent migrations: BEGIN; DROP TABLE product_units; DROP TABLE products; DROP TABLE suppliers; COMMIT;
CREATE TABLE "products" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"category" text,
	"kind" text NOT NULL,
	"base_unit" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "products_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "products_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "products_code_length" CHECK (char_length("code") BETWEEN 1 AND 40),
	CONSTRAINT "products_name_length" CHECK (char_length("name") BETWEEN 1 AND 200),
	CONSTRAINT "products_category_length" CHECK (char_length("category") <= 60),
	CONSTRAINT "products_kind" CHECK ("kind" IN ('retail', 'consumable')),
	CONSTRAINT "products_base_unit_length" CHECK (char_length("base_unit") BETWEEN 1 AND 20),
	CONSTRAINT "products_status" CHECK ("status" IN ('active', 'archived')),
	CONSTRAINT "products_archived_at_matches_status" CHECK (("status" = 'archived') = ("archived_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "products_tenant_code_key" ON "products" USING btree ("tenant_id", lower("code"));
--> statement-breakpoint
CREATE INDEX "products_status_name_idx" ON "products" USING btree ("tenant_id", "status", lower("name"));
--> statement-breakpoint
ALTER TABLE "products" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "products" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "products" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "products" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "products" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("code", "name", "category", "base_unit", "status", "archived_at", "version", "updated_at") ON TABLE "products" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."products" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "product_units" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"name" text NOT NULL,
	"factor" numeric(14,6) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_units_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "product_units_product_fk" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "product_units_name_length" CHECK (char_length("name") BETWEEN 1 AND 20),
	CONSTRAINT "product_units_factor_positive" CHECK ("factor" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "product_units_product_name_key" ON "product_units" USING btree ("tenant_id", "product_id", lower("name"));
--> statement-breakpoint
ALTER TABLE "product_units" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "product_units" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "product_units" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "product_units" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "product_units" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."product_units" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "suppliers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"contact_name" text,
	"phone_e164" text,
	"email" text,
	"note" text,
	"status" text DEFAULT 'active' NOT NULL,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "suppliers_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "suppliers_name_length" CHECK (char_length("name") BETWEEN 1 AND 200),
	CONSTRAINT "suppliers_contact_name_length" CHECK (char_length("contact_name") <= 100),
	CONSTRAINT "suppliers_phone_format" CHECK ("phone_e164" ~ '^\+[1-9][0-9]{6,14}$'),
	CONSTRAINT "suppliers_email_length" CHECK (char_length("email") <= 200),
	CONSTRAINT "suppliers_note_length" CHECK (char_length("note") <= 1000),
	CONSTRAINT "suppliers_status" CHECK ("status" IN ('active', 'archived')),
	CONSTRAINT "suppliers_archived_at_matches_status" CHECK (("status" = 'archived') = ("archived_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "suppliers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "suppliers" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "suppliers" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "suppliers" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "suppliers" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("name", "contact_name", "phone_e164", "email", "note", "status", "archived_at", "version", "updated_at") ON TABLE "suppliers" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."suppliers" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
