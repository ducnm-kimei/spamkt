-- S10-02c: allow the linked customer audit actor (erd.md §18 decision 69;
-- CLAUDE.md invariant 8). Custom CHECK-only migration: no snapshot or column changes.
-- Runs once at deployment, before go-live; takes a short lock on audit_logs and its
-- partitions. NOT VALID then VALIDATE preserves validation on existing and future partitions.
-- Safe in the migrator's single transaction with all pending migrations; no backfill.
-- GRANT, RLS and append-only / platform-actor triggers are unchanged.
-- Rollback: only after no customer rows remain (append-only retention must be respected),
-- DROP audit_logs_customer_has_actor_id, DROP audit_logs_actor_kind and ADD / VALIDATE
-- audit_logs_actor_kind exactly as in 0024 (user, system, gateway, anonymous, platform).
ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_actor_kind";
--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_kind" CHECK (actor_kind IN ('user', 'system', 'gateway', 'anonymous', 'platform', 'customer')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "audit_logs" VALIDATE CONSTRAINT "audit_logs_actor_kind";
--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_customer_has_actor_id" CHECK (actor_kind <> 'customer' OR actor_id IS NOT NULL) NOT VALID;
--> statement-breakpoint
ALTER TABLE "audit_logs" VALIDATE CONSTRAINT "audit_logs_customer_has_actor_id";
