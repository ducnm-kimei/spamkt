-- S2-05c; erd.md §2.1, §10; US-INB-03; ADR 0001 media.
-- CLAUDE.md invariants 1, 7; generated-format DDL, manually assembled without a snapshot.
-- Rollback: DROP TABLE attachments; DROP FUNCTION public.attachments_final();
-- S2-09 ingest: invalid href must produce a failed row with error_code and source_url NULL,
-- rather than rolling back the entire message. HTTPS scheme matching is case-insensitive.
CREATE TABLE "attachments" (
 "id" uuid NOT NULL,
 "tenant_id" uuid NOT NULL,
 "message_id" uuid NOT NULL,
 "message_sent_at" timestamp with time zone NOT NULL,
 "position" smallint DEFAULT 0 NOT NULL,
 "kind" text NOT NULL,
 "status" text DEFAULT 'pending' NOT NULL,
 "error_code" text,
 "attempts" smallint DEFAULT 0 NOT NULL,
 "source_url" text,
 "storage_key" text,
 "thumbnail_key" text,
 "mime_type" text,
 "size_bytes" bigint,
 "file_name" text,
 "width" integer,
 "height" integer,
 "duration_ms" integer,
 "stored_at" timestamp with time zone,
 "created_at" timestamp with time zone DEFAULT now() NOT NULL,
 "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
 CONSTRAINT "attachments_pkey" PRIMARY KEY("id"),
 CONSTRAINT "attachments_message_position_key" UNIQUE("tenant_id","message_id","position"),
 CONSTRAINT "attachments_message_fk" FOREIGN KEY ("tenant_id","message_id","message_sent_at") REFERENCES "public"."messages"("tenant_id","id","sent_at"),
 CONSTRAINT "attachments_kind" CHECK (kind IN ('photo', 'video', 'file', 'voice', 'sticker')),
 CONSTRAINT "attachments_status" CHECK (status IN ('pending', 'stored', 'failed')),
 CONSTRAINT "attachments_position" CHECK (position BETWEEN 0 AND 99),
 CONSTRAINT "attachments_attempts" CHECK (attempts BETWEEN 0 AND 100),
 CONSTRAINT "attachments_error_code" CHECK (error_code ~ '^[a-z0-9_]{1,64}$'),
 CONSTRAINT "attachments_failed_has_error" CHECK (status <> 'failed' OR error_code IS NOT NULL),
 CONSTRAINT "attachments_source_url" CHECK (char_length(source_url) BETWEEN 1 AND 2000 AND source_url ~* '^https://'),
 CONSTRAINT "attachments_source_cleared" CHECK (status <> 'stored' OR source_url IS NULL),
 CONSTRAINT "attachments_stored_has_key" CHECK ((status = 'stored') = (storage_key IS NOT NULL)),
 CONSTRAINT "attachments_stored_at" CHECK ((status = 'stored') = (stored_at IS NOT NULL)),
 CONSTRAINT "attachments_storage_key_prefix" CHECK (storage_key LIKE 'tenants/' || tenant_id::text || '/media/%' AND char_length(storage_key) <= 1024 AND position('..' IN storage_key) = 0),
 CONSTRAINT "attachments_thumbnail_key_prefix" CHECK (thumbnail_key LIKE 'tenants/' || tenant_id::text || '/media/%' AND char_length(thumbnail_key) <= 1024 AND position('..' IN thumbnail_key) = 0),
 CONSTRAINT "attachments_thumbnail_needs_storage" CHECK (thumbnail_key IS NULL OR storage_key IS NOT NULL),
 CONSTRAINT "attachments_mime_type" CHECK (mime_type ~ '^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$'),
 CONSTRAINT "attachments_size" CHECK (size_bytes BETWEEN 0 AND 52428800),
 CONSTRAINT "attachments_file_name_length" CHECK (char_length(file_name) BETWEEN 1 AND 2000),
 CONSTRAINT "attachments_dimensions" CHECK (width >= 0 AND height >= 0),
 CONSTRAINT "attachments_duration" CHECK (duration_ms >= 0)
);
--> statement-breakpoint
ALTER TABLE "attachments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "attachments_pending_idx" ON "attachments" USING btree ("tenant_id","status","created_at") WHERE "attachments"."status" = 'pending';
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "attachments" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
-- Hand-written runtime protections.
ALTER TABLE "attachments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "attachments" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "attachments" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("attempts", "duration_ms", "error_code", "height", "mime_type", "size_bytes", "source_url", "status", "storage_key", "stored_at", "thumbnail_key", "updated_at", "width") ON TABLE "attachments" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."attachments"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
-- Stored media is final; a thumbnail may be filled once, and retry must advance attempts.
CREATE FUNCTION public.attachments_final() RETURNS trigger
 LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
BEGIN
 IF OLD.status = 'stored' AND
   (NEW.status IS DISTINCT FROM OLD.status
    OR NEW.storage_key IS DISTINCT FROM OLD.storage_key
    OR NEW.stored_at IS DISTINCT FROM OLD.stored_at) THEN
  RAISE EXCEPTION 'stored attachment is immutable' USING ERRCODE = '23514';
 END IF;
 IF OLD.thumbnail_key IS NOT NULL AND NEW.thumbnail_key IS DISTINCT FROM OLD.thumbnail_key THEN
  RAISE EXCEPTION 'attachment thumbnail is immutable once set' USING ERRCODE = '23514';
 END IF;
 IF OLD.status = 'failed' AND NEW.status = 'pending' AND NEW.attempts <= OLD.attempts THEN
  RAISE EXCEPTION 'attachment retry must advance attempts' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.attachments_final() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "media_final" BEFORE UPDATE ON "public"."attachments"
 FOR EACH ROW EXECUTE FUNCTION public.attachments_final();
