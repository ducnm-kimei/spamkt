-- S4-05b; erd.md §2.2, §14; CLAUDE.md invariant 1; tenant-data and db-migration skills.
-- Hand-written, no snapshot (as 0030-0058). Optimistic lock column "version" (UPDATE ... WHERE
-- version = :v, 0 rows -> 409 VERSION_CONFLICT) of services, resources and
-- branch_booking_settings, which S4-02 (0052, 0053) created without one; the booking config API
-- (S4-05c-f) needs it. branch_booking_settings.version covers the settings row, the branch's
-- opening hours and its closures (one PUT). branch_services, branch_performers and staff_skills keep
-- no version (PUT replaces, last write wins).
-- Grants: spa_app gains column UPDATE of "version" only (SELECT, INSERT come from its table grant);
-- no right for spa_platform, spa_gateway or spa_relay; policies unchanged (tenant_isolation only).
-- Locks: ADD COLUMN with a constant DEFAULT is a catalog-only change on PostgreSQL 16 (no rewrite),
-- and the CHECK scans rows that all hold 1; each ALTER still takes a short ACCESS EXCLUSIVE lock.
-- The tables are new (S4-02) and small; no API writes them yet. No lock_timeout: no other migration
-- of the repo sets one at top level, and a SET LOCAL would leak into the later migrations of the
-- same run. Safe in one transaction: no enum, no CONCURRENTLY, no data change.
-- Rollback (as spa_migrator, one transaction): ALTER TABLE "services" DROP COLUMN "version";
-- ALTER TABLE "resources" DROP COLUMN "version"; ALTER TABLE "branch_booking_settings" DROP COLUMN
-- "version"; (drops the CHECK and the column grant with it).
ALTER TABLE "services" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_version_positive" CHECK ("services"."version" >= 1);
--> statement-breakpoint
GRANT UPDATE ("version") ON TABLE "services" TO spa_app;
--> statement-breakpoint
ALTER TABLE "resources" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "resources" ADD CONSTRAINT "resources_version_positive" CHECK ("resources"."version" >= 1);
--> statement-breakpoint
GRANT UPDATE ("version") ON TABLE "resources" TO spa_app;
--> statement-breakpoint
ALTER TABLE "branch_booking_settings" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "branch_booking_settings" ADD CONSTRAINT "branch_booking_settings_version_positive" CHECK ("branch_booking_settings"."version" >= 1);
--> statement-breakpoint
GRANT UPDATE ("version") ON TABLE "branch_booking_settings" TO spa_app;
