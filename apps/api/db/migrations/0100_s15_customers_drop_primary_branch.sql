-- S15-07f (ADR 0003 M19 / M22; CLAUDE.md invariants 1 and 2; tenant-data and db-migration skills).
-- Hand-written, no snapshot (snapshots stop at 0029; same pattern as 0095 / 0098), only a journal
-- entry. Drops customers.primary_branch_id: a customer belongs to the tenant, not to a branch
-- (ADR 0003 M19), and S15-06e..S15-07e removed every reader and writer (API, shared contracts, web,
-- fixtures). Nullable since 0095 and NULL for every row written since S15-06e.
-- Drops, in order: the composite FK customers_primary_branch_fk (tenant_id, primary_branch_id) ->
--     branches (tenant_id, id), the indexes customers_primary_branch_idx and
--     customers_branch_recent_idx, then the column. customers_recent_idx (tenant_id, created_at DESC,
--     id DESC WHERE merged_into_id IS NULL) stays and serves the scope-all customer list.
-- Grants: the column UPDATE grants of 0033 / 0044 on primary_branch_id disappear with the column; no
--     REVOKE / GRANT here. No RLS, policy, role or function change.
-- Safe in one transaction: DROP CONSTRAINT / DROP INDEX / DROP COLUMN take a brief ACCESS EXCLUSIVE
--     lock on customers; DROP COLUMN is metadata-only (no table rewrite, no scan). No CONCURRENTLY.
--     Not replayable by design: the migrator applies it once (journal).
-- Rollback (spa_migrator, one transaction; the values dropped here cannot be restored, almost all
--     were NULL since S15-06e):
--     ALTER TABLE customers ADD COLUMN primary_branch_id uuid;
--     ALTER TABLE customers ADD CONSTRAINT customers_primary_branch_fk
--       FOREIGN KEY (tenant_id, primary_branch_id) REFERENCES branches (tenant_id, id);
--     CREATE INDEX customers_primary_branch_idx ON customers (tenant_id, primary_branch_id);
--     CREATE INDEX customers_branch_recent_idx ON customers
--       (tenant_id, primary_branch_id, created_at DESC, id DESC) WHERE merged_into_id IS NULL;
--     GRANT UPDATE (primary_branch_id) ON customers TO spa_app;
ALTER TABLE "customers" DROP CONSTRAINT "customers_primary_branch_fk";--> statement-breakpoint
DROP INDEX "customers_primary_branch_idx";--> statement-breakpoint
DROP INDEX "customers_branch_recent_idx";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "primary_branch_id";
