-- S16-06a (C5, 2026-12-09; erd.md §15, decision 40; CLAUDE.md invariant 1).
-- Hand-written, no snapshot (as 0089): schedule keys now cover all staff, not just performers.
-- No row changes: the old FK to branch_performers, which references users (tenant_id, id),
-- already guarantees every existing row is valid; the new constraints validate those rows too.
-- Add NOT VALID, then validate existing rows through RI triggers (0056 pattern): temporarily
-- revoke owner SELECT on the three referencing tables to avoid the FORCE RLS query path.
-- Their original owner ACL is the default from 0062/0063; check it first and restore SELECT.
-- Safe in one transaction: ACCESS EXCLUSIVE locks on three small tables and normal indexes;
-- dropping old FKs also locks branch_performers; adding new FKs locks users.
-- Deploy while no one writes shifts; no enum changes or CONCURRENTLY.
-- The migration journal prevents reapplying this DDL.
-- RLS, policies, final ACLs, triggers and functions remain unchanged (invariant 1).
-- Rollback (spa_migrator, one transaction): only possible if every row still has a matching
-- branch_performers (tenant_id, branch_id, user_id) row; otherwise restore membership first.
-- Restore performer FKs as NOT VALID, then validate through the same RI-trigger path.
-- BEGIN;
-- ALTER TABLE "shifts" DROP CONSTRAINT "shifts_user_fk";
-- ALTER TABLE "shifts" ADD CONSTRAINT "shifts_performer_fk" FOREIGN KEY ("tenant_id", "branch_id", "user_id") REFERENCES "public"."branch_performers" ("tenant_id", "branch_id", "user_id") NOT VALID;
-- ALTER TABLE "time_off_requests" DROP CONSTRAINT "time_off_requests_user_fk";
-- ALTER TABLE "time_off_requests" ADD CONSTRAINT "time_off_requests_performer_fk" FOREIGN KEY ("tenant_id", "branch_id", "user_id") REFERENCES "public"."branch_performers" ("tenant_id", "branch_id", "user_id") NOT VALID;
-- ALTER TABLE "shift_swap_requests" DROP CONSTRAINT "shift_swap_requests_user_fk";
-- ALTER TABLE "shift_swap_requests" ADD CONSTRAINT "shift_swap_requests_performer_fk" FOREIGN KEY ("tenant_id", "branch_id", "user_id") REFERENCES "public"."branch_performers" ("tenant_id", "branch_id", "user_id") NOT VALID;
-- REVOKE SELECT ON TABLE "shifts", "time_off_requests", "shift_swap_requests" FROM spa_migrator;
-- ALTER TABLE "shifts" VALIDATE CONSTRAINT "shifts_performer_fk";
-- ALTER TABLE "time_off_requests" VALIDATE CONSTRAINT "time_off_requests_performer_fk";
-- ALTER TABLE "shift_swap_requests" VALIDATE CONSTRAINT "shift_swap_requests_performer_fk";
-- GRANT SELECT ON TABLE "shifts", "time_off_requests", "shift_swap_requests" TO spa_migrator;
-- DROP INDEX "time_off_requests_user_idx";
-- DROP INDEX "shift_swap_requests_user_idx";
-- COMMIT;
DO $migrator_acl$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid IN ('shifts'::regclass, 'time_off_requests'::regclass, 'shift_swap_requests'::regclass)
  AND (c.relowner <> 'spa_migrator'::regrole OR (c.relacl @> acldefault('r', c.relowner)) IS NOT TRUE)) THEN
  RAISE EXCEPTION 'S16-06a: unexpected owner ACL before temporary SELECT revoke';
 END IF;
END
$migrator_acl$;
--> statement-breakpoint
ALTER TABLE "shifts" DROP CONSTRAINT "shifts_performer_fk";
--> statement-breakpoint
ALTER TABLE "shifts" ADD CONSTRAINT "shifts_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "public"."users" ("tenant_id", "id") NOT VALID;
--> statement-breakpoint
ALTER TABLE "time_off_requests" DROP CONSTRAINT "time_off_requests_performer_fk";
--> statement-breakpoint
ALTER TABLE "time_off_requests" ADD CONSTRAINT "time_off_requests_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "public"."users" ("tenant_id", "id") NOT VALID;
--> statement-breakpoint
ALTER TABLE "shift_swap_requests" DROP CONSTRAINT "shift_swap_requests_performer_fk";
--> statement-breakpoint
ALTER TABLE "shift_swap_requests" ADD CONSTRAINT "shift_swap_requests_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "public"."users" ("tenant_id", "id") NOT VALID;
--> statement-breakpoint
REVOKE SELECT ON TABLE "shifts", "time_off_requests", "shift_swap_requests" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "shifts" VALIDATE CONSTRAINT "shifts_user_fk";
--> statement-breakpoint
ALTER TABLE "time_off_requests" VALIDATE CONSTRAINT "time_off_requests_user_fk";
--> statement-breakpoint
ALTER TABLE "shift_swap_requests" VALIDATE CONSTRAINT "shift_swap_requests_user_fk";
--> statement-breakpoint
GRANT SELECT ON TABLE "shifts", "time_off_requests", "shift_swap_requests" TO spa_migrator;
--> statement-breakpoint
CREATE INDEX "time_off_requests_user_idx" ON "time_off_requests" USING btree ("tenant_id", "user_id");
--> statement-breakpoint
CREATE INDEX "shift_swap_requests_user_idx" ON "shift_swap_requests" USING btree ("tenant_id", "user_id");
