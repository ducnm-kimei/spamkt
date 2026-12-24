-- S29-01. Hand-written, journal entry only. 0127 could start its cut in the middle of a phone and
-- leave the first digits searchable. Instead: mark a customer code (2-3 capitals and up to 4 digits)
-- so no cut starts inside it, then cut every run of 7+ digits as 0125 did, then drop the mark.
-- PostgreSQL 16 cannot change a generation expression: drop and add (rewrites customers, pilot size).
-- Rollback (spa_migrator): re-create the column with the expression of 0125.
ALTER TABLE "customers" DROP COLUMN "nickname_fold";
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "nickname_fold" text GENERATED ALWAYS AS (public.customer_name_fold(regexp_replace(replace(regexp_replace(regexp_replace(nickname, '(^|[^[:alnum:]])([[:upper:]]{2,3}[0-9]{1,4})(?![0-9])(?![^[:alnum:]]*[0-9]{3}(?![0-9/]))', '\1\2ƶ', 'g'), '[0-9]([^[:alnum:]]*[0-9]){6,}', ' ', 'g'), 'ƶ', ''), '\s+', ' ', 'g'))) STORED;
--> statement-breakpoint
CREATE INDEX "customers_nickname_idx" ON "customers" USING btree ("tenant_id", "nickname_fold" text_pattern_ops) WHERE "customers"."merged_into_id" IS NULL;
