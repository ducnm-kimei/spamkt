-- Hand-edited: the tenant FK that drizzle-kit emits as a separate ALTER TABLE ... ADD CONSTRAINT is
-- declared inside CREATE TABLE instead (same constraint, same name, matching the snapshot). Adding a
-- FK to an existing table makes PostgreSQL run a validation query on "tenants", whose FORCE RLS
-- policy then fails without tenant context (42704), so every later table referencing tenants must
-- do the same. A FK created with its table needs no validation.
CREATE TABLE "tenant_encryption_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"master_key_version" integer NOT NULL,
	"master_key_kcv" text NOT NULL,
	"wrapped_dek_enc" "bytea" NOT NULL,
	"dek_kcv" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_encryption_keys_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "tenant_encryption_keys_tenant_id_key_version_key" UNIQUE("tenant_id","key_version"),
	CONSTRAINT "tenant_encryption_keys_key_version_positive" CHECK ("tenant_encryption_keys"."key_version" > 0),
	CONSTRAINT "tenant_encryption_keys_master_key_version_positive" CHECK ("tenant_encryption_keys"."master_key_version" > 0),
	CONSTRAINT "tenant_encryption_keys_master_key_kcv_hex" CHECK ("tenant_encryption_keys"."master_key_kcv" ~ '^[0-9a-f]{16}$'),
	CONSTRAINT "tenant_encryption_keys_dek_kcv_hex" CHECK ("tenant_encryption_keys"."dek_kcv" ~ '^[0-9a-f]{16}$'),
	CONSTRAINT "tenant_encryption_keys_wrapped_dek_present" CHECK (octet_length("tenant_encryption_keys"."wrapped_dek_enc") > 0),
	CONSTRAINT "tenant_encryption_keys_tenant_fk" FOREIGN KEY ("tenant_id","tenant_id") REFERENCES "public"."tenants"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "tenant_encryption_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_encryption_keys" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
-- ===== Hand-written below (CLAUDE.md invariants 1 and 7, tenant-data skill). drizzle-kit generated
-- the ENABLE RLS and tenant_isolation policy above from src/db/schema; FORCE and the GRANT are not
-- expressible there. The whole file runs in the migration's single transaction, so the table never
-- exists without its protections.
-- FORCE applies the policy to the owner spa_migrator too (see 0000 for what that means for data
-- migrations).
ALTER TABLE "tenant_encryption_keys" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Explicit per-table grant (no default privileges; owner decision 20/10 on #39): SELECT and INSERT,
-- plus UPDATE of the rewrap columns only (master-key rewrapping, keyring follow-up #36). No DELETE:
-- removing a DEK makes its ciphertext unreadable. No UPDATE of id, tenant_id, key_version, dek_kcv
-- or created_at: a key version is immutable once written. No TRUNCATE (it bypasses RLS), REFERENCES
-- or TRIGGER.
GRANT SELECT, INSERT ON TABLE "tenant_encryption_keys" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("wrapped_dek_enc", "master_key_version", "master_key_kcv", "updated_at") ON TABLE "tenant_encryption_keys" TO spa_app;
--> statement-breakpoint
-- dek_kcv (owner decision 4b): immutable for every role, the owner included (defense in depth).
CREATE FUNCTION "tenant_encryption_keys_dek_kcv_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'tenant_encryption_keys.dek_kcv is immutable' USING ERRCODE = '42501'; END $$;
--> statement-breakpoint
CREATE TRIGGER "dek_kcv_immutable" BEFORE UPDATE ON "tenant_encryption_keys" FOR EACH ROW
	WHEN (NEW."dek_kcv" IS DISTINCT FROM OLD."dek_kcv") EXECUTE FUNCTION "tenant_encryption_keys_dek_kcv_immutable"();
