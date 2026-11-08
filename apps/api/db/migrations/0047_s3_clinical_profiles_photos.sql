-- S3-04b; erd.md §2.1, §7 decisions 27, 31, §13; CLAUDE.md invariants 1, 7;
-- tenant-data and db-migration skills. Hand-written, no snapshot (as 0030-0046).
-- Clinical text is stored only as platform/crypto envelopes (_enc).
-- Photos live in object storage under tenants/<tenant_id>/clinical/<customer_id>/;
-- the row holds only the key, never a URL.
-- Safe in one transaction: only new tables, indexes, triggers and GRANTs;
-- reuse the existing refuse_truncate().
-- Rollback: BEGIN; DROP TABLE "customer_clinical_photos"; DROP TABLE "customer_clinical_profiles"; COMMIT;
CREATE TABLE "customer_clinical_profiles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"skin_condition_enc" bytea,
	"allergies_enc" bytea,
	"contraindications_enc" bytea,
	"key_version" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_clinical_profiles_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "customer_clinical_profiles_customer_key" UNIQUE("tenant_id","customer_id"),
	CONSTRAINT "customer_clinical_profiles_skin_condition_envelope" CHECK ("skin_condition_enc" IS NULL OR octet_length("skin_condition_enc") BETWEEN 33 AND 16416),
	CONSTRAINT "customer_clinical_profiles_allergies_envelope" CHECK ("allergies_enc" IS NULL OR octet_length("allergies_enc") BETWEEN 33 AND 16416),
	CONSTRAINT "customer_clinical_profiles_contraindications_envelope" CHECK ("contraindications_enc" IS NULL OR octet_length("contraindications_enc") BETWEEN 33 AND 16416),
	CONSTRAINT "customer_clinical_profiles_key_version_positive" CHECK ("key_version" >= 1),
	CONSTRAINT "customer_clinical_profiles_version_positive" CHECK ("version" >= 1),
	CONSTRAINT "customer_clinical_profiles_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_clinical_profiles_updated_by_fk" FOREIGN KEY ("tenant_id","updated_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "customer_clinical_profiles" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "customer_clinical_profiles_updated_by_idx" ON "customer_clinical_profiles" USING btree ("tenant_id", "updated_by");
--> statement-breakpoint
CREATE TABLE "customer_clinical_photos" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"storage_key" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"taken_on" date,
	"uploaded_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_clinical_photos_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "customer_clinical_photos_storage_key" UNIQUE("tenant_id","storage_key"),
	CONSTRAINT "customer_clinical_photos_kind" CHECK ("kind" IN ('before','after')),
	CONSTRAINT "customer_clinical_photos_mime_type" CHECK ("mime_type" IN ('image/jpeg','image/png','image/heic')),
	CONSTRAINT "customer_clinical_photos_size" CHECK ("size_bytes" BETWEEN 1 AND 15728640),
	CONSTRAINT "customer_clinical_photos_storage_key_prefix" CHECK (storage_key LIKE 'tenants/' || tenant_id::text || '/clinical/' || customer_id::text || '/%' AND char_length(storage_key) <= 1024 AND position('..' IN storage_key) = 0),
	CONSTRAINT "customer_clinical_photos_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_clinical_photos_uploaded_by_fk" FOREIGN KEY ("tenant_id","uploaded_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "customer_clinical_photos" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "customer_clinical_photos_customer_recent_idx" ON "customer_clinical_photos" USING btree ("tenant_id", "customer_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "customer_clinical_photos_uploaded_by_idx" ON "customer_clinical_photos" USING btree ("tenant_id", "uploaded_by");
--> statement-breakpoint
-- ===== Hand-written below. FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "customer_clinical_profiles" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_clinical_profiles" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_clinical_profiles" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_clinical_profiles" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("allergies_enc", "contraindications_enc", "customer_id", "id", "key_version", "skin_condition_enc", "tenant_id", "updated_by") ON TABLE "customer_clinical_profiles" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("allergies_enc", "contraindications_enc", "key_version", "skin_condition_enc", "updated_at", "updated_by", "version") ON TABLE "customer_clinical_profiles" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_clinical_profiles" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_clinical_photos" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_clinical_photos" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_clinical_photos" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, DELETE ON TABLE "customer_clinical_photos" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("customer_id", "id", "kind", "mime_type", "size_bytes", "storage_key", "taken_on", "tenant_id", "uploaded_by") ON TABLE "customer_clinical_photos" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_clinical_photos" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
