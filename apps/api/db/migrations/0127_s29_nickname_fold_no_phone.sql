-- S29-01. Hand-written, journal entry only. 0126 let a phone glued to a word through (Linh84912 345
-- 678), so it could be probed digit by digit. Cut phone shaped runs (0 and 8 more digits) first, which
-- keeps the code before them (KH3682 0354 599 495), then every run of 7+ digits as 0125 did.
-- PostgreSQL 16 cannot change a generation expression: drop and add (rewrites customers, pilot size).
-- Rollback (spa_migrator): re-create the column with the expression of 0125.
ALTER TABLE "customers" DROP COLUMN "nickname_fold";
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "nickname_fold" text GENERATED ALWAYS AS (public.customer_name_fold(regexp_replace(regexp_replace(regexp_replace(nickname, '(^|[^0-9])0[0-9]([^[:alnum:]]*[0-9]){7,}', '\1 ', 'g'), '[0-9]([^[:alnum:]]*[0-9]){6,}', ' ', 'g'), '\s+', ' ', 'g'))) STORED;
--> statement-breakpoint
CREATE INDEX "customers_nickname_idx" ON "customers" USING btree ("tenant_id", "nickname_fold" text_pattern_ops) WHERE "customers"."merged_into_id" IS NULL;
