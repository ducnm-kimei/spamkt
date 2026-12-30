-- Resend on resume (docs/plan/decisions/2026-12-30-campaign-stranger-pace.md; CLAUDE.md invariants
-- 1, 6; tenant-data, db-migration). Hand-written, journal entry only (as 0144, 0148).
-- How many times a recipient whose send was not confirmed went back to pending when its campaign was
-- resumed. It bounds the resends, puts them first in the feed and makes the key of the new message.
-- prior_*: the message it had before that resend and when it was queued, so the resend can check it
-- once more, the weekly cap still counts it, and a resend that never goes out gives it back.
-- RLS, policy and table grants are unchanged; only spa_app gets UPDATE on the columns.
-- Safe in the migrator's single transaction: a constant or no default (no rewrite); every row passes
-- the CHECKs. Rollback (spa_migrator): DROP COLUMN of the four.
ALTER TABLE "campaign_recipients"
  ADD COLUMN "resend_count" smallint DEFAULT 0 NOT NULL,
  ADD COLUMN "prior_message_id" uuid,
  ADD COLUMN "prior_message_sent_at" timestamp with time zone,
  ADD COLUMN "prior_queued_at" timestamp with time zone,
  ADD CONSTRAINT "campaign_recipients_resend_count" CHECK ("resend_count" >= 0),
  ADD CONSTRAINT "campaign_recipients_prior_pair" CHECK (("prior_message_id" IS NULL) = ("prior_message_sent_at" IS NULL));
--> statement-breakpoint
CREATE INDEX "campaign_recipients_prior_queued_idx" ON "campaign_recipients" USING btree ("tenant_id", "customer_id", "prior_queued_at") WHERE "prior_queued_at" IS NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("resend_count", "prior_message_id", "prior_message_sent_at", "prior_queued_at") ON TABLE "campaign_recipients" TO spa_app;
