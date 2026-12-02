-- S8-04a; CLAUDE.md invariants 1, 8 and 9; erd.md §§2.4 and 17.
-- Adds append-only stock documents, auto-deduction claims, pending issues/resolutions and the
-- completed appointment history lookup. New tables are empty; tenant-leading FKs, forced RLS,
-- restricted grants and append-only guards are installed atomically for the one-transaction migrator.
-- Rollback before dependent migrations: BEGIN; DROP INDEX appointment_status_history_completed_idx;
-- DROP TABLE stock_pending_issue_resolutions; DROP TABLE stock_pending_issues;
-- DROP TABLE stock_auto_deduction_claims; DROP TABLE stock_documents; COMMIT.
CREATE TABLE "stock_documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"dest_warehouse_id" uuid,
	"appointment_id" uuid,
	"reverses_document_id" uuid,
	"idempotency_key" text,
	"request_hash" text,
	"actor_kind" text NOT NULL,
	"created_by" uuid,
	"reason_code" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "stock_documents_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "stock_documents_code_key" UNIQUE ("tenant_id", "code"),
	CONSTRAINT "stock_documents_warehouse_fk" FOREIGN KEY ("tenant_id", "warehouse_id") REFERENCES "public"."warehouses" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_documents_dest_warehouse_fk" FOREIGN KEY ("tenant_id", "dest_warehouse_id") REFERENCES "public"."warehouses" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_documents_appointment_fk" FOREIGN KEY ("tenant_id", "appointment_id") REFERENCES "public"."appointments" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_documents_reverses_fk" FOREIGN KEY ("tenant_id", "reverses_document_id") REFERENCES "public"."stock_documents" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_documents_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_documents_code_length" CHECK (char_length("code") BETWEEN 1 AND 30),
	CONSTRAINT "stock_documents_kind" CHECK ("kind" IN ('receipt', 'sale_issue', 'consumption', 'transfer', 'stocktake', 'disposal', 'reversal')),
	CONSTRAINT "stock_documents_source" CHECK ("source" IN ('manual', 'auto_deduct', 'auto_retry', 'purchase_receipt')),
	CONSTRAINT "stock_documents_auto_source" CHECK ("source" NOT IN ('auto_deduct', 'auto_retry') OR ("kind" = 'consumption' AND "appointment_id" IS NOT NULL)),
	CONSTRAINT "stock_documents_purchase_source" CHECK ("source" <> 'purchase_receipt' OR "kind" = 'receipt'),
	CONSTRAINT "stock_documents_dest_rule" CHECK (("kind" = 'transfer') = ("dest_warehouse_id" IS NOT NULL)),
	CONSTRAINT "stock_documents_dest_distinct" CHECK ("dest_warehouse_id" IS NULL OR "dest_warehouse_id" <> "warehouse_id"),
	CONSTRAINT "stock_documents_appointment_rule" CHECK ("appointment_id" IS NULL OR "kind" = 'consumption'),
	CONSTRAINT "stock_documents_reversal_rule" CHECK (("kind" = 'reversal') = ("reverses_document_id" IS NOT NULL)),
	CONSTRAINT "stock_documents_idempotency_key_length" CHECK ("idempotency_key" IS NULL OR char_length("idempotency_key") BETWEEN 1 AND 100),
	CONSTRAINT "stock_documents_request_hash_length" CHECK ("request_hash" IS NULL OR char_length("request_hash") BETWEEN 1 AND 100),
	CONSTRAINT "stock_documents_idempotency_pair" CHECK (("idempotency_key" IS NULL) = ("request_hash" IS NULL)),
	CONSTRAINT "stock_documents_actor_kind" CHECK ("actor_kind" IN ('user', 'system')),
	CONSTRAINT "stock_documents_actor_pair" CHECK (("actor_kind" = 'user') = ("created_by" IS NOT NULL)),
	CONSTRAINT "stock_documents_reason_code_length" CHECK ("reason_code" IS NULL OR char_length("reason_code") <= 40),
	CONSTRAINT "stock_documents_note_length" CHECK ("note" IS NULL OR char_length("note") <= 500)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "stock_documents_reverses_key" ON "stock_documents" USING btree ("tenant_id", "reverses_document_id") WHERE "reverses_document_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "stock_documents_idempotency_key" ON "stock_documents" USING btree ("tenant_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "stock_documents_auto_deduct_key" ON "stock_documents" USING btree ("tenant_id", "appointment_id") WHERE "source" = 'auto_deduct';
