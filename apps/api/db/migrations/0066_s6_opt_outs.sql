-- S6-02a; erd.md sections 2.3 and 16. Hand-written, no snapshot.
-- opt_outs holds the current marketing opt-out state, one row per customer profile (decision 44);
-- opt_out_events is its append-only history (refuse_update_delete() + refuse_truncate()).
-- Only spa_app has access, under forced tenant RLS; no grant to spa_platform, spa_gateway or spa_relay.
-- New empty tables, foreign keys declared inside CREATE TABLE: safe in one transaction after 0065.
-- Rollback before any dependent migrations:
-- BEGIN; DROP TABLE opt_out_events; DROP TABLE opt_outs; COMMIT;
CREATE TABLE "opt_outs" (
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"source_message_id" uuid,
	"source_message_sent_at" timestamptz,
	"changed_by" uuid,
	"changed_at" timestamptz NOT NULL,
	"created_at" timestamptz NOT NULL DEFAULT now(),
	"updated_at" timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT "opt_outs_pkey" PRIMARY KEY ("tenant_id", "customer_id"),
	CONSTRAINT "opt_outs_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "opt_outs_changed_by_fk" FOREIGN KEY ("tenant_id", "changed_by") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "opt_outs_status" CHECK ("status" IN ('opted_out', 'opted_in')),
	CONSTRAINT "opt_outs_source" CHECK ("source" IN ('customer_keyword', 'staff')),
	CONSTRAINT "opt_outs_message_pair" CHECK (("source_message_id" IS NULL) = ("source_message_sent_at" IS NULL)),
	CONSTRAINT "opt_outs_keyword_message" CHECK ("source" <> 'customer_keyword' OR "source_message_id" IS NOT NULL),
	CONSTRAINT "opt_outs_staff_actor" CHECK ("source" <> 'staff' OR "changed_by" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX "opt_outs_changed_by_idx" ON "opt_outs" USING btree ("tenant_id", "changed_by") WHERE "changed_by" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "opt_outs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "opt_outs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "opt_outs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "opt_outs" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "opt_outs" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("status", "source", "source_message_id", "source_message_sent_at", "changed_by", "changed_at", "updated_at") ON TABLE "opt_outs" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."opt_outs" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "opt_out_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"action" text NOT NULL,
	"source" text NOT NULL,
	"reason_code" text NOT NULL,
	"actor_user_id" uuid,
	"source_message_id" uuid,
	"source_message_sent_at" timestamptz,
	"created_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
	CONSTRAINT "opt_out_events_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "opt_out_events_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "public"."customers" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "opt_out_events_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "public"."users" ("tenant_id", "id") ON DELETE restrict,
	CONSTRAINT "opt_out_events_action" CHECK ("action" IN ('opted_out', 'opted_in')),
	CONSTRAINT "opt_out_events_source" CHECK ("source" IN ('customer_keyword', 'staff')),
	CONSTRAINT "opt_out_events_reason_code" CHECK ("reason_code" IN ('keyword', 'customer_request', 'entered_by_mistake')),
	CONSTRAINT "opt_out_events_reason_source" CHECK (("source" = 'customer_keyword') = ("reason_code" = 'keyword')),
	CONSTRAINT "opt_out_events_actor" CHECK (("source" = 'staff') = ("actor_user_id" IS NOT NULL)),
	CONSTRAINT "opt_out_events_message_pair" CHECK (("source_message_id" IS NULL) = ("source_message_sent_at" IS NULL)),
	CONSTRAINT "opt_out_events_message_source" CHECK (("source" = 'customer_keyword') = ("source_message_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "opt_out_events_message_key" ON "opt_out_events" USING btree ("tenant_id", "source_message_id") WHERE "source_message_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "opt_out_events_customer_idx" ON "opt_out_events" USING btree ("tenant_id", "customer_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX "opt_out_events_actor_idx" ON "opt_out_events" USING btree ("tenant_id", "actor_user_id") WHERE "actor_user_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "opt_out_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "opt_out_events" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "opt_out_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "opt_out_events" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "opt_out_events" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "customer_id", "action", "source", "reason_code", "actor_user_id", "source_message_id", "source_message_sent_at") ON TABLE "opt_out_events" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."opt_out_events" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."opt_out_events" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
