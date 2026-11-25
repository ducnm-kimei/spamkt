-- S6-11a: widen two text CHECKs with the three campaign notification kinds. Hand-written, no snapshot.
-- ALTER TABLE takes a short ACCESS EXCLUSIVE lock on two small tables and rescans their rows; both
-- checks only widen, so this runs with the other pending migrations in one transaction.
-- No RLS or grant change.
-- Rollback: restore the previous checks (0065) only once no notification row or disabled-kind
-- array contains campaign_pending_approval, campaign_decided or campaign_auto_paused.
ALTER TABLE "notifications"
  DROP CONSTRAINT "notifications_kind",
  ADD CONSTRAINT "notifications_kind" CHECK ("kind" IN ('mention','assigned','queue','sla','appointment_pending','appointment_pending_overdue','appointment_assigned','appointment_proposal_failed','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused'));
--> statement-breakpoint
ALTER TABLE "user_notification_settings"
  DROP CONSTRAINT "user_notification_settings_kinds_disabled",
  ADD CONSTRAINT "user_notification_settings_kinds_disabled" CHECK ("kinds_disabled" <@ ARRAY['message','queue','mention','assigned','sla','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused']::text[]);
