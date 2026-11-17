-- S4-10a, Q-41; invariants 4 (no lost messages) and 6 (queued outbound sends).
-- Handwritten CHECK-only migration, safe with all pending migrations in one transaction.
-- Lock plan: ALTER on the partitioned parent propagates to every partition, taking
-- ACCESS EXCLUSIVE on the parent then each partition until transaction end. ADD CHECK
-- scans every partition; these CHECKs only widen, so all existing rows satisfy them.
-- Ingest/send writers may block acquisition: lock_timeout 5s yields 55P03 and rolls
-- back the entire migration batch. Retry during a low-traffic window.
-- Rollback: a new migration restoring the old CHECKs, only before any system row exists.
-- Once system rows exist, disable the feature and retain these CHECKs (origin is immutable).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
ALTER TABLE "messages"
  DROP CONSTRAINT "messages_origin",
  ADD CONSTRAINT "messages_origin" CHECK (origin IN ('customer', 'other_device', 'staff', 'campaign', 'system')),
  DROP CONSTRAINT "messages_external_id_matches_origin",
  ADD CONSTRAINT "messages_external_id_matches_origin" CHECK ((origin IN ('staff', 'campaign', 'system')) = (external_message_id IS NOT NULL)),
  DROP CONSTRAINT "messages_send_text_length",
  ADD CONSTRAINT "messages_send_text_length" CHECK (origin NOT IN ('staff', 'campaign', 'system') OR char_length(text) <= 4000);
