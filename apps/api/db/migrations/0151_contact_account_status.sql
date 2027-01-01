-- Zalo's accountStatus of a synced contact, so campaigns skip deactivated accounts
-- (docs/plan/decisions/2027-01-01-zalo-deactivated-recipient.md; CLAUDE.md invariants 1, 6).
-- Hand-written, journal entry only (as 0150). RLS and policy unchanged; spa_app reads it through its
-- table SELECT, only spa_gateway writes it. Safe in the migrator's single transaction: a nullable
-- column without default (no rewrite). Rollback (spa_migrator): DROP COLUMN "account_status".
ALTER TABLE "channel_contacts"
  ADD COLUMN "account_status" smallint,
  ADD CONSTRAINT "channel_contacts_account_status" CHECK ("account_status" >= 0);
--> statement-breakpoint
GRANT SELECT ("account_status"), INSERT ("account_status"), UPDATE ("account_status") ON TABLE "channel_contacts" TO spa_gateway;
