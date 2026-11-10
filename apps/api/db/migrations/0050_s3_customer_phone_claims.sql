-- S3-11a; erd.md §2.1, §7 decisions 12, 29, 32, 33, §9; CLAUDE.md invariants 1, 5, 7, 8;
-- tenant-data and db-migration skills. Hand-written, no snapshot (as 0030-0049).
-- A row records that staff entered, on customer_id, a phone whose blind index value_bidx belongs
-- to another customer (the duplicate pair is computed at read time). Blind index only, never the
-- phone. Never written from a Zalo uid (invariant 5, Q-07).
-- Safe in one transaction: only new table, index, triggers and GRANTs.
-- Rollback: BEGIN; DROP TABLE "customer_phone_claims"; COMMIT; (loses the recorded duplicates,
-- no customer data).
CREATE TABLE "customer_phone_claims" (
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"value_bidx" bytea NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_phone_claims_pkey" PRIMARY KEY("tenant_id","customer_id","value_bidx"),
	CONSTRAINT "customer_phone_claims_bidx_length" CHECK (octet_length("value_bidx") = 32),
	CONSTRAINT "customer_phone_claims_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id"),
	CONSTRAINT "customer_phone_claims_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."users"("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "customer_phone_claims" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "customer_phone_claims_bidx_idx" ON "customer_phone_claims" USING btree ("tenant_id", "value_bidx");
--> statement-breakpoint
-- ===== FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "customer_phone_claims" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_phone_claims" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_phone_claims" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_phone_claims" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("tenant_id", "customer_id", "value_bidx", "created_by") ON TABLE "customer_phone_claims" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."customer_phone_claims" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_phone_claims" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
