-- Match import (docs/plan/customer-import-match-spec.md §6; Q-66; CLAUDE.md invariants 1, 2, 7).
-- Hand-written, journal entry only (as 0123, 0141).
-- customer_imports.kind: 'create' (S7-14, unchanged) or 'match' (fills customers that already exist).
-- customer_import_rows: one decision per file row of a match import. Ids, codes and field NAMES only:
-- never a name, phone, code or address of the file, which is itself deleted after 7 days.
-- Forced tenant RLS, narrow spa_app column grants, no DELETE, no other role.
-- Safe in the migrator's single transaction: a constant default (no rewrite) and a new empty table;
-- creating its foreign keys briefly locks customer_imports and customers.
-- Rollback (spa_migrator): DROP TABLE customer_import_rows; ALTER TABLE customer_imports DROP COLUMN kind.
ALTER TABLE "customer_imports" ADD COLUMN "kind" text DEFAULT 'create' NOT NULL;
--> statement-breakpoint
ALTER TABLE "customer_imports" ADD CONSTRAINT "customer_imports_kind" CHECK ("kind" IN ('create', 'match'));
--> statement-breakpoint
CREATE TABLE "customer_import_rows" (
	"tenant_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"row_number" integer NOT NULL,
	"outcome" text NOT NULL,
	"matched_by" text,
	"reason" text,
	"customer_id" uuid,
	"hint_customer_id" uuid,
	"filled_fields" text[] DEFAULT '{}' NOT NULL,
	"kept_fields" text[] DEFAULT '{}' NOT NULL,
	"warning" text,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_import_rows_pkey" PRIMARY KEY ("tenant_id", "import_id", "row_number"),
	CONSTRAINT "customer_import_rows_import_fk" FOREIGN KEY ("tenant_id", "import_id") REFERENCES "public"."customer_imports" ("tenant_id", "id"),
	CONSTRAINT "customer_import_rows_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id"),
	CONSTRAINT "customer_import_rows_hint_fk" FOREIGN KEY ("tenant_id", "hint_customer_id") REFERENCES "public"."customers" ("tenant_id", "id"),
	CONSTRAINT "customer_import_rows_row_number" CHECK ("row_number" BETWEEN 2 AND 1048576),
	CONSTRAINT "customer_import_rows_outcome" CHECK ("outcome" IN ('matched', 'unmatched')),
	CONSTRAINT "customer_import_rows_matched_by" CHECK ("matched_by" IN ('phone_name', 'code_name', 'unique_name')),
	CONSTRAINT "customer_import_rows_reason" CHECK ("reason" IN ('not_found', 'name_many', 'name_conflict', 'name_duplicate_in_file', 'duplicate_in_file', 'name_mismatch', 'code_many', 'phone_many', 'code_phone_conflict', 'customer_claimed_twice', 'name_only', 'row_invalid', 'changed')),
	CONSTRAINT "customer_import_rows_matched_shape" CHECK (("outcome" = 'matched') = ("matched_by" IS NOT NULL) AND ("outcome" = 'matched') = ("customer_id" IS NOT NULL) AND ("outcome" = 'matched') = ("reason" IS NULL)),
	CONSTRAINT "customer_import_rows_hint_shape" CHECK ("hint_customer_id" IS NULL OR "outcome" = 'unmatched'),
	CONSTRAINT "customer_import_rows_applied_shape" CHECK ("applied_at" IS NULL OR "outcome" = 'matched'),
	CONSTRAINT "customer_import_rows_filled_fields" CHECK ("filled_fields" <@ ARRAY['customer_code', 'full_name', 'phone', 'address', 'birth_date', 'gender']),
	CONSTRAINT "customer_import_rows_kept_fields" CHECK ("kept_fields" <@ ARRAY['customer_code', 'full_name', 'phone', 'address', 'birth_date', 'gender']),
	CONSTRAINT "customer_import_rows_warning" CHECK ("warning" IN ('phone_invalid', 'field_invalid', 'phone_taken'))
);
--> statement-breakpoint
CREATE INDEX "customer_import_rows_outcome_idx" ON "customer_import_rows" USING btree ("tenant_id", "import_id", "outcome", "row_number");
--> statement-breakpoint
CREATE INDEX "customer_import_rows_customer_idx" ON "customer_import_rows" USING btree ("tenant_id", "customer_id") WHERE "customer_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "customer_import_rows_hint_idx" ON "customer_import_rows" USING btree ("tenant_id", "hint_customer_id") WHERE "hint_customer_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "customer_import_rows" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_import_rows" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_import_rows" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_import_rows" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "customer_import_rows" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("outcome", "matched_by", "reason", "customer_id", "hint_customer_id", "filled_fields", "kept_fields", "warning", "applied_at", "updated_at") ON TABLE "customer_import_rows" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_import_rows" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
