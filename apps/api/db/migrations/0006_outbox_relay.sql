-- Hand-edited (S0-08a, CLAUDE.md invariants 1 and 8, tenant-data skill, architecture §4).
-- spa_relay is the one documented exception to withTenant: it reads pending outbox events of every
-- tenant and marks them published. drizzle-kit generated the index and the three policy statements from
-- src/db/schema; the ALTER POLICY was trimmed by hand to TO only, so the tenant expression of 0003
-- stays byte-for-byte as it was. The role itself is provisioned by 010-roles.sh (make migrate /
-- fresh volume), which runs before this migration.
--
-- Why the tenant policy is narrowed instead of adding an OR: permissive policies are OR-ed, but a
-- PUBLIC tenant_isolation still applies to spa_relay, and Postgres may evaluate
-- current_setting('app.tenant_id') (no missing_ok) while planning, failing with 42704 for a
-- tenant-free relay whatever the other branch says. So tenant_isolation now applies to spa_app and
-- spa_migrator (the only other roles with any privilege here) and the relay policies to spa_relay
-- alone. ENABLE + FORCE RLS stay as they are: the relay is still bound by policies, never BYPASSRLS.
-- A role added later that gets a grant on outbox_events must be added to one of these policies;
-- with none it sees and changes nothing (fail closed).
-- The relay claims pending rows of every tenant oldest first, ORDER BY (created_at, id) FOR NO KEY
-- UPDATE SKIP LOCKED: this partial index serves that order (outbox_events_pending_idx, led by
-- tenant_id, stays for per-tenant polling as spa_app).
CREATE INDEX "outbox_events_relay_claim_idx" ON "outbox_events" USING btree ("created_at","id") WHERE "outbox_events"."published_at" IS NULL;--> statement-breakpoint
-- relay_read: pending rows plus those published in the last day (UPDATE ... RETURNING and checking a
-- mark need them); older history is invisible. relay_mark_published: pending rows only, into a
-- published one stamped no earlier than created_at and at most a minute ahead of the server clock.
CREATE POLICY "relay_read" ON "outbox_events" AS PERMISSIVE FOR SELECT TO "spa_relay" USING (published_at IS NULL OR published_at > now() - interval '1 day');--> statement-breakpoint
CREATE POLICY "relay_mark_published" ON "outbox_events" AS PERMISSIVE FOR UPDATE TO "spa_relay" USING (published_at IS NULL) WITH CHECK (published_at IS NOT NULL AND published_at >= created_at AND published_at <= now() + interval '1 minute');--> statement-breakpoint
ALTER POLICY "tenant_isolation" ON "outbox_events" TO spa_app, spa_migrator;--> statement-breakpoint
-- ===== Hand-written below.
-- Privileges: SELECT (claim; also needed by FOR UPDATE and by UPDATE ... WHERE) and UPDATE of the
-- published_at column only, on outbox_events only. SELECT ... FOR UPDATE needs UPDATE on at least
-- one column, which published_at provides. No UPDATE of updated_at (it stays the insert time), no
-- table-wide UPDATE, no INSERT, DELETE, TRUNCATE (bypasses RLS), REFERENCES or TRIGGER, and nothing
-- on audit_logs, its partitions, functions or any tenant table. The REVOKE makes a re-run explicit.
-- Updating published_at alone fires no foreign key check: neither key (tenant_id, id) changes.
REVOKE ALL ON TABLE "outbox_events" FROM spa_relay;
--> statement-breakpoint
GRANT SELECT ON TABLE "outbox_events" TO spa_relay;
--> statement-breakpoint
GRANT UPDATE ("published_at") ON TABLE "outbox_events" TO spa_relay;
