-- S29-01 (docs/plan/erd.md §6; CLAUDE.md invariants 1, 2, 5, 7; tenant-data, zalo-channel, db-migration).
-- Hand-written (recent migrations carry no drizzle snapshot), only a journal entry.
-- (a) customers.nickname: Zalo friend alias (tên gợi nhớ) synced from channel_contacts.alias_name; never
--     staff-edited. customers.customer_code: nullable staff-entered code (1..50 code points, blank refused).
--     spa_app already has table SELECT/INSERT on customers; UPDATE is column-granted on nickname,
--     customer_code and updated_at (the latter already granted in 0044).
-- (b) channel_contacts.alias_name: per-channel-account alias from Zalo getAliasList, written only by
--     spa_gateway (SELECT/INSERT/UPDATE grants). channel_contacts.alias_synced_at: API marks when it
--     applied the row's alias to customers.nickname; spa_app gets UPDATE on that column only. api
--     already has SELECT on the table. A partial index helps the API find linked contacts waiting for
--     alias sync without scanning every account's friend list.
-- Safe in the migrator's single transaction: nullable columns without default (no rewrite), cheap
-- CHECK scans, no table rewrite on customers.channel_contacts (metadata only plus an index build).
-- Rollback (spa_migrator, one transaction): DROP INDEX channel_contacts_alias_pending_idx; ALTER TABLE
-- channel_contacts DROP CONSTRAINT channel_contacts_alias_name_length, DROP COLUMN alias_name,
-- DROP COLUMN alias_synced_at; REVOKE UPDATE (nickname, customer_code) ON customers FROM spa_app;
-- ALTER TABLE customers DROP CONSTRAINT customers_nickname_length, DROP CONSTRAINT
-- customers_customer_code_length, DROP COLUMN nickname, DROP COLUMN customer_code.
ALTER TABLE "customers" ADD COLUMN "nickname" text;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "customer_code" text;
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_nickname_length" CHECK ("nickname" IS NULL OR (char_length("nickname") BETWEEN 1 AND 200 AND btrim("nickname") <> ''));
--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_customer_code_length" CHECK ("customer_code" IS NULL OR (char_length("customer_code") BETWEEN 1 AND 50 AND btrim("customer_code") <> ''));
--> statement-breakpoint
GRANT UPDATE ("nickname", "customer_code") ON TABLE "customers" TO spa_app;
--> statement-breakpoint
ALTER TABLE "channel_contacts" ADD COLUMN "alias_name" text;
--> statement-breakpoint
ALTER TABLE "channel_contacts" ADD COLUMN "alias_synced_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "channel_contacts" ADD CONSTRAINT "channel_contacts_alias_name_length" CHECK ("alias_name" IS NULL OR (char_length("alias_name") BETWEEN 1 AND 200 AND btrim("alias_name") <> ''));
--> statement-breakpoint
GRANT UPDATE ("alias_synced_at") ON TABLE "channel_contacts" TO spa_app;
--> statement-breakpoint
GRANT SELECT ("alias_name") ON TABLE "channel_contacts" TO spa_gateway;
--> statement-breakpoint
GRANT INSERT ("alias_name") ON TABLE "channel_contacts" TO spa_gateway;
--> statement-breakpoint
GRANT UPDATE ("alias_name") ON TABLE "channel_contacts" TO spa_gateway;
--> statement-breakpoint
CREATE INDEX "channel_contacts_alias_pending_idx" ON "channel_contacts" USING btree ("tenant_id","channel_account_id","id") WHERE "customer_id" IS NOT NULL;
