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
-- Explicit per-table grant, same as tenant_encryption_keys (owner decision 1(a) on #79, mirroring
-- #39): SELECT and INSERT, plus UPDATE of the rewrap columns only, so a master-key change job can
-- rewrap the index key in place. No UPDATE of id, tenant_id, index_key_kcv or created_at: the index
-- key itself is never replaced (a new key would change every stored blind index of the tenant). No
-- DELETE: removing the key makes every blind index of the tenant unusable. No TRUNCATE (it bypasses
-- RLS), REFERENCES or TRIGGER. The REVOKE is explicit so a reader does not have to know that nothing
-- was granted before.
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE "tenant_index_keys" FROM spa_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "tenant_index_keys" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("wrapped_index_key_enc", "master_key_version", "master_key_kcv", "updated_at") ON TABLE "tenant_index_keys" TO spa_app;
--> statement-breakpoint
-- One BEFORE UPDATE trigger guards every UPDATE, for every role, the owner included (defense in
-- depth over the column grant, same pattern as dek_kcv in 0001). Not SECURITY DEFINER.
--   * The identity of the key (id, tenant_id, index_key_kcv, created_at) is immutable: 42501.
--   * The wrap columns change only as one consistent rewrap: master_key_version strictly increases
--     AND wrapped_index_key_enc AND master_key_kcv both change, all in the same UPDATE. Otherwise
--     (version-only, kcv-only or ciphertext-only change, same or lower version) 23514. So spa_app's
--     column grant cannot desynchronise the wrapped key from the master key that wrapped it, nor
--     roll a row back to an older master version.
--   * An UPDATE that changes none of these columns (e.g. only updated_at, or a no-op SET) is allowed:
--     the WHEN clause does not fire, and updated_at carries no key material.
-- Only UPDATE is guarded: the owner (spa_migrator) can still DELETE a row, e.g. before deleting its
-- tenant, as with tenant_encryption_keys.
CREATE FUNCTION "tenant_index_keys_guard_update"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."tenant_id" IS DISTINCT FROM OLD."tenant_id"
		OR NEW."index_key_kcv" IS DISTINCT FROM OLD."index_key_kcv" OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
		RAISE EXCEPTION 'tenant_index_keys identity columns are immutable' USING ERRCODE = '42501';
	END IF;
	IF NOT (NEW."master_key_version" > OLD."master_key_version"
		AND NEW."wrapped_index_key_enc" IS DISTINCT FROM OLD."wrapped_index_key_enc"
		AND NEW."master_key_kcv" IS DISTINCT FROM OLD."master_key_kcv") THEN
		RAISE EXCEPTION 'tenant_index_keys rewrap must raise master_key_version and replace wrapped_index_key_enc and master_key_kcv together' USING ERRCODE = '23514';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "tenant_index_keys_guard_update" BEFORE UPDATE ON "tenant_index_keys" FOR EACH ROW
	WHEN (NEW."id" IS DISTINCT FROM OLD."id" OR NEW."tenant_id" IS DISTINCT FROM OLD."tenant_id"
		OR NEW."index_key_kcv" IS DISTINCT FROM OLD."index_key_kcv" OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
		OR NEW."master_key_version" IS DISTINCT FROM OLD."master_key_version"
		OR NEW."wrapped_index_key_enc" IS DISTINCT FROM OLD."wrapped_index_key_enc"
		OR NEW."master_key_kcv" IS DISTINCT FROM OLD."master_key_kcv")
	EXECUTE FUNCTION "tenant_index_keys_guard_update"();
