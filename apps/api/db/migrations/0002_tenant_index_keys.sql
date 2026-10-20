-- Hand-edited: the tenant FK that drizzle-kit emits as a separate ALTER TABLE ... ADD CONSTRAINT is
-- declared inside CREATE TABLE instead (same constraint, same name, matching the snapshot), as in
-- 0001: adding a FK to an existing table validates it with a query on "tenants", whose FORCE RLS
-- policy fails without tenant context (42704).
CREATE TABLE "tenant_index_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"master_key_version" integer NOT NULL,
	"master_key_kcv" text NOT NULL,
	"wrapped_index_key_enc" "bytea" NOT NULL,
	"index_key_kcv" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_index_keys_tenant_id_key" UNIQUE("tenant_id"),
	CONSTRAINT "tenant_index_keys_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "tenant_index_keys_master_key_version_positive" CHECK ("tenant_index_keys"."master_key_version" > 0),
	CONSTRAINT "tenant_index_keys_master_key_kcv_hex" CHECK ("tenant_index_keys"."master_key_kcv" ~ '^[0-9a-f]{16}$'),
	CONSTRAINT "tenant_index_keys_index_key_kcv_hex" CHECK ("tenant_index_keys"."index_key_kcv" ~ '^[0-9a-f]{16}$'),
	CONSTRAINT "tenant_index_keys_wrapped_index_key_present" CHECK (octet_length("tenant_index_keys"."wrapped_index_key_enc") > 0),
	CONSTRAINT "tenant_index_keys_tenant_fk" FOREIGN KEY ("tenant_id","tenant_id") REFERENCES "public"."tenants"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "tenant_index_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_index_keys" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
-- ===== Hand-written below (CLAUDE.md invariants 1 and 7, tenant-data skill, S0-06e). drizzle-kit
-- generated the ENABLE RLS and tenant_isolation policy above from src/db/schema; FORCE, the GRANT
-- and the trigger are not expressible there. The whole file runs in the migration's single
-- transaction, so the table never exists without its protections.
ALTER TABLE "tenant_index_keys" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Explicit per-table grant, nothing else: SELECT and INSERT. A tenant's index key is written once
-- and never replaced (a new key would change every stored blind index of the tenant), so spa_app
-- gets no UPDATE (not even per column: unlike DEKs there is no in-place rewrap; a historical master
-- key is retained instead), no DELETE, no TRUNCATE (it bypasses RLS), REFERENCES or TRIGGER. The
-- REVOKE is explicit so a reader does not have to know that nothing was granted before.
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE "tenant_index_keys" FROM spa_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "tenant_index_keys" TO spa_app;
--> statement-breakpoint
-- Immutable for every role, the owner included (defense in depth over the grant, same pattern as
-- tenant_encryption_keys.dek_kcv in 0001). Not SECURITY DEFINER.
CREATE FUNCTION "tenant_index_keys_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'tenant_index_keys rows are immutable' USING ERRCODE = '42501'; END $$;
--> statement-breakpoint
CREATE TRIGGER "tenant_index_keys_immutable" BEFORE UPDATE OR DELETE ON "tenant_index_keys" FOR EACH ROW
	EXECUTE FUNCTION "tenant_index_keys_immutable"();
--> statement-breakpoint
CREATE TRIGGER "tenant_index_keys_no_truncate" BEFORE TRUNCATE ON "tenant_index_keys" FOR EACH STATEMENT
	EXECUTE FUNCTION "tenant_index_keys_immutable"();
