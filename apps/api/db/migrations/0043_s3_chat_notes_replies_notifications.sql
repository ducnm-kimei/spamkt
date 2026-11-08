-- S3-02b; erd.md §2.1, §12, decisions 24, 26; CLAUDE.md invariants 1, 2, 6, 7;
-- tenant-data and db-migration skills. Hand-written, no snapshot (as 0030-0042).
-- Safe in one transaction: only new tables, a new function, indexes, triggers and GRANTs.
-- Rollback (as spa_migrator):
-- BEGIN; DROP TABLE "notifications"; DROP TABLE "quick_replies"; DROP TABLE "internal_note_mentions";
-- DROP TABLE "internal_notes"; DROP FUNCTION "public"."refuse_column_change"(); COMMIT;
-- Refuses a change of the listed columns, for every role (the owner included; 42501).
-- Fails closed like keep_once_set: no argument (22023), unknown column (42703).
CREATE FUNCTION "public"."refuse_column_change"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
 old_row jsonb := to_jsonb(OLD);
 new_row jsonb := to_jsonb(NEW);
 col text;
BEGIN
 IF TG_NARGS = 0 THEN
  RAISE EXCEPTION 'refuse_column_change on % needs at least one column argument', TG_TABLE_NAME USING ERRCODE = '22023';
 END IF;
 FOREACH col IN ARRAY TG_ARGV LOOP
  IF NOT old_row ? col THEN
   RAISE EXCEPTION 'refuse_column_change: %.% does not exist', TG_TABLE_NAME, col USING ERRCODE = '42703';
  END IF;
  IF old_row -> col IS DISTINCT FROM new_row -> col THEN
   RAISE EXCEPTION '%.% cannot change', TG_TABLE_NAME, col USING ERRCODE = '42501';
  END IF;
 END LOOP;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."refuse_column_change"() FROM PUBLIC;
--> statement-breakpoint
CREATE TABLE "internal_notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"author_user_id" uuid NOT NULL,
	"body" text NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "internal_notes_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "internal_notes_body_length" CHECK (char_length("body") BETWEEN 1 AND 4000),
	CONSTRAINT "internal_notes_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id","branch_id") REFERENCES "public"."conversations"("tenant_id","id","branch_id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "internal_notes_author_fk" FOREIGN KEY ("tenant_id","author_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "internal_notes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "internal_notes_conversation_recent_idx" ON "internal_notes" USING btree ("tenant_id","conversation_id","created_at" DESC,"id" DESC);
--> statement-breakpoint
CREATE INDEX "internal_notes_author_idx" ON "internal_notes" USING btree ("tenant_id","author_user_id");
--> statement-breakpoint
CREATE TABLE "internal_note_mentions" (
	"tenant_id" uuid NOT NULL,
	"note_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "internal_note_mentions_pkey" PRIMARY KEY("tenant_id","note_id","user_id"),
	CONSTRAINT "internal_note_mentions_note_fk" FOREIGN KEY ("tenant_id","note_id") REFERENCES "public"."internal_notes"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "internal_note_mentions_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "internal_note_mentions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "internal_note_mentions_user_idx" ON "internal_note_mentions" USING btree ("tenant_id","user_id");
--> statement-breakpoint
CREATE TABLE "quick_replies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"created_by" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quick_replies_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "quick_replies_title_length" CHECK (char_length("title") BETWEEN 1 AND 100),
	CONSTRAINT "quick_replies_body_length" CHECK (char_length("body") BETWEEN 1 AND 2000),
	CONSTRAINT "quick_replies_version_positive" CHECK ("version" >= 1),
	CONSTRAINT "quick_replies_branch_fk" FOREIGN KEY ("tenant_id","branch_id") REFERENCES "public"."branches"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "quick_replies_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "quick_replies" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "quick_replies_branch_idx" ON "quick_replies" USING btree ("tenant_id","branch_id");
--> statement-breakpoint
CREATE INDEX "quick_replies_created_by_idx" ON "quick_replies" USING btree ("tenant_id","created_by");
--> statement-breakpoint
CREATE UNIQUE INDEX "quick_replies_title_key" ON "quick_replies" USING btree ("tenant_id", COALESCE("branch_id", '00000000-0000-0000-0000-000000000000'::uuid), lower("title"));
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"conversation_id" uuid,
	"ref_id" uuid,
	"dedupe_key" text NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "notifications_kind" CHECK ("kind" IN ('mention', 'assigned', 'queue', 'sla')),
	CONSTRAINT "notifications_dedupe_key_length" CHECK (char_length("dedupe_key") BETWEEN 1 AND 200),
	CONSTRAINT "notifications_dedupe_key" UNIQUE("tenant_id","user_id","dedupe_key"),
	CONSTRAINT "notifications_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "notifications_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "notifications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "notifications_user_unread_idx" ON "notifications" USING btree ("tenant_id","user_id","read_at","created_at" DESC);
--> statement-breakpoint
CREATE INDEX "notifications_conversation_idx" ON "notifications" USING btree ("tenant_id","conversation_id");
--> statement-breakpoint
-- ===== Hand-written below. FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "internal_notes" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "internal_notes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "internal_notes" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE "internal_notes" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("author_user_id","body","branch_id","conversation_id","id","tenant_id") ON TABLE "internal_notes" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("deleted_at","updated_at") ON TABLE "internal_notes" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "body_final" BEFORE UPDATE ON "public"."internal_notes" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_column_change"('body');
--> statement-breakpoint
CREATE TRIGGER "deleted_at_final" BEFORE UPDATE OF "deleted_at" ON "public"."internal_notes" FOR EACH ROW EXECUTE FUNCTION "public"."keep_once_set"('deleted_at');
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."internal_notes" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "internal_note_mentions" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "internal_note_mentions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "internal_note_mentions" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "internal_note_mentions" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."internal_note_mentions" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "quick_replies" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "quick_replies" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "quick_replies" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "quick_replies" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("body","title","updated_at","version") ON TABLE "quick_replies" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "branch_final" BEFORE UPDATE ON "public"."quick_replies" FOR EACH ROW EXECUTE FUNCTION "public"."refuse_column_change"('branch_id');
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."quick_replies" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "notifications" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "notifications" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "notifications" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "notifications" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("read_at","updated_at") ON TABLE "notifications" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."notifications" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
