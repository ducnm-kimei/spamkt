-- S31-06 (erd.md, customer_packages; CLAUDE.md invariant 1; tenant-data and db-migration skills).
-- Hand-written, no drizzle snapshot (the package tables have no Drizzle schema), only a journal entry.
-- Reminder markers of a customer package: when the daily package job recorded `package.expiring` for
-- the 7-day and the 1-day mark (null = not yet). They make each mark happen at most once per package.
-- RLS and policies of 0108 are unchanged; spa_app gains only UPDATE on the two columns (no INSERT).
-- Safe in the migrator's single transaction: two nullable columns without default (no rewrite), no
-- CHECK, index, enum value, FK or backfill.
-- IF NOT EXISTS: this file was first numbered 0135; a task database that applied it then runs it
-- again under its new `when`. The GRANT is repeatable.
-- Rollback (spa_migrator, one transaction): ALTER TABLE customer_packages DROP COLUMN expiring_1_at,
-- DROP COLUMN expiring_7_at (drops their grant).
ALTER TABLE "customer_packages" ADD COLUMN IF NOT EXISTS "expiring_7_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "customer_packages" ADD COLUMN IF NOT EXISTS "expiring_1_at" timestamp with time zone;
--> statement-breakpoint
GRANT UPDATE ("expiring_7_at", "expiring_1_at") ON TABLE "customer_packages" TO spa_app;
