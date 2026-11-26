-- S7-02b; erd.md sections 2.3 and 9; CLAUDE.md invariants 1 and 7.
-- Tenant-scoped import/export request state; stored files contain masked customer data only. The
-- tables use forced tenant RLS, narrow spa_app column grants, no DELETE, and no other application
-- role grants. New empty tables and in-CREATE composite FKs are safe in the migration transaction;
-- FK creation briefly locks users, and the final source CHECK takes ACCESS EXCLUSIVE on customers.
-- Rollback before dependent migrations: DROP both new tables and restore customers_source to
-- CHECK (source IN ('zalo', 'manual', 'booking')).
CREATE TABLE "customer_imports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"status" text DEFAULT 'previewed' NOT NULL,
	"file_key" text NOT NULL,
	"file_bytes" integer NOT NULL,
	"row_count" integer NOT NULL,
	"branch_ids" uuid[] NOT NULL,
	"preview_valid" integer NOT NULL,
	"preview_duplicate" integer NOT NULL,
	"preview_invalid" integer NOT NULL,
	"processed_rows" integer DEFAULT 0 NOT NULL,
	"created_count" integer DEFAULT 0 NOT NULL,
	"duplicate_count" integer DEFAULT 0 NOT NULL,
	"invalid_count" integer DEFAULT 0 NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"failure_code" text,
	"file_expires_at" timestamp with time zone NOT NULL,
	"file_deleted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_imports_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "customer_imports_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "customer_imports_confirmed_by_fk" FOREIGN KEY ("tenant_id", "confirmed_by") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "customer_imports_confirmed_pair" CHECK (("confirmed_by" IS NULL) = ("confirmed_at" IS NULL)),
	CONSTRAINT "customer_imports_confirmed_by_creator" CHECK ("confirmed_by" IS NULL OR "confirmed_by" = "created_by"),
	CONSTRAINT "customer_imports_status" CHECK ("status" IN ('previewed', 'running', 'completed', 'failed', 'expired')),
	CONSTRAINT "customer_imports_confirmed_state" CHECK (("status" IN ('running', 'completed', 'failed')) = ("confirmed_by" IS NOT NULL)),
	CONSTRAINT "customer_imports_file_key_prefix" CHECK (starts_with("file_key", 'tenants/' || "tenant_id" || '/imports/')),
	CONSTRAINT "customer_imports_file_bytes" CHECK ("file_bytes" BETWEEN 1 AND 5242880),
	CONSTRAINT "customer_imports_row_count" CHECK ("row_count" BETWEEN 0 AND 5000),
	CONSTRAINT "customer_imports_branch_ids" CHECK (cardinality("branch_ids") <= 200 AND array_position("branch_ids", NULL) IS NULL),
	CONSTRAINT "customer_imports_preview_counts" CHECK ("preview_valid" >= 0 AND "preview_duplicate" >= 0 AND "preview_invalid" >= 0),
	CONSTRAINT "customer_imports_progress_counts" CHECK ("processed_rows" >= 0 AND "created_count" >= 0 AND "duplicate_count" >= 0 AND "invalid_count" >= 0),
	CONSTRAINT "customer_imports_errors" CHECK (jsonb_typeof("errors") = 'array' AND octet_length("errors"::text) <= 262144),
	CONSTRAINT "customer_imports_failure_code_format" CHECK ("failure_code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "customer_imports_failure_code_state" CHECK (("status" = 'failed') = ("failure_code" IS NOT NULL)),
	CONSTRAINT "customer_imports_completed_at" CHECK (("status" IN ('completed', 'failed')) = ("completed_at" IS NOT NULL)),
	CONSTRAINT "customer_imports_file_expiry" CHECK ("file_expires_at" > "created_at" AND "file_expires_at" <= "created_at" + interval '168 hours'),
	CONSTRAINT "customer_imports_file_deleted_state" CHECK ("file_deleted_at" IS NULL OR "status" IN ('completed', 'failed', 'expired')),
	CONSTRAINT "customer_imports_expired_deleted" CHECK ("status" <> 'expired' OR "file_deleted_at" IS NOT NULL),
	CONSTRAINT "customer_imports_version" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_imports_one_running" ON "customer_imports" USING btree ("tenant_id") WHERE "status" = 'running';
--> statement-breakpoint
CREATE INDEX "customer_imports_created_idx" ON "customer_imports" USING btree ("tenant_id", "created_at");
--> statement-breakpoint
CREATE INDEX "customer_imports_creator_idx" ON "customer_imports" USING btree ("tenant_id", "created_by", "created_at");
--> statement-breakpoint
ALTER TABLE "customer_imports" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_imports" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_imports" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_imports" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "customer_imports" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("confirmed_by", "confirmed_at", "status", "processed_rows", "created_count", "duplicate_count", "invalid_count", "errors", "failure_code", "file_deleted_at", "completed_at", "version", "updated_at") ON TABLE "customer_imports" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_imports" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "customer_exports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"format" text NOT NULL,
	"filter" jsonb NOT NULL,
	"branch_ids" uuid[] NOT NULL,
	"full_phone" boolean DEFAULT false NOT NULL,
	"row_count" integer NOT NULL,
	"file_key" text,
	"file_expires_at" timestamp with time zone,
	"file_deleted_at" timestamp with time zone,
	"failure_code" text,
	"completed_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_exports_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "customer_exports_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "customer_exports_status" CHECK ("status" IN ('pending', 'running', 'ready', 'failed', 'expired')),
	CONSTRAINT "customer_exports_format" CHECK ("format" = 'xlsx'),
	CONSTRAINT "customer_exports_filter" CHECK (jsonb_typeof("filter") = 'object' AND octet_length("filter"::text) <= 4096 AND NOT ("filter" ? 'q')),
	CONSTRAINT "customer_exports_branch_ids" CHECK (cardinality("branch_ids") BETWEEN 1 AND 200 AND array_position("branch_ids", NULL) IS NULL),
	CONSTRAINT "customer_exports_full_phone" CHECK ("full_phone" = false),
	CONSTRAINT "customer_exports_row_count" CHECK ("row_count" BETWEEN 0 AND 20000),
	CONSTRAINT "customer_exports_file_key_prefix" CHECK ("file_key" IS NULL OR starts_with("file_key", 'tenants/' || "tenant_id" || '/exports/')),
	CONSTRAINT "customer_exports_file_pair" CHECK (("file_key" IS NULL) = ("file_expires_at" IS NULL)),
	CONSTRAINT "customer_exports_file_state" CHECK (("status" <> 'pending' OR "file_key" IS NULL) AND ("status" NOT IN ('ready', 'expired') OR "file_key" IS NOT NULL)),
	CONSTRAINT "customer_exports_completed_at" CHECK (("status" IN ('ready', 'failed', 'expired')) = ("completed_at" IS NOT NULL)),
	CONSTRAINT "customer_exports_failure_code_format" CHECK ("failure_code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "customer_exports_failure_code_state" CHECK (("status" = 'failed') = ("failure_code" IS NOT NULL)),
	CONSTRAINT "customer_exports_expired_deleted" CHECK ("status" <> 'expired' OR "file_deleted_at" IS NOT NULL),
	CONSTRAINT "customer_exports_version" CHECK ("version" >= 1),
	CONSTRAINT "customer_exports_ready_expiry" CHECK ("status" NOT IN ('ready', 'expired') OR ("file_expires_at" > "completed_at" AND "file_expires_at" <= "completed_at" + interval '24 hours')),
	CONSTRAINT "customer_exports_file_deleted_state" CHECK ("file_deleted_at" IS NULL OR ("file_key" IS NOT NULL AND "status" IN ('failed', 'expired')))
);
--> statement-breakpoint
CREATE INDEX "customer_exports_creator_idx" ON "customer_exports" USING btree ("tenant_id", "created_by", "created_at");
--> statement-breakpoint
ALTER TABLE "customer_exports" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_exports" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_exports" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_exports" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "customer_exports" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("status", "file_key", "file_expires_at", "file_deleted_at", "failure_code", "completed_at", "version", "updated_at") ON TABLE "customer_exports" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_exports" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
ALTER TABLE "customers" DROP CONSTRAINT "customers_source";
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_source" CHECK ("source" IN ('zalo', 'manual', 'booking', 'import'));
