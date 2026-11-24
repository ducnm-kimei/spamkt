-- S6-03b; erd.md sections 2.3 and 16 (campaign_status_history); CLAUDE.md invariants 1 and 8.
-- Append-only history of campaigns.status: one row per transition, written in the same transaction
-- as the campaigns update. actor_user_id NULL means the system; reason_code is a code only (never the
-- rejection reason text). No branch_id: scope is filtered by joining campaigns. No updated_at.
-- Only spa_app has access (SELECT, column INSERT without created_at), under forced tenant RLS;
-- no grant to spa_platform, spa_gateway or spa_relay. UPDATE/DELETE/TRUNCATE refused (REVOKE + triggers).
-- New empty table, foreign keys declared inside CREATE TABLE: safe in one transaction after 0067.
-- Rollback before any dependent migrations: BEGIN; DROP TABLE campaign_status_history; COMMIT;
CREATE TABLE "campaign_status_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"actor_user_id" uuid,
	"reason_code" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "campaign_status_history_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "campaign_status_history_campaign_fk" FOREIGN KEY ("tenant_id", "campaign_id") REFERENCES "public"."campaigns" ("tenant_id", "id"),
	CONSTRAINT "campaign_status_history_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "campaign_status_history_from_status" CHECK ("from_status" IN ('draft', 'pending_approval', 'scheduled', 'running', 'paused', 'auto_paused', 'completed', 'cancelled', 'rejected')),
	CONSTRAINT "campaign_status_history_to_status" CHECK ("to_status" IN ('draft', 'pending_approval', 'scheduled', 'running', 'paused', 'auto_paused', 'completed', 'cancelled', 'rejected')),
	CONSTRAINT "campaign_status_history_reason_code_format" CHECK ("reason_code" ~ '^[a-z][a-z0-9_]{0,39}$')
);
--> statement-breakpoint
CREATE INDEX "campaign_status_history_campaign_idx" ON "campaign_status_history" USING btree ("tenant_id", "campaign_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX "campaign_status_history_actor_idx" ON "campaign_status_history" USING btree ("tenant_id", "actor_user_id") WHERE "actor_user_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "campaign_status_history" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "campaign_status_history" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "campaign_status_history" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "campaign_status_history" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "campaign_status_history" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "campaign_id", "from_status", "to_status", "actor_user_id", "reason_code") ON TABLE "campaign_status_history" TO spa_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "campaign_status_history" FROM spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."campaign_status_history" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."campaign_status_history" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
