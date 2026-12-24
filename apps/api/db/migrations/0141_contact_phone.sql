-- Contact sync phones (docs/plan/erd.md §6; CLAUDE.md invariants 1, 5, 7; tenant-data, db-migration).
-- Hand-written, journal entry only (as 0123, 0124).
-- channel_contacts.phone: the E.164 phone Zalo's friend list gives for a person, written only by
-- spa_gateway, never logged. phone_changed_at: when the gateway last saw it change.
-- phone_synced_at: the API stamps phone_changed_at here once it offered the phone to the linked
-- customer (customer_identities); different values mean a phone is waiting. So a phone staff later
-- remove from a profile does not come back with every sync.
-- Safe in the migrator's single transaction: nullable columns without default (no rewrite).
-- Rollback (spa_migrator): ALTER TABLE channel_contacts DROP COLUMN phone_synced_at,
-- DROP COLUMN phone_changed_at, DROP COLUMN phone; (its CHECK goes with it; phones already on
-- customer_identities stay).
ALTER TABLE "channel_contacts" ADD COLUMN "phone" text;
--> statement-breakpoint
ALTER TABLE "channel_contacts" ADD COLUMN "phone_changed_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "channel_contacts" ADD COLUMN "phone_synced_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "channel_contacts" ADD CONSTRAINT "channel_contacts_phone" CHECK ("phone" IS NULL OR ("kind" = 'user' AND "phone" ~ '^\+[1-9][0-9]{6,14}$'));
--> statement-breakpoint
GRANT SELECT ("phone", "phone_changed_at"), INSERT ("phone", "phone_changed_at"), UPDATE ("phone", "phone_changed_at") ON TABLE "channel_contacts" TO spa_gateway;
--> statement-breakpoint
GRANT UPDATE ("phone_synced_at") ON TABLE "channel_contacts" TO spa_app;
