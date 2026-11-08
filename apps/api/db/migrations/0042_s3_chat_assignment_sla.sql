-- S3-02a; erd.md §2.1, §9, §10, §12, decisions 11, 21, 22, 23;
-- CLAUDE.md invariants 1, 2, 8; tenant-data and db-migration skills.
-- Hand-written, no snapshot (as 0030-0041).
-- Safe in one transaction: nullable columns without defaults do not rewrite rows;
-- the CHECK sees all-null new columns; ordinary indexes on pilot-sized conversations;
-- otherwise only grants, a new function and new tables.
-- Rollback (as spa_migrator):
-- BEGIN; DROP TABLE "conversation_response_events"; DROP TABLE "customer_assignee_events";
-- DROP FUNCTION "public"."refuse_update_delete"(); DROP INDEX "conversations_awaiting_idx";
-- DROP INDEX "conversations_branch_key"; ALTER TABLE "conversations"
-- DROP CONSTRAINT "conversations_awaiting_user_only", DROP COLUMN "sla_notified_since",
-- DROP COLUMN "awaiting_reply_since"; REVOKE INSERT, DELETE ON "customer_assignees" FROM spa_app; COMMIT;
CREATE FUNCTION "public"."refuse_update_delete"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '42501';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."refuse_update_delete"() FROM PUBLIC;
--> statement-breakpoint
GRANT INSERT, DELETE ON TABLE "customer_assignees" TO spa_app;
--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "awaiting_reply_since" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "sla_notified_since" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_awaiting_user_only" CHECK ("conversations"."thread_type" = 'user' OR "conversations"."awaiting_reply_since" IS NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_branch_key" ON "conversations" USING btree ("tenant_id","id","branch_id");
--> statement-breakpoint
CREATE INDEX "conversations_awaiting_idx" ON "conversations" USING btree ("tenant_id","branch_id","awaiting_reply_since") WHERE "conversations"."awaiting_reply_since" IS NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("awaiting_reply_since", "sla_notified_since") ON TABLE "conversations" TO spa_app;
--> statement-breakpoint
CREATE TABLE "customer_assignee_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"action" text NOT NULL,
	"source" text NOT NULL,
	"actor_user_id" uuid,
	"conversation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_assignee_events_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "customer_assignee_events_kind" CHECK ("customer_assignee_events"."kind" IN ('sale', 'technician', 'doctor')),
	CONSTRAINT "customer_assignee_events_action" CHECK ("customer_assignee_events"."action" IN ('assigned', 'unassigned')),
	CONSTRAINT "customer_assignee_events_source" CHECK ("customer_assignee_events"."source" IN ('self_first_reply', 'manager', 'system')),
	CONSTRAINT "customer_assignee_events_manager_has_actor" CHECK ("customer_assignee_events"."source" <> 'manager' OR "customer_assignee_events"."actor_user_id" IS NOT NULL),
	CONSTRAINT "customer_assignee_events_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_assignee_events_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_assignee_events_actor_fk" FOREIGN KEY ("tenant_id","actor_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_assignee_events_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "customer_assignee_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "customer_assignee_events_customer_recent_idx" ON "customer_assignee_events" USING btree ("tenant_id","customer_id","created_at" DESC);
--> statement-breakpoint
CREATE INDEX "customer_assignee_events_user_idx" ON "customer_assignee_events" USING btree ("tenant_id","user_id");
--> statement-breakpoint
CREATE TABLE "conversation_response_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"inbound_at" timestamp with time zone NOT NULL,
	"responded_at" timestamp with time zone NOT NULL,
	"responder_user_id" uuid,
	"origin" text NOT NULL,
	"response_seconds" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_response_events_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "conversation_response_events_inbound_key" UNIQUE("tenant_id","conversation_id","inbound_at"),
	CONSTRAINT "conversation_response_events_responded_after_inbound" CHECK ("conversation_response_events"."responded_at" >= "conversation_response_events"."inbound_at"),
	CONSTRAINT "conversation_response_events_origin" CHECK ("conversation_response_events"."origin" IN ('staff', 'other_device')),
	CONSTRAINT "conversation_response_events_responder_staff_only" CHECK ("conversation_response_events"."origin" = 'staff' OR "conversation_response_events"."responder_user_id" IS NULL),
	CONSTRAINT "conversation_response_events_response_seconds_nonnegative" CHECK ("conversation_response_events"."response_seconds" >= 0),
	CONSTRAINT "conversation_response_events_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id","branch_id") REFERENCES "public"."conversations"("tenant_id","id","branch_id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "conversation_response_events_responder_fk" FOREIGN KEY ("tenant_id","responder_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "conversation_response_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "conversation_response_events_branch_idx" ON "conversation_response_events" USING btree ("tenant_id","branch_id","responded_at");
--> statement-breakpoint
CREATE INDEX "conversation_response_events_responder_idx" ON "conversation_response_events" USING btree ("tenant_id","responder_user_id","responded_at");
--> statement-breakpoint
-- ===== Hand-written below. FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "customer_assignee_events" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_assignee_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_assignee_events" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_assignee_events" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("action","actor_user_id","conversation_id","customer_id","id","kind","source","tenant_id","user_id") ON TABLE "customer_assignee_events" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."customer_assignee_events"
 FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_assignee_events"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "conversation_response_events" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "conversation_response_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "conversation_response_events" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "conversation_response_events" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("branch_id","conversation_id","id","inbound_at","origin","responded_at","responder_user_id","response_seconds","tenant_id") ON TABLE "conversation_response_events" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."conversation_response_events"
 FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."conversation_response_events"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
