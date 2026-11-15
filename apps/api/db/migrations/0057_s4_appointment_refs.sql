-- S4-03c; erd.md §12, §13, §14; permissions.md (appointment notification kinds); CLAUDE.md
-- invariants 1 and 7; tenant-data and db-migration skills. Hand-written, no snapshot (as 0030-0056).
-- customer_clinical_notes.appointment_id (0046, nullable, no FK until appointments existed) gets
-- the tenant-leading composite FK to appointments (tenant_id, id) and a partial index. The API
-- has written appointment_id = NULL on every row so far, so the FK validates without data change.
-- No pre-check DO block: under FORCE RLS a query by spa_migrator needs app.tenant_id, and no
-- migration has an approved per-tenant read. Validation itself is the check: with the owner's
-- SELECT revoked (the pattern of 0044 and 0056) PostgreSQL validates row by row, outside RLS, and
-- a note pointing at a missing appointment fails the migration with 23503 (fail closed). The
-- table is append-only: this migration never rewrites a row.
-- notifications.kind gains the four appointment kinds (S4-11 writes them, conversation_id null,
-- ref_id = appointment id); same constraint name, dropped and added in one statement.
-- user_notification_settings_kinds_disabled is unchanged (S4-11 decides). No new GRANT: spa_app
-- already inserts appointment_id.
-- Locks: short ACCESS EXCLUSIVE on customer_clinical_notes and notifications (neither is a hot
-- table) and SHARE ROW EXCLUSIVE on appointments, for the FK validation and the CHECK scan.
-- Rollback (only while no row carries a new kind or a non-null appointment_id is required):
-- BEGIN; ALTER TABLE "customer_clinical_notes" DROP CONSTRAINT "customer_clinical_notes_appointment_fk";
-- DROP INDEX "customer_clinical_notes_appointment_idx";
-- ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind", ADD CONSTRAINT "notifications_kind"
-- CHECK ("kind" IN ('mention','assigned','queue','sla')); COMMIT;
REVOKE SELECT ON TABLE "customer_clinical_notes" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "customer_clinical_notes" ADD CONSTRAINT "customer_clinical_notes_appointment_fk" FOREIGN KEY ("tenant_id","appointment_id") REFERENCES "public"."appointments"("tenant_id","id");
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_clinical_notes" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "customer_clinical_notes_appointment_idx" ON "customer_clinical_notes" USING btree ("tenant_id", "appointment_id") WHERE "appointment_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind", ADD CONSTRAINT "notifications_kind" CHECK ("kind" IN ('mention','assigned','queue','sla','appointment_pending','appointment_pending_overdue','appointment_assigned','appointment_proposal_failed'));
