-- S29-01 (docs/plan/erd.md §6; tenant-data, db-migration). Hand-written, journal entry only.
-- channel_contacts.alias_changed_at: when the gateway last saw this account's alias change. With
-- several accounts naming one customer, the most recently changed alias wins. Written only by
-- spa_gateway; spa_app already has table SELECT.
-- Safe in the migrator's single transaction: a nullable column without default (no rewrite).
-- Rollback (spa_migrator): ALTER TABLE channel_contacts DROP COLUMN alias_changed_at;
ALTER TABLE "channel_contacts" ADD COLUMN "alias_changed_at" timestamptz;
--> statement-breakpoint
GRANT SELECT ("alias_changed_at"), INSERT ("alias_changed_at"), UPDATE ("alias_changed_at") ON TABLE "channel_contacts" TO spa_gateway;
