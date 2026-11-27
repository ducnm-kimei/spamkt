-- S7-03b; erd.md decisions 42, 43, 46 and 50; CLAUDE.md invariants 1 and 6.
-- Hand-written, no snapshot: add enrollment steps and ending notification kinds. Keep the full
-- campaign_recipients_campaign_customer_key until S7-03c so old and predicate-aware broadcast
-- ON CONFLICT targets both infer a unique index. No continuous recipient writer is enabled here.
-- Safe in one migrate transaction after 0075: nullable columns and the constant step_no default
-- need no UPDATE/backfill or table rewrite. Existing recipients have NULL enrollment/due/reply
-- and step 1; the new FK has no non-NULL enrollment to validate. Enrollment source pairing is
-- tightened while that table has no writer/rows; notification CHECKs only widen (text, no enum).
-- Locks, held until commit: ACCESS EXCLUSIVE on campaign_recipients, campaign_enrollments,
-- notifications and user_notification_settings for ALTER TABLE; the FK requests SHARE ROW
-- EXCLUSIVE on campaign_enrollments, indexes SHARE on campaign_recipients (already locked).
-- These are small tables; indexes are deliberately non-concurrent for transactional migration.
-- Rollback before dependent migrations/writers, after checking every tenant: no notification
-- rows or kinds_disabled elements using campaign_ending/campaign_ended; no enrollment recipients
-- or replied_at values to preserve; no row with conversation_id IS NULL AND status <> 'skipped'
-- (including a skipped row reopened without attaching a conversation). Restore the old writer.
-- Rollback SQL, only when those preconditions hold:
-- BEGIN;
-- REVOKE UPDATE ("conversation_id", "replied_at") ON TABLE "campaign_recipients" FROM spa_app;
-- DROP INDEX "campaign_recipients_broadcast_key", "campaign_recipients_step_key",
--   "campaign_recipients_enrollment_due_idx", "campaign_recipients_campaign_step_status_idx",
--   "campaign_recipients_sent_conversation_idx";
-- ALTER TABLE "campaign_recipients" DROP CONSTRAINT "campaign_recipients_enrollment_fk",
--   DROP CONSTRAINT "campaign_recipients_step_no", DROP CONSTRAINT "campaign_recipients_broadcast_step",
--   DROP CONSTRAINT "campaign_recipients_due_pair", DROP CONSTRAINT "campaign_recipients_replied_at",
--   DROP CONSTRAINT "campaign_recipients_conversation_required",
--   ADD CONSTRAINT "campaign_recipients_conversation_required" CHECK ("status" = 'skipped' OR "conversation_id" IS NOT NULL),
--   DROP COLUMN "enrollment_id", DROP COLUMN "step_no", DROP COLUMN "due_at", DROP COLUMN "replied_at";
-- ALTER TABLE "campaign_enrollments" DROP CONSTRAINT "campaign_enrollments_source_trigger";
-- ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind",
--   ADD CONSTRAINT "notifications_kind" CHECK ("kind" IN ('mention','assigned','queue','sla','appointment_pending','appointment_pending_overdue','appointment_assigned','appointment_proposal_failed','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused'));
-- ALTER TABLE "user_notification_settings" DROP CONSTRAINT "user_notification_settings_kinds_disabled",
--   ADD CONSTRAINT "user_notification_settings_kinds_disabled" CHECK ("kinds_disabled" <@ ARRAY['message','queue','mention','assigned','sla','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused']::text[]);
-- COMMIT;
ALTER TABLE "campaign_recipients"
  ADD COLUMN "enrollment_id" uuid,
  ADD COLUMN "step_no" smallint DEFAULT 1 NOT NULL,
  ADD COLUMN "due_at" timestamp with time zone,
  ADD COLUMN "replied_at" timestamp with time zone;
--> statement-breakpoint
-- As in 0070: skip the bulk FK join that would evaluate FORCE RLS without app.tenant_id.
-- Owner SELECT is restored in this same transaction; all pre-existing enrollment_id values are NULL.
REVOKE SELECT ON TABLE "campaign_recipients" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "campaign_recipients"
  ADD CONSTRAINT "campaign_recipients_enrollment_fk" FOREIGN KEY ("tenant_id", "enrollment_id", "campaign_id") REFERENCES "public"."campaign_enrollments" ("tenant_id", "id", "campaign_id");
--> statement-breakpoint
GRANT SELECT ON TABLE "campaign_recipients" TO spa_migrator;
--> statement-breakpoint
ALTER TABLE "campaign_recipients"
  ADD CONSTRAINT "campaign_recipients_step_no" CHECK ("step_no" BETWEEN 1 AND 5),
  ADD CONSTRAINT "campaign_recipients_broadcast_step" CHECK ("enrollment_id" IS NOT NULL OR "step_no" = 1),
  ADD CONSTRAINT "campaign_recipients_due_pair" CHECK (("enrollment_id" IS NULL) = ("due_at" IS NULL)),
  ADD CONSTRAINT "campaign_recipients_replied_at" CHECK ("replied_at" IS NULL OR "status" = 'sent'),
  DROP CONSTRAINT "campaign_recipients_conversation_required",
  ADD CONSTRAINT "campaign_recipients_conversation_required" CHECK ("status" = 'skipped' OR "conversation_id" IS NOT NULL OR ("status" = 'pending' AND "enrollment_id" IS NOT NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_recipients_broadcast_key" ON "campaign_recipients" USING btree ("tenant_id", "campaign_id", "customer_id") WHERE "enrollment_id" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_recipients_step_key" ON "campaign_recipients" USING btree ("tenant_id", "campaign_id", "enrollment_id", "step_no") WHERE "enrollment_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "campaign_recipients_enrollment_due_idx" ON "campaign_recipients" USING btree ("tenant_id", "campaign_id", "due_at") WHERE "status" = 'pending' AND "enrollment_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "campaign_recipients_campaign_step_status_idx" ON "campaign_recipients" USING btree ("tenant_id", "campaign_id", "step_no", "status");
--> statement-breakpoint
CREATE INDEX "campaign_recipients_sent_conversation_idx" ON "campaign_recipients" USING btree ("tenant_id", "conversation_id", "message_sent_at") WHERE "status" = 'sent';
--> statement-breakpoint
-- Only the late-bound conversation and reply timestamp are newly mutable. Identity, enrollment,
-- step and due time stay without UPDATE grants; the account-composite conversation FK is retained.
GRANT UPDATE ("conversation_id", "replied_at") ON TABLE "campaign_recipients" TO spa_app;
--> statement-breakpoint
ALTER TABLE "campaign_enrollments"
  ADD CONSTRAINT "campaign_enrollments_source_trigger" CHECK (("trigger_type" = 'birthday') = ("source_key" LIKE 'birthday:%'));
--> statement-breakpoint
ALTER TABLE "notifications"
  DROP CONSTRAINT "notifications_kind",
  ADD CONSTRAINT "notifications_kind" CHECK ("kind" IN ('mention','assigned','queue','sla','appointment_pending','appointment_pending_overdue','appointment_assigned','appointment_proposal_failed','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused','campaign_ending','campaign_ended'));
--> statement-breakpoint
ALTER TABLE "user_notification_settings"
  DROP CONSTRAINT "user_notification_settings_kinds_disabled",
  ADD CONSTRAINT "user_notification_settings_kinds_disabled" CHECK ("kinds_disabled" <@ ARRAY['message','queue','mention','assigned','sla','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused','campaign_ending','campaign_ended']::text[]);
