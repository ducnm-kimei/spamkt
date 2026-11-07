-- S2-21e; erd.md §2.1, §8 (channel_accounts), decision 13; CLAUDE.md invariants 1, 4;
-- tenant-data and db-migration skills. Hand-written, no schema snapshot (as 0032...0039).
-- Since S2-21a the gateway streams its status after every liveness probe (one same-state status a
-- minute). status_changed_at and last_connected_at must keep meaning "since the state changed" /
-- "connected since" (the health board's "từ", the owner alerts keyed on status_changed_at), so the
-- core now moves them only on a real change. The out-of-order guard (an older status never
-- overwrites a newer one, including replays) then needs the instant of the latest APPLIED status:
-- last_status_at, a gateway instant written by spa_app's status ingest only. NULL on existing rows:
-- the ingest reads COALESCE(last_status_at, status_changed_at), which is exactly the old guard.
-- Column grants as the other health columns: SELECT and UPDATE to spa_app only (spa_gateway,
-- spa_platform, spa_relay and PUBLIC get nothing). The table keeps tenant_isolation (no new policy).
-- Safe in the single migrate transaction: a nullable column without default (catalog-only change,
-- no rewrite, no backfill), plain GRANTs.
-- Rollback (one transaction, as spa_migrator):
-- BEGIN; ALTER TABLE "channel_accounts" DROP COLUMN "last_status_at"; COMMIT;
ALTER TABLE "channel_accounts" ADD COLUMN "last_status_at" timestamp with time zone;--> statement-breakpoint
GRANT SELECT ("last_status_at") ON TABLE "channel_accounts" TO spa_app;--> statement-breakpoint
GRANT UPDATE ("last_status_at") ON TABLE "channel_accounts" TO spa_app;
