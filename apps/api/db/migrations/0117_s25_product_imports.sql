-- S25-04b (Q-94 1a/2a/3a, erd.md §2.4 / decision 95; CLAUDE.md invariants 1 and 8; tenant-data and
-- db-migration skills). Hand-written, no drizzle snapshot, only a journal entry.
-- product_imports: one row per product catalog import with opening stock (preview, then a
-- synchronous confirm that writes products and opening-stock receipts in one transaction). Same
-- shape as service_package_imports (0111) without a 'running'/'failed' state, plus content_sha256
-- (hash of the normalized rows; one completed import per content per tenant) and a small
-- preview jsonb (counts only, no customer or personal data). RLS ENABLE + FORCE, tenant_isolation
-- in this migration, column-level grants for spa_app, no DELETE, no TRUNCATE.
-- No behaviour change here: S25-04c..e write the rows.
-- Safety: brand-new empty table; foreign keys are declared inline with the CREATE TABLE (no
-- validation scan, no lock on existing tables); no CONCURRENTLY, no enum, no backfill; indexes
-- are built on an empty table.
-- Rollback (spa_migrator, one transaction, safe only while no import row is needed):
-- DROP TABLE product_imports (drops its policy, grants, indexes and trigger).
CREATE TABLE "product_imports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"status" text DEFAULT 'previewed' NOT NULL,
	"file_key" text NOT NULL,
	"file_bytes" integer NOT NULL,
	"content_sha256" text NOT NULL,
	"row_count" integer NOT NULL,
	"preview" jsonb NOT NULL,
	"processed_rows" integer DEFAULT 0 NOT NULL,
	"created_count" integer DEFAULT 0 NOT NULL,
	"updated_count" integer DEFAULT 0 NOT NULL,
	"document_count" integer DEFAULT 0 NOT NULL,
	"stock_line_count" integer DEFAULT 0 NOT NULL,
	"invalid_count" integer DEFAULT 0 NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"file_expires_at" timestamp with time zone NOT NULL,
	"file_deleted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_imports_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "product_imports_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "product_imports_confirmed_by_fk" FOREIGN KEY ("tenant_id", "confirmed_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "product_imports_confirmed_pair" CHECK (("confirmed_by" IS NULL) = ("confirmed_at" IS NULL)),
	CONSTRAINT "product_imports_confirmed_by_creator" CHECK ("confirmed_by" IS NULL OR "confirmed_by" = "created_by"),
	CONSTRAINT "product_imports_status" CHECK ("status" IN ('previewed', 'completed', 'expired')),
	CONSTRAINT "product_imports_confirmed_state" CHECK (("status" = 'completed') = ("confirmed_by" IS NOT NULL)),
	CONSTRAINT "product_imports_file_key_format" CHECK ("file_key" ~ ('^tenants/' || "tenant_id"::text || '/product-imports/[0-9a-f-]{36}\.xlsx$')),
	CONSTRAINT "product_imports_file_bytes" CHECK ("file_bytes" BETWEEN 1 AND 5242880),
	CONSTRAINT "product_imports_content_sha256" CHECK ("content_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "product_imports_row_count" CHECK ("row_count" BETWEEN 0 AND 5000),
	CONSTRAINT "product_imports_preview" CHECK (jsonb_typeof("preview") = 'object' AND octet_length("preview"::text) <= 4096),
	CONSTRAINT "product_imports_progress_counts" CHECK ("processed_rows" >= 0 AND "created_count" >= 0 AND "updated_count" >= 0 AND "document_count" >= 0 AND "stock_line_count" >= 0 AND "invalid_count" >= 0),
	CONSTRAINT "product_imports_errors" CHECK (jsonb_typeof("errors") = 'array' AND octet_length("errors"::text) <= 262144),
	CONSTRAINT "product_imports_completed_at" CHECK (("status" = 'completed') = ("completed_at" IS NOT NULL)),
	CONSTRAINT "product_imports_file_expiry" CHECK ("file_expires_at" > "created_at" AND "file_expires_at" <= "created_at" + interval '168 hours'),
	CONSTRAINT "product_imports_file_deleted_state" CHECK ("file_deleted_at" IS NULL OR "status" IN ('completed', 'expired')),
	CONSTRAINT "product_imports_expired_deleted" CHECK ("status" <> 'expired' OR "file_deleted_at" IS NOT NULL),
	CONSTRAINT "product_imports_version" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE INDEX "product_imports_created_idx" ON "product_imports" USING btree ("tenant_id", "created_at");
--> statement-breakpoint
CREATE INDEX "product_imports_creator_idx" ON "product_imports" USING btree ("tenant_id", "created_by", "created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "product_imports_content_applied_key" ON "product_imports" USING btree ("tenant_id", "content_sha256") WHERE "status" = 'completed';
--> statement-breakpoint
ALTER TABLE "product_imports" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "product_imports" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "product_imports" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "product_imports" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "product_imports" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "created_by", "file_key", "file_bytes", "content_sha256", "row_count", "preview", "errors", "file_expires_at") ON TABLE "product_imports" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("confirmed_by", "confirmed_at", "status", "processed_rows", "created_count", "updated_count", "document_count", "stock_line_count", "invalid_count", "errors", "file_deleted_at", "completed_at", "version", "updated_at") ON TABLE "product_imports" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."product_imports" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
