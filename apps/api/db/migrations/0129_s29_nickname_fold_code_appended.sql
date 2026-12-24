-- S29-01. Hand-written, journal entry only. Keeping a customer code inside the cut text (0126-0128)
-- kept leaving ways to probe a phone. Now: the 0125 cut of every run of 7+ digits, then the first
-- customer code (2-3 capitals and at most 4 digits) appended as its own word. By construction no more
-- than those 4 digits of any number can ever be searched.
-- PostgreSQL 16 cannot change a generation expression: drop and add (rewrites customers, pilot size).
-- Rollback (spa_migrator): re-create the column with the expression of 0125.
ALTER TABLE "customers" DROP COLUMN "nickname_fold";
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "nickname_fold" text GENERATED ALWAYS AS (public.customer_name_fold(regexp_replace(regexp_replace(nickname, '[0-9]([^[:alnum:]]*[0-9]){6,}', ' ', 'g'), '\s+', ' ', 'g') || COALESCE(' ' || substring(nickname from '(?:^|[^[:alnum:]])([[:upper:]]{2,3}[0-9]{1,4})(?![0-9])'), ''))) STORED;
--> statement-breakpoint
CREATE INDEX "customers_nickname_idx" ON "customers" USING btree ("tenant_id", "nickname_fold" text_pattern_ops) WHERE "customers"."merged_into_id" IS NULL;
