-- S3-04a; erd.md §2.1, §7 decisions 27, 30, 31, §13; CLAUDE.md invariants 1, 7, 8;
-- tenant-data and db-migration skills. Hand-written, no snapshot (as 0030-0045).
-- Clinical text is stored only as platform/crypto envelopes (_enc).
-- Both tables are append-only for every role including the owner.
-- Safe in one transaction: only new tables, indexes, triggers and GRANTs;
-- reuse the append-only function from 0042 and the existing refuse_truncate().
-- Rollback: BEGIN; DROP TABLE "customer_clinical_notes"; DROP TABLE "consents"; COMMIT;
CREATE TABLE "consents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"text_version" text NOT NULL,
	"method" text NOT NULL,
	"recorded_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "consents_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "consents_kind" CHECK ("kind" IN ('clinical_data')),
	CONSTRAINT "consents_status" CHECK ("status" IN ('granted','withdrawn')),
	CONSTRAINT "consents_method" CHECK ("method" IN ('staff_attested','customer_link','paper')),
	CONSTRAINT "consents_text_version_length" CHECK (char_length("text_version") BETWEEN 1 AND 40),
	CONSTRAINT "consents_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "consents_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "consents_recorded_by_fk" FOREIGN KEY ("tenant_id","recorded_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "consents" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "consents_latest_idx" ON "consents" USING btree ("tenant_id", "customer_id", "kind", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "consents_recorded_by_idx" ON "consents" USING btree ("tenant_id", "recorded_by");
--> statement-breakpoint
CREATE INDEX "consents_branch_idx" ON "consents" USING btree ("tenant_id", "branch_id");
--> statement-breakpoint
CREATE TABLE "customer_clinical_notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"body_enc" bytea NOT NULL,
	"key_version" integer NOT NULL,
	"author_user_id" uuid NOT NULL,
	"appointment_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "customer_clinical_notes_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "customer_clinical_notes_kind" CHECK ("kind" IN ('doctor_note','session_note')),
	CONSTRAINT "customer_clinical_notes_body_envelope" CHECK (octet_length("body_enc") BETWEEN 33 AND 16416),
	CONSTRAINT "customer_clinical_notes_key_version_positive" CHECK ("key_version" >= 1),
	CONSTRAINT "customer_clinical_notes_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_clinical_notes_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_clinical_notes_author_fk" FOREIGN KEY ("tenant_id","author_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "customer_clinical_notes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "customer_clinical_notes_customer_recent_idx" ON "customer_clinical_notes" USING btree ("tenant_id", "customer_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "customer_clinical_notes_author_idx" ON "customer_clinical_notes" USING btree ("tenant_id", "author_user_id");
--> statement-breakpoint
CREATE INDEX "customer_clinical_notes_branch_idx" ON "customer_clinical_notes" USING btree ("tenant_id", "branch_id");
--> statement-breakpoint
-- ===== Hand-written below. FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "consents" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "consents" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "consents" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "consents" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("branch_id", "customer_id", "id", "kind", "method", "recorded_by", "status", "tenant_id", "text_version") ON TABLE "consents" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."consents" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."consents" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_clinical_notes" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_clinical_notes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_clinical_notes" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_clinical_notes" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("appointment_id", "author_user_id", "body_enc", "branch_id", "customer_id", "id", "key_version", "kind", "tenant_id") ON TABLE "customer_clinical_notes" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."customer_clinical_notes" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_clinical_notes" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
