-- S5-10a: widen two text CHECKs without changing RLS or grants. Hand-written, no snapshot.
-- ALTER TABLE takes ACCESS EXCLUSIVE locks and validates existing rows. Both checks only widen,
-- so they can run with the other pending migrations in one transaction.
-- ADD CONSTRAINT rescans notifications and user_notification_settings under ACCESS EXCLUSIVE
-- (small tables at this point).
-- Rollback: restore the previous checks (0057 and 0048) only once no
-- notification rows or disabled-kind arrays contain any of the four S5 kinds.
ALTER TABLE "notifications"
  DROP CONSTRAINT "notifications_kind",
  ADD CONSTRAINT "notifications_kind" CHECK ("kind" IN ('mention','assigned','queue','sla','appointment_pending','appointment_pending_overdue','appointment_assigned','appointment_proposal_failed','time_off_requested','time_off_decided','shift_changed','appointments_affected'));
--> statement-breakpoint
ALTER TABLE "user_notification_settings"
  DROP CONSTRAINT "user_notification_settings_kinds_disabled",
  ADD CONSTRAINT "user_notification_settings_kinds_disabled" CHECK ("kinds_disabled" <@ ARRAY['message','queue','mention','assigned','sla','time_off_requested','time_off_decided','shift_changed','appointments_affected']::text[]);
