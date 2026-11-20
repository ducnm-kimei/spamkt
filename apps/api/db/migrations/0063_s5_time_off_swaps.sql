-- S5-03a; erd.md sections 2.2 and 15; CLAUDE.md invariants 1 and 8.
-- Time-off and shift-swap requests with append-only status history. Overlap and transitions are
-- checked by the scheduling service; request notes are intentionally absent from history.
-- Only spa_app receives tenant-scoped access. No platform, gateway or relay grants or RLS exception.
-- Safe in one transaction: adds four tables, ordinary indexes, grants and triggers only.
-- Rollback before dependent migrations: BEGIN; DROP TABLE shift_swap_request_history;
-- DROP TABLE shift_swap_requests; DROP TABLE time_off_request_history;
-- DROP TABLE time_off_requests; COMMIT.
CREATE TABLE "time_off_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"all_day" boolean DEFAULT false NOT NULL,
	"reason" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_by" uuid NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_reason" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_off_requests_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "time_off_requests_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id"),
	CONSTRAINT "time_off_requests_performer_fk" FOREIGN KEY ("tenant_id", "branch_id", "user_id") REFERENCES "public"."branch_performers" ("tenant_id", "branch_id", "user_id"),
	CONSTRAINT "time_off_requests_requested_by_fk" FOREIGN KEY ("tenant_id", "requested_by") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "time_off_requests_decided_by_fk" FOREIGN KEY ("tenant_id", "decided_by") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "time_off_requests_range" CHECK ("starts_at" < "ends_at"),
	CONSTRAINT "time_off_requests_reason_length" CHECK (char_length("reason") <= 500),
	CONSTRAINT "time_off_requests_status" CHECK ("status" IN ('pending','approved','rejected','cancelled')),
	CONSTRAINT "time_off_requests_decision_reason_length" CHECK (char_length("decision_reason") <= 200),
	CONSTRAINT "time_off_requests_decision_reason_rejected" CHECK ("decision_reason" IS NULL OR "status" = 'rejected'),
	CONSTRAINT "time_off_requests_version_positive" CHECK ("version" >= 1),
	CONSTRAINT "time_off_requests_decision_fields_pair" CHECK (("decided_by" IS NULL) = ("decided_at" IS NULL)),
	CONSTRAINT "time_off_requests_decision_status_pair" CHECK (("status" IN ('approved','rejected')) = ("decided_by" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "time_off_requests_active_user_starts_idx" ON "time_off_requests" USING btree ("tenant_id", "user_id", "starts_at") WHERE "status" IN ('pending','approved');
--> statement-breakpoint
CREATE INDEX "time_off_requests_branch_status_starts_idx" ON "time_off_requests" USING btree ("tenant_id", "branch_id", "status", "starts_at");
--> statement-breakpoint
CREATE INDEX "time_off_requests_performer_idx" ON "time_off_requests" USING btree ("tenant_id", "branch_id", "user_id");
--> statement-breakpoint
CREATE INDEX "time_off_requests_requested_by_idx" ON "time_off_requests" USING btree ("tenant_id", "requested_by");
--> statement-breakpoint
CREATE INDEX "time_off_requests_decided_by_idx" ON "time_off_requests" USING btree ("tenant_id", "decided_by") WHERE "decided_by" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "time_off_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "time_off_requests" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "time_off_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "time_off_requests" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "time_off_requests" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("status", "decided_by", "decided_at", "decision_reason", "version", "updated_at") ON TABLE "time_off_requests" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."time_off_requests" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "shift_swap_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"source_work_date" date NOT NULL,
	"target_work_date" date NOT NULL,
	"target_template_id" uuid NOT NULL,
	"reason" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_reason" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shift_swap_requests_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "shift_swap_requests_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "public"."branches" ("tenant_id", "id"),
	CONSTRAINT "shift_swap_requests_performer_fk" FOREIGN KEY ("tenant_id", "branch_id", "user_id") REFERENCES "public"."branch_performers" ("tenant_id", "branch_id", "user_id"),
	CONSTRAINT "shift_swap_requests_target_template_fk" FOREIGN KEY ("tenant_id", "target_template_id", "branch_id") REFERENCES "public"."shift_templates" ("tenant_id", "id", "branch_id"),
	CONSTRAINT "shift_swap_requests_decided_by_fk" FOREIGN KEY ("tenant_id", "decided_by") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "shift_swap_requests_reason_length" CHECK (char_length("reason") <= 500),
	CONSTRAINT "shift_swap_requests_status" CHECK ("status" IN ('pending','approved','rejected','cancelled')),
	CONSTRAINT "shift_swap_requests_decision_reason_length" CHECK (char_length("decision_reason") <= 200),
	CONSTRAINT "shift_swap_requests_decision_reason_rejected" CHECK ("decision_reason" IS NULL OR "status" = 'rejected'),
	CONSTRAINT "shift_swap_requests_version_positive" CHECK ("version" >= 1),
	CONSTRAINT "shift_swap_requests_decision_fields_pair" CHECK (("decided_by" IS NULL) = ("decided_at" IS NULL)),
	CONSTRAINT "shift_swap_requests_decision_status_pair" CHECK (("status" IN ('approved','rejected')) = ("decided_by" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "shift_swap_requests_source_idx" ON "shift_swap_requests" USING btree ("tenant_id", "branch_id", "user_id", "source_work_date");
--> statement-breakpoint
CREATE INDEX "shift_swap_requests_target_template_idx" ON "shift_swap_requests" USING btree ("tenant_id", "target_template_id", "branch_id");
--> statement-breakpoint
CREATE INDEX "shift_swap_requests_target_status_idx" ON "shift_swap_requests" USING btree ("tenant_id", "branch_id", "status", "target_work_date");
--> statement-breakpoint
CREATE INDEX "shift_swap_requests_decided_by_idx" ON "shift_swap_requests" USING btree ("tenant_id", "decided_by") WHERE "decided_by" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "shift_swap_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "shift_swap_requests" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "shift_swap_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "shift_swap_requests" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "shift_swap_requests" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("status", "decided_by", "decided_at", "decision_reason", "version", "updated_at") ON TABLE "shift_swap_requests" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."shift_swap_requests" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "time_off_request_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "time_off_request_history_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "time_off_request_history_request_fk" FOREIGN KEY ("tenant_id", "request_id") REFERENCES "public"."time_off_requests" ("tenant_id", "id"),
	CONSTRAINT "time_off_request_history_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "time_off_request_history_from_status" CHECK ("from_status" IN ('pending','approved','rejected','cancelled')),
	CONSTRAINT "time_off_request_history_to_status" CHECK ("to_status" IN ('pending','approved','rejected','cancelled'))
);
--> statement-breakpoint
CREATE INDEX "time_off_request_history_request_idx" ON "time_off_request_history" USING btree ("tenant_id", "request_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX "time_off_request_history_actor_idx" ON "time_off_request_history" USING btree ("tenant_id", "actor_user_id") WHERE "actor_user_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "time_off_request_history" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "time_off_request_history" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "time_off_request_history" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "time_off_request_history" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "time_off_request_history" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "request_id", "from_status", "to_status", "actor_user_id") ON TABLE "time_off_request_history" TO spa_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "time_off_request_history" FROM spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."time_off_request_history" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."time_off_request_history" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TABLE "shift_swap_request_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "shift_swap_request_history_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "shift_swap_request_history_request_fk" FOREIGN KEY ("tenant_id", "request_id") REFERENCES "public"."shift_swap_requests" ("tenant_id", "id"),
	CONSTRAINT "shift_swap_request_history_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "public"."users" ("tenant_id", "id"),
	CONSTRAINT "shift_swap_request_history_from_status" CHECK ("from_status" IN ('pending','approved','rejected','cancelled')),
	CONSTRAINT "shift_swap_request_history_to_status" CHECK ("to_status" IN ('pending','approved','rejected','cancelled'))
);
--> statement-breakpoint
CREATE INDEX "shift_swap_request_history_request_idx" ON "shift_swap_request_history" USING btree ("tenant_id", "request_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX "shift_swap_request_history_actor_idx" ON "shift_swap_request_history" USING btree ("tenant_id", "actor_user_id") WHERE "actor_user_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "shift_swap_request_history" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "shift_swap_request_history" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "shift_swap_request_history" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "shift_swap_request_history" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "shift_swap_request_history" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("id", "tenant_id", "request_id", "from_status", "to_status", "actor_user_id") ON TABLE "shift_swap_request_history" TO spa_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "shift_swap_request_history" FROM spa_app;
--> statement-breakpoint
CREATE TRIGGER "append_only" BEFORE UPDATE OR DELETE ON "public"."shift_swap_request_history" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_update_delete"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."shift_swap_request_history" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
