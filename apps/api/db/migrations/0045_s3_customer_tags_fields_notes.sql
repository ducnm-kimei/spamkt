-- S3-03b; erd.md §2.1, §7 decision 28, §9; CLAUDE.md invariants 1, 7, 8;
-- tenant-data and db-migration skills. Hand-written, no snapshot (as 0030-0044).
-- Safe in one transaction: only new tables, indexes, triggers and GRANTs.
-- Rollback: BEGIN; DROP TABLE "customer_notes"; DROP TABLE "customer_tags";
-- DROP TABLE "customer_field_defs"; DROP TABLE "customer_tag_defs"; COMMIT;
CREATE TABLE "customer_tag_defs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"color" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_tag_defs_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "customer_tag_defs_name_length" CHECK (char_length("name") BETWEEN 1 AND 40),
	CONSTRAINT "customer_tag_defs_color" CHECK ("color" IN ('rose','amber','emerald','sky','violet','slate','orange','teal'))
);
--> statement-breakpoint
ALTER TABLE "customer_tag_defs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_tag_defs_name_key" ON "customer_tag_defs" USING btree ("tenant_id", lower("name"));
--> statement-breakpoint
CREATE TABLE "customer_tags" (
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"tag_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_tags_pkey" PRIMARY KEY("tenant_id","customer_id","tag_id"),
	CONSTRAINT "customer_tags_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_tags_tag_fk" FOREIGN KEY ("tenant_id","tag_id") REFERENCES "public"."customer_tag_defs"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_tags_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "customer_tags" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "customer_tags_tag_idx" ON "customer_tags" USING btree ("tenant_id", "tag_id", "customer_id");
--> statement-breakpoint
CREATE INDEX "customer_tags_created_by_idx" ON "customer_tags" USING btree ("tenant_id", "created_by");
--> statement-breakpoint
CREATE TABLE "customer_field_defs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"type" text NOT NULL,
	"options" jsonb,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_field_defs_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "customer_field_defs_key" UNIQUE("tenant_id","key"),
	CONSTRAINT "customer_field_defs_key_format" CHECK ("key" ~ '^[a-z][a-z0-9_]{1,39}$'),
	CONSTRAINT "customer_field_defs_label_length" CHECK (char_length("label") BETWEEN 1 AND 60),
	CONSTRAINT "customer_field_defs_type" CHECK ("type" IN ('text','number','date','select','boolean')),
	CONSTRAINT "customer_field_defs_options_match_type" CHECK (("type" = 'select') = ("options" IS NOT NULL)),
	CONSTRAINT "customer_field_defs_options_array" CHECK ("options" IS NULL OR jsonb_typeof("options") = 'array'),
	CONSTRAINT "customer_field_defs_version_positive" CHECK ("version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "customer_field_defs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE "customer_notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"author_user_id" uuid NOT NULL,
	"body" text NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_notes_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "customer_notes_body_length" CHECK (char_length("body") BETWEEN 1 AND 4000),
	CONSTRAINT "customer_notes_customer_fk" FOREIGN KEY ("tenant_id","customer_id") REFERENCES "public"."customers"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "customer_notes_author_fk" FOREIGN KEY ("tenant_id","author_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "customer_notes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "customer_notes_customer_recent_idx" ON "customer_notes" USING btree ("tenant_id", "customer_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "customer_notes_author_idx" ON "customer_notes" USING btree ("tenant_id", "author_user_id");
--> statement-breakpoint
-- ===== Hand-written below. FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "customer_tag_defs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_tag_defs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_tag_defs" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "customer_tag_defs" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("archived_at", "color", "name", "updated_at") ON TABLE "customer_tag_defs" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_tag_defs" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_tags" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_tags" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_tags" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "customer_tags" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_tags" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_field_defs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_field_defs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_field_defs" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "customer_field_defs" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("archived_at", "label", "options", "sort_order", "updated_at", "version") ON TABLE "customer_field_defs" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "definition_final" BEFORE UPDATE ON "public"."customer_field_defs" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_column_change"('key', 'type');
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_field_defs" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_notes" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "customer_notes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "customer_notes" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "customer_notes" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("author_user_id", "body", "customer_id", "id", "tenant_id") ON TABLE "customer_notes" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("deleted_at", "updated_at") ON TABLE "customer_notes" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "body_final" BEFORE UPDATE ON "public"."customer_notes" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_column_change"('body');
--> statement-breakpoint
CREATE TRIGGER "deleted_at_final" BEFORE UPDATE OF "deleted_at" ON "public"."customer_notes" FOR EACH ROW EXECUTE FUNCTION "public"."keep_once_set"('deleted_at');
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."customer_notes" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
