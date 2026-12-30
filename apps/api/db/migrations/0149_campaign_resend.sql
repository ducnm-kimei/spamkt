-- Resend on resume (docs/plan/decisions/2026-12-30-campaign-stranger-pace.md; CLAUDE.md invariants
-- 1, 6; tenant-data, db-migration). Hand-written, journal entry only (as 0144, 0148).
-- How many times a recipient whose send was not confirmed went back to pending when its campaign was
-- resumed. It bounds the resends, puts them first in the feed and makes the key of the new message.
-- RLS, policy and table grants are unchanged; only spa_app gets UPDATE on the column.
-- Safe in the migrator's single transaction: a constant default (no rewrite); every row passes the
-- CHECK. Rollback (spa_migrator): DROP COLUMN "resend_count".
ALTER TABLE "campaign_recipients"
  ADD COLUMN "resend_count" smallint DEFAULT 0 NOT NULL,
  ADD CONSTRAINT "campaign_recipients_resend_count" CHECK ("resend_count" >= 0);
--> statement-breakpoint
GRANT UPDATE ("resend_count") ON TABLE "campaign_recipients" TO spa_app;
