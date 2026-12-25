-- Upload a customer list into a segment (docs/plan/segment-import-spec.md; CLAUDE.md invariants 1, 5, 7).
-- Hand-written, journal entry only (as 0143, 0144). A match import may now feed one segment: rows the
-- file match does not find are looked up by phone on lookup_account_id, 25 an hour, by a job.
-- customer_import_rows still holds no phone, code or name of the file. While a person decides, the row
-- keeps what Zalo answered (found_uid, found_global_id, found_name); it is cleared once decided.
-- candidate_ids (written once, at the preview) are the customers who share the row's name: ids only.
-- The file of such a list may live up to 30 days (lookups take about 40 hours per 1,000 phones).
-- Safe in the migrator's single transaction: nullable columns or constant defaults (no rewrite); the
-- replaced CHECKs only add values or time, so every stored row passes.
-- The foreign keys validate row by row: the owner's SELECT is revoked and restored (as 0142), because
-- a query under FORCE RLS fails without a tenant.
-- Rollback (spa_migrator): DROP the new columns and restore the matched_by, reason, warning and file_expiry CHECKs of 0143 and 0073
-- (first delete the rows that use a new value).
ALTER TABLE "customer_imports"
  DROP CONSTRAINT "customer_imports_file_expiry",
  ADD COLUMN "lookup_account_id" uuid,
  ADD COLUMN "segment_id" uuid,
  ADD COLUMN "lookup_status" text,
  ADD CONSTRAINT "customer_imports_lookup_status" CHECK ("lookup_status" IN ('waiting', 'running', 'done', 'stopped')),
  ADD CONSTRAINT "customer_imports_segment_shape" CHECK (("segment_id" IS NULL) = ("lookup_status" IS NULL) AND ("segment_id" IS NULL) = ("lookup_account_id" IS NULL) AND ("segment_id" IS NULL OR "kind" = 'match')),
  ADD CONSTRAINT "customer_imports_file_expiry" CHECK ("file_expires_at" > "created_at" AND "file_expires_at" <= "created_at" + CASE WHEN "segment_id" IS NULL THEN interval '168 hours' ELSE interval '720 hours' END);
--> statement-breakpoint
REVOKE SELECT ON TABLE "customer_imports" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "customer_imports"
  ADD CONSTRAINT "customer_imports_lookup_account_fk" FOREIGN KEY ("tenant_id", "lookup_account_id") REFERENCES "public"."channel_accounts" ("tenant_id", "id");
--> statement-breakpoint
ALTER TABLE "customer_imports"
  ADD CONSTRAINT "customer_imports_segment_fk" FOREIGN KEY ("tenant_id", "segment_id") REFERENCES "public"."segments" ("tenant_id", "id");
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_imports" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "customer_imports_segment_idx" ON "customer_imports" USING btree ("tenant_id", "segment_id") WHERE "segment_id" IS NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("lookup_account_id", "segment_id", "lookup_status", "file_expires_at") ON TABLE "customer_imports" TO spa_app;
--> statement-breakpoint
ALTER TABLE "customer_import_rows"
  DROP CONSTRAINT "customer_import_rows_matched_by",
  DROP CONSTRAINT "customer_import_rows_reason",
  DROP CONSTRAINT "customer_import_rows_warning",
  ADD COLUMN "lookup_at" timestamp with time zone,
  ADD COLUMN "lookup_attempts" smallint DEFAULT 0 NOT NULL,
  ADD COLUMN "found_uid" text,
  ADD COLUMN "found_global_id" text,
  ADD COLUMN "found_name" text,
  ADD COLUMN "candidate_ids" uuid[],
  ADD CONSTRAINT "customer_import_rows_matched_by" CHECK ("matched_by" IN ('phone_name', 'code_name', 'unique_name', 'zalo_id', 'zalo_name', 'staff', 'created')),
  ADD CONSTRAINT "customer_import_rows_reason" CHECK ("reason" IN ('not_found', 'name_many', 'name_conflict', 'name_duplicate_in_file', 'duplicate_in_file', 'name_mismatch', 'code_many', 'phone_many', 'code_phone_conflict', 'customer_claimed_twice', 'name_only', 'row_invalid', 'changed', 'lookup_waiting', 'needs_review', 'zalo_not_found', 'lookup_failed')),
  ADD CONSTRAINT "customer_import_rows_warning" CHECK ("warning" IN ('phone_invalid', 'field_invalid', 'phone_taken', 'zalo_renamed')),
  ADD CONSTRAINT "customer_import_rows_candidates" CHECK (cardinality("candidate_ids") BETWEEN 2 AND 10 AND array_position("candidate_ids", NULL) IS NULL),
  ADD CONSTRAINT "customer_import_rows_found_shape" CHECK ("found_uid" IS NULL OR "reason" = 'needs_review'),
  ADD CONSTRAINT "customer_import_rows_found_pair" CHECK ("found_uid" IS NOT NULL OR ("found_global_id" IS NULL AND "found_name" IS NULL));
--> statement-breakpoint
CREATE INDEX "customer_import_rows_lookup_idx" ON "customer_import_rows" USING btree ("tenant_id", "lookup_at") WHERE "lookup_at" IS NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("lookup_at", "lookup_attempts", "found_uid", "found_global_id", "found_name") ON TABLE "customer_import_rows" TO spa_app;