--> statement-breakpoint
CREATE INDEX "stock_documents_created_idx" ON "stock_documents" USING btree ("tenant_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "stock_documents_warehouse_idx" ON "stock_documents" USING btree ("tenant_id", "warehouse_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "stock_documents_dest_idx" ON "stock_documents" USING btree ("tenant_id", "dest_warehouse_id") WHERE "dest_warehouse_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "stock_documents_appointment_idx" ON "stock_documents" USING btree ("tenant_id", "appointment_id") WHERE "appointment_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "stock_documents" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stock_documents" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "stock_documents" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "stock_documents" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "stock_documents" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "code", "kind", "source", "warehouse_id", "dest_warehouse_id", "appointment_id", "reverses_document_id", "idempotency_key", "request_hash", "actor_kind", "created_by", "reason_code", "note") ON TABLE "stock_documents" TO spa_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "stock_documents" FROM spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."stock_documents" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."stock_documents" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "stock_auto_deduction_claims" (
	"tenant_id" uuid NOT NULL,
	"appointment_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "stock_auto_deduction_claims_pkey" PRIMARY KEY ("tenant_id", "appointment_id"),
	CONSTRAINT "stock_auto_deduction_claims_appointment_fk" FOREIGN KEY ("tenant_id", "appointment_id") REFERENCES "public"."appointments" ("tenant_id", "id") ON DELETE RESTRICT
);
--> statement-breakpoint
ALTER TABLE "stock_auto_deduction_claims" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stock_auto_deduction_claims" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "stock_auto_deduction_claims" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "stock_auto_deduction_claims" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "stock_auto_deduction_claims" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("tenant_id", "appointment_id") ON TABLE "stock_auto_deduction_claims" TO spa_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "stock_auto_deduction_claims" FROM spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."stock_auto_deduction_claims" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."stock_auto_deduction_claims" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "stock_pending_issues" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"appointment_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"warehouse_id" uuid,
	"shortage_quantity" numeric(14,3) NOT NULL,
	"reason_code" text NOT NULL,
	"source_document_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "stock_pending_issues_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "stock_pending_issues_appointment_product_key" UNIQUE ("tenant_id", "appointment_id", "product_id"),
	CONSTRAINT "stock_pending_issues_appointment_fk" FOREIGN KEY ("tenant_id", "appointment_id") REFERENCES "public"."appointments" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_pending_issues_product_fk" FOREIGN KEY ("tenant_id", "product_id") REFERENCES "public"."products" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_pending_issues_warehouse_fk" FOREIGN KEY ("tenant_id", "warehouse_id") REFERENCES "public"."warehouses" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_pending_issues_source_document_fk" FOREIGN KEY ("tenant_id", "source_document_id") REFERENCES "public"."stock_documents" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_pending_issues_shortage_positive" CHECK ("shortage_quantity" > 0),
	CONSTRAINT "stock_pending_issues_reason_code" CHECK ("reason_code" IN ('insufficient_stock', 'no_default_warehouse')),
	CONSTRAINT "stock_pending_issues_reason_shape" CHECK (("reason_code" = 'no_default_warehouse' AND "warehouse_id" IS NULL AND "source_document_id" IS NULL) OR ("reason_code" = 'insufficient_stock' AND "warehouse_id" IS NOT NULL AND "source_document_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "stock_pending_issues_created_idx" ON "stock_pending_issues" USING btree ("tenant_id", "created_at" DESC);
--> statement-breakpoint
ALTER TABLE "stock_pending_issues" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stock_pending_issues" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "stock_pending_issues" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "stock_pending_issues" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "stock_pending_issues" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "appointment_id", "product_id", "warehouse_id", "shortage_quantity", "reason_code", "source_document_id") ON TABLE "stock_pending_issues" TO spa_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "stock_pending_issues" FROM spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."stock_pending_issues" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."stock_pending_issues" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "stock_pending_issue_resolutions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"pending_issue_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"document_id" uuid,
	"reason" text,
	"actor_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "stock_pending_issue_resolutions_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "stock_pending_issue_resolutions_pending_issue_key" UNIQUE ("tenant_id", "pending_issue_id"),
	CONSTRAINT "stock_pending_issue_resolutions_pending_issue_fk" FOREIGN KEY ("tenant_id", "pending_issue_id") REFERENCES "public"."stock_pending_issues" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_pending_issue_resolutions_document_fk" FOREIGN KEY ("tenant_id", "document_id") REFERENCES "public"."stock_documents" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_pending_issue_resolutions_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE RESTRICT,
	CONSTRAINT "stock_pending_issue_resolutions_outcome" CHECK ("outcome" IN ('retried', 'dismissed')),
	CONSTRAINT "stock_pending_issue_resolutions_document_rule" CHECK (("outcome" = 'retried') = ("document_id" IS NOT NULL)),
	CONSTRAINT "stock_pending_issue_resolutions_reason_length" CHECK ("reason" IS NULL OR char_length("reason") <= 500),
	CONSTRAINT "stock_pending_issue_resolutions_reason_required" CHECK ("outcome" <> 'dismissed' OR "reason" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "stock_pending_issue_resolutions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stock_pending_issue_resolutions" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "stock_pending_issue_resolutions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "stock_pending_issue_resolutions" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "stock_pending_issue_resolutions" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "pending_issue_id", "outcome", "document_id", "reason", "actor_user_id") ON TABLE "stock_pending_issue_resolutions" TO spa_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "stock_pending_issue_resolutions" FROM spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."stock_pending_issue_resolutions" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."stock_pending_issue_resolutions" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE INDEX "appointment_status_history_completed_idx" ON "appointment_status_history" USING btree ("tenant_id", "created_at") WHERE "to_status" = 'completed';
