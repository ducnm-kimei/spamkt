-- S11-02a; CLAUDE.md invariants 1 and 7; erd.md §18: customer app accounts and their credentials.
-- Hand-written migration, no snapshot, as required by the phase's schema contract.
-- New empty tables, inline tenant-leading FKs and atomic RLS/grants are safe in a pending batch.
-- Trigger functions already exist (0014, 0016, 0043, 0044); no data backfill or nontransactional
-- operation. Migration journal prevents reapplication.
-- Rollback: DROP TABLE customer_credentials; DROP TABLE customer_accounts;
CREATE TABLE "customer_accounts" (
 "id" uuid PRIMARY KEY NOT NULL,
 "tenant_id" uuid NOT NULL,
 "phone_enc" bytea NOT NULL,
 "phone_bidx" bytea NOT NULL,
 "key_version" integer NOT NULL,
 "phone_verified_at" timestamptz NOT NULL,
 "customer_id" uuid NOT NULL,
 "terms_accepted_at" timestamptz NOT NULL,
 "terms_version" text NOT NULL,
 "created_at" timestamptz NOT NULL DEFAULT now(),
 "updated_at" timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT "customer_accounts_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
 CONSTRAINT "customer_accounts_phone_key" UNIQUE ("tenant_id", "phone_bidx"),
 CONSTRAINT "customer_accounts_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id") ON DELETE RESTRICT,
 CONSTRAINT "customer_accounts_phone_envelope" CHECK (octet_length(phone_enc) BETWEEN 33 AND 16416),
 CONSTRAINT "customer_accounts_phone_bidx_length" CHECK (octet_length(phone_bidx) = 32),
 CONSTRAINT "customer_accounts_key_version_positive" CHECK (key_version >= 1),
 CONSTRAINT "customer_accounts_terms_version_length" CHECK (char_length(terms_version) BETWEEN 1 AND 50)
);
--> statement-breakpoint
CREATE INDEX "customer_accounts_customer_idx" ON "customer_accounts" ("tenant_id", "customer_id");
--> statement-breakpoint
ALTER TABLE "customer_accounts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_accounts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_accounts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_accounts" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT (id, tenant_id, phone_enc, phone_bidx, key_version, phone_verified_at, customer_id, terms_accepted_at, terms_version, created_at, updated_at),
 INSERT (id, tenant_id, phone_enc, phone_bidx, key_version, phone_verified_at, customer_id, terms_accepted_at, terms_version),
 UPDATE (customer_id, updated_at)
 ON TABLE "customer_accounts" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_accounts" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TRIGGER "keys_final" BEFORE UPDATE ON "public"."customer_accounts" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_column_change"('id', 'tenant_id', 'phone_enc', 'phone_bidx', 'key_version', 'phone_verified_at', 'terms_accepted_at', 'terms_version');
--> statement-breakpoint
CREATE TRIGGER "customer_follows_merge" BEFORE UPDATE OF "customer_id" ON "public"."customer_accounts" FOR EACH ROW EXECUTE FUNCTION "public"."customer_follows_merge"();
--> statement-breakpoint
CREATE TABLE "customer_credentials" (
 "tenant_id" uuid NOT NULL,
 "customer_account_id" uuid NOT NULL,
 "password_hash" text NOT NULL,
 "password_changed_at" timestamptz NOT NULL DEFAULT now(),
 "failed_count" integer NOT NULL DEFAULT 0,
 "locked_until" timestamptz,
 "lockout_level" smallint NOT NULL DEFAULT 0,
 "created_at" timestamptz NOT NULL DEFAULT now(),
 "updated_at" timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT "customer_credentials_pkey" PRIMARY KEY ("tenant_id", "customer_account_id"),
 CONSTRAINT "customer_credentials_account_fk" FOREIGN KEY ("tenant_id", "customer_account_id") REFERENCES "public"."customer_accounts" ("tenant_id", "id") ON DELETE RESTRICT,
 CONSTRAINT "customer_credentials_password_hash_argon2id" CHECK (password_hash LIKE '$argon2id$%'),
 CONSTRAINT "customer_credentials_failed_count_nonnegative" CHECK (failed_count >= 0),
 CONSTRAINT "customer_credentials_lockout_level_range" CHECK (lockout_level BETWEEN 0 AND 20)
);
--> statement-breakpoint
ALTER TABLE "customer_credentials" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_credentials" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_credentials" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_credentials" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT (tenant_id, customer_account_id, password_hash, password_changed_at, failed_count, locked_until, lockout_level, created_at, updated_at),
 INSERT (tenant_id, customer_account_id, password_hash),
 UPDATE (password_hash, failed_count, locked_until, lockout_level, updated_at)
 ON TABLE "customer_credentials" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_credentials" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TRIGGER "password_changed_at" BEFORE INSERT OR UPDATE ON "public"."customer_credentials" FOR EACH ROW EXECUTE FUNCTION "public"."user_credentials_password_changed_at"();
