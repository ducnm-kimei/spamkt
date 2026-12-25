-- Campaign audience options (docs/plan/decisions/2026-12-25-campaign-audience-options.md; CLAUDE.md
-- invariants 1, 6; tenant-data, db-migration). Hand-written, journal entry only (as 0141, 0143).
-- Three choices of a broadcast that lift a protection; false (every existing row) keeps it.
-- A pending recipient may have no conversation yet: with message_first the thread is opened when
-- its turn comes; queued, sent and failed still require one.
-- lookup_unknown: a pending recipient known only by phone is looked up by the feed; lookup_at paces
-- the account (25 an hour) and lookup_attempts bounds the retries. No phone or uid is stored here.
-- Safe in the migrator's single transaction: constant defaults (no rewrite); the new CHECK is
-- looser than the old one, so every stored row passes.
-- Rollback (spa_migrator): skip pending recipients without a conversation, restore the CHECK of
-- 0076, then DROP COLUMN message_first, include_open_conversations, include_recent_contacts, lookup_unknown and, on
-- campaign_recipients, lookup_at, lookup_attempts.
ALTER TABLE "campaigns" ADD COLUMN "message_first" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "include_open_conversations" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "include_recent_contacts" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "lookup_unknown" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_audience_options" CHECK ("kind" = 'broadcast' OR NOT ("message_first" OR "include_open_conversations" OR "include_recent_contacts"));
--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_lookup_unknown" CHECK ("message_first" OR NOT "lookup_unknown");
--> statement-breakpoint
GRANT UPDATE ("message_first", "include_open_conversations", "include_recent_contacts", "lookup_unknown") ON TABLE "campaigns" TO spa_app;
--> statement-breakpoint
ALTER TABLE "campaign_recipients"
  DROP CONSTRAINT "campaign_recipients_conversation_required",
  ADD CONSTRAINT "campaign_recipients_conversation_required" CHECK ("status" IN ('pending', 'skipped') OR "conversation_id" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "campaign_recipients"
  ADD COLUMN "lookup_at" timestamp with time zone,
  ADD COLUMN "lookup_attempts" smallint DEFAULT 0 NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("lookup_at", "lookup_attempts") ON TABLE "campaign_recipients" TO spa_app;
