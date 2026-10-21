ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_actor_kind";--> statement-breakpoint
-- Hand-edited: unqualified column (drizzle-kit's "audit_logs"."actor_kind" fails here with 42P01).
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_kind" CHECK ("actor_kind" IN ('user', 'system', 'gateway', 'anonymous'));
