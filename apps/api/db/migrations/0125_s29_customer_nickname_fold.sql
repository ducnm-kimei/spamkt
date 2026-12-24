-- S29-01 (docs/plan/erd.md; tenant-data, db-migration). Hand-written, journal entry only.
-- Search customers by the Zalo alias (tên gợi nhớ). Staff often type phone numbers into an alias, so
-- every run of 7 or more digits is cut out before folding: otherwise searching digit by digit would
-- reveal a number the caller may only see masked (invariant 7). Phone search stays on the identity.
-- Rewrites customers under ACCESS EXCLUSIVE (pilot size), like 0044.
-- Rollback (spa_migrator): ALTER TABLE customers DROP COLUMN nickname_fold;
ALTER TABLE "customers" ADD COLUMN "nickname_fold" text GENERATED ALWAYS AS (public.customer_name_fold(regexp_replace(regexp_replace(nickname, '[0-9]([^[:alnum:]]*[0-9]){6,}', ' ', 'g'), '\s+', ' ', 'g'))) STORED;
--> statement-breakpoint
CREATE INDEX "customers_nickname_idx" ON "customers" USING btree ("tenant_id", "nickname_fold" text_pattern_ops) WHERE "customers"."merged_into_id" IS NULL;
