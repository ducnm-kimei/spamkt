ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_actor_kind";--> statement-breakpoint
-- Hand-edited: unqualified column (drizzle-kit's "audit_logs"."actor_kind" fails with 42P01); added
-- NOT VALID then validated (no full scan while adding). Partitions inherit it (PARTITION OF too).
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_kind" CHECK ("actor_kind" IN ('user', 'system', 'gateway', 'anonymous')) NOT VALID;--> statement-breakpoint
ALTER TABLE "audit_logs" VALIDATE CONSTRAINT "audit_logs_actor_kind";
