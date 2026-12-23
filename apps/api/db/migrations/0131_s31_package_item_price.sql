-- S31-01 (erd.md §18; CLAUDE.md invariants 1 and 2; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot (customer_package_items has no Drizzle schema), only a journal
-- entry. price_vnd is the total of one line of a custom package (not a per-session price); NULL for
-- catalogue packages and lines without a price. spa_app may set it on INSERT only, never UPDATE it.
-- RLS and policy of 0108 are unchanged.
-- Safe in the migrator's single transaction: nullable column without default (no rewrite), a CHECK
-- every existing NULL row passes, no enum value.
-- Rollback (spa_migrator): ALTER TABLE customer_package_items DROP COLUMN price_vnd;
ALTER TABLE "customer_package_items" ADD COLUMN "price_vnd" bigint;
--> statement-breakpoint
ALTER TABLE "customer_package_items" ADD CONSTRAINT "customer_package_items_price_check" CHECK ("price_vnd" IS NULL OR "price_vnd" BETWEEN 0 AND 2147483647);
--> statement-breakpoint
GRANT INSERT ("price_vnd") ON TABLE "customer_package_items" TO spa_app;
