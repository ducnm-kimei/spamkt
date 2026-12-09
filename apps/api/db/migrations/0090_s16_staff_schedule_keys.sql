-- S16-06a (C5, 2026-12-09; erd.md §15, decision 40; CLAUDE.md invariant 1).
-- Hand-written, no snapshot (as 0089): schedule keys now cover all staff, not just performers.
-- No row changes: the old FK to branch_performers, which references users (tenant_id, id),
-- already guarantees every existing row is valid. NOT VALID still enforces new/updated rows.
-- VALIDATE is impossible for spa_migrator under unchanged FORCE RLS on users: it hides/blocks
-- rows without a tenant context, so whole-table validation fails. Do not validate these FKs.
-- Safe in one transaction: ACCESS EXCLUSIVE locks on three small tables and normal indexes;
-- no enum changes or CONCURRENTLY. The migration journal prevents reapplying this DDL.
-- RLS, policies, grants, triggers and functions remain unchanged (invariant 1).
-- Rollback (spa_migrator, one transaction): only possible if every row still has a matching
-- branch_performers (tenant_id, branch_id, user_id) row; otherwise restore membership first.
-- Restore performer FKs as NOT VALID too: FORCE RLS also prevents their whole-table validation.
-- BEGIN;
-- ALTER TABLE "shifts" DROP CONSTRAINT "shifts_user_fk";
-- ALTER TABLE "shifts" ADD CONSTRAINT "shifts_performer_fk" FOREIGN KEY ("tenant_id", "branch_id", "user_id") REFERENCES "public"."branch_performers" ("tenant_id", "branch_id", "user_id") NOT VALID;
-- ALTER TABLE "time_off_requests" DROP CONSTRAINT "time_off_requests_user_fk";
-- ALTER TABLE "time_off_requests" ADD CONSTRAINT "time_off_requests_performer_fk" FOREIGN KEY ("tenant_id", "branch_id", "user_id") REFERENCES "public"."branch_performers" ("tenant_id", "branch_id", "user_id") NOT VALID;
-- ALTER TABLE "shift_swap_requests" DROP CONSTRAINT "shift_swap_requests_user_fk";
-- ALTER TABLE "shift_swap_requests" ADD CONSTRAINT "shift_swap_requests_performer_fk" FOREIGN KEY ("tenant_id", "branch_id", "user_id") REFERENCES "public"."branch_performers" ("tenant_id", "branch_id", "user_id") NOT VALID;
-- DROP INDEX "time_off_requests_user_idx";
-- DROP INDEX "shift_swap_requests_user_idx";
-- COMMIT;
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
CREATE INDEX "time_off_requests_user_idx" ON "time_off_requests" USING btree ("tenant_id", "user_id");
--> statement-breakpoint
CREATE INDEX "shift_swap_requests_user_idx" ON "shift_swap_requests" USING btree ("tenant_id", "user_id");
