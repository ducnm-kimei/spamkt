-- S2-04; erd.md §2.1, §9, §10, decisions 10, 11, 12, 20; US-INB-04, -05, -08;
-- Q-07, Q-22 (b); CLAUDE.md invariants 1, 2, 5; tenant-data skill.
-- Generated in drizzle-kit's format, then hand-edited: FKs declared inside CREATE TABLE;
-- everything after `-- ===== Hand-written below.` is added. No snapshot, as in 0030–0032.
-- spa_platform, spa_relay and PUBLIC get nothing. S2 writes only zalo_uid identities.
-- Rollback (one transaction, as spa_migrator):
-- DROP TABLE "conversation_reads"; DROP TABLE "conversations"; DROP TABLE "customer_assignees";
-- DROP TABLE "customer_identities"; DROP TABLE "customers";
CREATE TABLE "customers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"display_name" text,
	"primary_branch_id" uuid NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customers_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "customers_source" CHECK ("customers"."source" IN ('zalo', 'manual', 'booking')),
	CONSTRAINT "customers_display_name_length" CHECK (char_length("customers"."display_name") BETWEEN 1 AND 200),
	CONSTRAINT "customers_primary_branch_fk" FOREIGN KEY ("tenant_id","primary_branch_id") REFERENCES "public"."branches"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "customers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "customer_identities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"channel_account_id" uuid,
	"value" text NOT NULL,
	"value_bidx" "bytea",
	"display_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_identities_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "customer_identities_kind" CHECK ("customer_identities"."kind" IN ('zalo_uid', 'phone')),
	CONSTRAINT "customer_identities_zalo_uid_has_account" CHECK (("customer_identities"."kind" = 'zalo_uid') = ("customer_identities"."channel_account_id" IS NOT NULL)),
	CONSTRAINT "customer_identities_phone_has_bidx" CHECK (("customer_identities"."kind" = 'phone') = ("customer_identities"."value_bidx" IS NOT NULL)),
	CONSTRAINT "customer_identities_bidx_length" CHECK (octet_length("customer_identities"."value_bidx") = 32),
	CONSTRAINT "customer_identities_zalo_uid_value" CHECK ("customer_identities"."kind" <> 'zalo_uid' OR char_length("customer_identities"."value") BETWEEN 1 AND 128),
	CONSTRAINT "customer_identities_phone_value" CHECK ("customer_identities"."kind" <> 'phone' OR "customer_identities"."value" ~ '^\+[1-9][0-9]{6,14}$'),
	CONSTRAINT "customer_identities_display_name_length" CHECK (char_length("customer_identities"."display_name") BETWEEN 1 AND 200),
	CONSTRAINT "customer_identities_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_identities_channel_account_fk" FOREIGN KEY ("tenant_id","channel_account_id") REFERENCES "public"."channel_accounts"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "customer_identities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "customer_assignees" (
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"assigned_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_assignees_pkey" PRIMARY KEY("tenant_id","customer_id","user_id"),
	CONSTRAINT "customer_assignees_kind" CHECK ("customer_assignees"."kind" IN ('sale', 'technician', 'doctor')),
	CONSTRAINT "customer_assignees_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_assignees_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_assignees_assigned_by_fk" FOREIGN KEY ("tenant_id","assigned_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "customer_assignees" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"channel_account_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"thread_type" text NOT NULL,
	"thread_id" text NOT NULL,
	"customer_id" uuid,
	"title" text,
	"status" text DEFAULT 'new' NOT NULL,
	"status_at" timestamp with time zone NOT NULL,
	"last_message_at" timestamp with time zone NOT NULL,
	"last_message_id" uuid,
	"last_message_preview" text,
	"last_message_direction" text,
	"last_inbound_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "conversations_thread_key" UNIQUE("tenant_id","channel_account_id","thread_type","thread_id"),
	CONSTRAINT "conversations_thread_type" CHECK ("conversations"."thread_type" IN ('user', 'group')),
	CONSTRAINT "conversations_status" CHECK ("conversations"."status" IN ('new', 'open', 'waiting', 'done')),
	CONSTRAINT "conversations_customer_matches_thread" CHECK (("conversations"."thread_type" = 'user') = ("conversations"."customer_id" IS NOT NULL)),
	CONSTRAINT "conversations_title_group_only" CHECK ("conversations"."thread_type" = 'group' OR "conversations"."title" IS NULL),
	CONSTRAINT "conversations_thread_id_length" CHECK (char_length("conversations"."thread_id") BETWEEN 1 AND 128),
	CONSTRAINT "conversations_title_length" CHECK (char_length("conversations"."title") BETWEEN 1 AND 200),
	CONSTRAINT "conversations_preview_length" CHECK (char_length("conversations"."last_message_preview") <= 100),
	CONSTRAINT "conversations_last_direction" CHECK ("conversations"."last_message_direction" IN ('inbound', 'outbound')),
	CONSTRAINT "conversations_channel_account_fk" FOREIGN KEY ("tenant_id","channel_account_id","branch_id") REFERENCES "public"."channel_accounts"("tenant_id","id","branch_id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "conversations_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "conversations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "conversation_reads" (
	"tenant_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"last_read_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_reads_pkey" PRIMARY KEY("tenant_id","conversation_id","user_id"),
	CONSTRAINT "conversation_reads_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "conversation_reads_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "conversation_reads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "customers_primary_branch_idx" ON "customers" USING btree ("tenant_id","primary_branch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_identities_zalo_uid_key" ON "customer_identities" USING btree ("tenant_id","channel_account_id","value") WHERE "customer_identities"."kind" = 'zalo_uid';--> statement-breakpoint
CREATE UNIQUE INDEX "customer_identities_phone_key" ON "customer_identities" USING btree ("tenant_id","value_bidx") WHERE "customer_identities"."kind" = 'phone';--> statement-breakpoint
CREATE INDEX "customer_identities_customer_idx" ON "customer_identities" USING btree ("tenant_id","customer_id");--> statement-breakpoint
CREATE INDEX "customer_assignees_user_idx" ON "customer_assignees" USING btree ("tenant_id","user_id","customer_id");--> statement-breakpoint
CREATE INDEX "conversations_branch_recent_idx" ON "conversations" USING btree ("tenant_id","branch_id","last_message_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "conversations_recent_idx" ON "conversations" USING btree ("tenant_id","last_message_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "conversations_account_recent_idx" ON "conversations" USING btree ("tenant_id","channel_account_id","last_message_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "conversations_customer_idx" ON "conversations" USING btree ("tenant_id","customer_id");--> statement-breakpoint
CREATE INDEX "conversation_reads_user_idx" ON "conversation_reads" USING btree ("tenant_id","user_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customers" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_identities" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_assignees" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "conversations" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "conversation_reads" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
-- ===== Hand-written below. FORCE applies to the owner too.
ALTER TABLE "customers" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customers" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "customer_identities" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_identities" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "customer_assignees" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_assignees" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "conversations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "conversations" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "conversation_reads" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "conversation_reads" FROM PUBLIC;
--> statement-breakpoint
-- spa_app: read and insert; updates restricted to the listed columns.
GRANT SELECT, INSERT ON TABLE "customers" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("display_name", "primary_branch_id", "updated_at") ON TABLE "customers" TO spa_app;
--> statement-breakpoint
-- spa_app: read and insert; no UPDATE or DELETE in S2.
GRANT SELECT, INSERT ON TABLE "customer_identities" TO spa_app;
--> statement-breakpoint
-- spa_app: read-only until S3.
GRANT SELECT ON TABLE "customer_assignees" TO spa_app;
--> statement-breakpoint
-- spa_app: read and insert; updates restricted to the listed columns.
GRANT SELECT, INSERT ON TABLE "conversations" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("last_inbound_at", "last_message_at", "last_message_direction", "last_message_id", "last_message_preview", "status", "status_at", "title", "updated_at") ON TABLE "conversations" TO spa_app;
--> statement-breakpoint
-- spa_app: read and insert; updates restricted to the listed columns.
GRANT SELECT, INSERT ON TABLE "conversation_reads" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("last_read_at", "updated_at") ON TABLE "conversation_reads" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customers"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_identities"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_assignees"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."conversations"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."conversation_reads"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
