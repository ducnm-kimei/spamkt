-- S15-05a (ADR 0003 M3; erd.md §19 "FK đổi"; CLAUDE.md invariant 1: RLS, policies and grants untouched).
-- Hand-written, no snapshot (as 0092): a booking link may name any branch listed for the
-- conversation's Zalo account, not only the account's creating branch, so
-- booking_links_conversation_fk drops branch_id and keeps (tenant_id, conversation_id) ->
-- conversations (tenant_id, id) (conversations_tenant_id_id_key). The branch-in-list check is done
-- by the service when the link is created (S15-05, M3/M10). booking_links_appointment_fk and
-- booking_links_campaign_fk keep their branch columns.
-- Safe in one transaction: no enum value, no CONCURRENTLY; booking_links is small, so ADD
-- CONSTRAINT validates existing rows under a short lock (every existing row already satisfies the
-- wider 3-column FK, hence the 2-column one). As in 0056/0064/0070, spa_migrator's SELECT on
-- booking_links is revoked around ADD CONSTRAINT so the owner skips the bulk FK check that would
-- evaluate the forced tenant policy without app.tenant_id (current_setting('app.tenant_id')::uuid
-- on '' fails); the per-row trigger check still validates every row. SELECT is granted back in the
-- same transaction, so the net ACL is unchanged.
-- Replay: not re-runnable by design (the drizzle journal applies it once); DROP CONSTRAINT has no
-- IF EXISTS.
-- Rollback (spa_migrator, one transaction; NOT VALID once links of a non-creating branch exist):
-- ALTER TABLE booking_links DROP CONSTRAINT booking_links_conversation_fk;
-- REVOKE SELECT ON TABLE booking_links FROM spa_migrator;
-- ALTER TABLE booking_links ADD CONSTRAINT booking_links_conversation_fk FOREIGN KEY (tenant_id, conversation_id, branch_id) REFERENCES conversations (tenant_id, id, branch_id) NOT VALID;
-- GRANT SELECT ON TABLE booking_links TO spa_migrator;
-- (NOT VALID skips validation, so the REVOKE/GRANT pair is only needed if VALID is wanted.)
ALTER TABLE "booking_links" DROP CONSTRAINT "booking_links_conversation_fk";
--> statement-breakpoint
-- As in 0056/0064/0070: without SELECT the owner skips the bulk FK check that would evaluate the
-- forced tenant policy without app.tenant_id; restored in the same transaction.
REVOKE SELECT ON TABLE "booking_links" FROM spa_migrator;
--> statement-breakpoint
ALTER TABLE "booking_links" ADD CONSTRAINT "booking_links_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
GRANT SELECT ON TABLE "booking_links" TO spa_migrator;
