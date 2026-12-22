-- S29-01. Hand-written, journal entry only. 0125 cut a customer code together with the phone that
-- followed it (KH3682 0354 599 495 lost KH3682). Cut instead: unbroken runs of 7+ digits, separated
-- runs of 7+ digits that start a word, and phone shaped runs (0 and 8 more digits) anywhere.
-- PostgreSQL 16 cannot change a generation expression: drop and add (rewrites customers, pilot size).
-- Rollback (spa_migrator): re-create the column with the expression of 0125.
ALTER TABLE "customers" DROP COLUMN "nickname_fold";
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "nickname_fold" text GENERATED ALWAYS AS (public.customer_name_fold(regexp_replace(regexp_replace(regexp_replace(regexp_replace(nickname, '[0-9]{7,}', ' ', 'g'), '(^|[^[:alnum:]])[0-9]([^[:alnum:]]*[0-9]){6,}', '\1 ', 'g'), '(^|[^0-9])0[0-9]([^[:alnum:]]*[0-9]){7,}', '\1 ', 'g'), '\s+', ' ', 'g'))) STORED;
--> statement-breakpoint
CREATE INDEX "customers_nickname_idx" ON "customers" USING btree ("tenant_id", "nickname_fold" text_pattern_ops) WHERE "customers"."merged_into_id" IS NULL;
