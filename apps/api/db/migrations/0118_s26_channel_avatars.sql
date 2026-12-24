-- S26-01a (CLAUDE.md invariants 1, 5, 7): Zalo avatar source URL + fetch state per channel contact.
-- Hand-written, no snapshot (as 0099). The gateway only records the source URL; S26-02 (API, spa_app)
-- downloads the bytes through the media-fetch guard and owns status/storage columns.
-- Safe in one transaction: a new table and a new trigger function, no enum, no existing data touched.
-- Rollback (spa_migrator): DROP TABLE channel_avatars; DROP FUNCTION channel_avatars_source_change();
CREATE TABLE "channel_avatars" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"channel_account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"external_id" text NOT NULL,
	"source_url" text,
	"storage_key" text,
	"mime_type" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone,
	"fetched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_avatars_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
	CONSTRAINT "channel_avatars_account_key" UNIQUE ("tenant_id", "channel_account_id", "kind", "external_id"),
	CONSTRAINT "channel_avatars_account_fk" FOREIGN KEY ("tenant_id", "channel_account_id") REFERENCES "public"."channel_accounts" ("tenant_id", "id"),
	CONSTRAINT "channel_avatars_kind" CHECK ("kind" IN ('user', 'group')),
	CONSTRAINT "channel_avatars_external_id" CHECK ("external_id" ~ '^[0-9A-Za-z_-]{1,64}$'),
	CONSTRAINT "channel_avatars_source_url" CHECK (char_length("source_url") <= 2000 AND "source_url" ~ '^https://'),
	CONSTRAINT "channel_avatars_storage_key" CHECK (char_length("storage_key") <= 512 AND starts_with("storage_key", 'tenants/' || "tenant_id"::text || '/avatars/')),
	CONSTRAINT "channel_avatars_mime_type" CHECK ("mime_type" ~ '^image/(jpeg|png|webp|gif)$'),
	CONSTRAINT "channel_avatars_status" CHECK ("status" IN ('pending', 'stored', 'failed')),
	CONSTRAINT "channel_avatars_attempts" CHECK ("attempts" >= 0),
	CONSTRAINT "channel_avatars_last_error" CHECK ("last_error" ~ '^[a-z_]{1,64}$'),
	CONSTRAINT "channel_avatars_stored_shape" CHECK ("status" <> 'stored' OR ("source_url" IS NOT NULL AND "storage_key" IS NOT NULL AND "mime_type" IS NOT NULL AND "fetched_at" IS NOT NULL)),
	CONSTRAINT "channel_avatars_no_source_shape" CHECK ("source_url" IS NOT NULL OR ("storage_key" IS NULL AND "mime_type" IS NULL AND "fetched_at" IS NULL AND "last_error" IS NULL AND "next_attempt_at" IS NULL AND "status" = 'pending' AND "attempts" = 0))
);
--> statement-breakpoint
CREATE INDEX "channel_avatars_due_idx" ON "channel_avatars" USING btree ("tenant_id", "next_attempt_at") WHERE "source_url" IS NOT NULL AND "status" <> 'stored';
--> statement-breakpoint
ALTER TABLE "channel_avatars" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "channel_avatars" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "channel_avatars" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A new source URL (or none) invalidates the stored copy's fetch state; the stored key/mime/time are kept
-- on a URL change so the old picture keeps showing until S26-02 replaces it, and cleared when the URL goes.
CREATE FUNCTION "public"."channel_avatars_source_change"() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 IF NEW.source_url IS NOT DISTINCT FROM OLD.source_url THEN RETURN NEW; END IF;
 NEW.status := 'pending';
 NEW.attempts := 0;
 NEW.last_error := NULL;
 NEW.next_attempt_at := NULL;
 IF NEW.source_url IS NULL THEN
  NEW.storage_key := NULL;
  NEW.mime_type := NULL;
  NEW.fetched_at := NULL;
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."channel_avatars_source_change"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "channel_avatars_source_change" BEFORE UPDATE OF "source_url" ON "public"."channel_avatars" FOR EACH ROW EXECUTE FUNCTION "public"."channel_avatars_source_change"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."channel_avatars" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_avatars" FROM PUBLIC, spa_app, spa_gateway, spa_platform, spa_relay;
--> statement-breakpoint
GRANT SELECT ("tenant_id", "id", "channel_account_id", "kind", "external_id", "source_url") ON TABLE "channel_avatars" TO spa_gateway;
--> statement-breakpoint
GRANT INSERT ("tenant_id", "id", "channel_account_id", "kind", "external_id", "source_url") ON TABLE "channel_avatars" TO spa_gateway;
--> statement-breakpoint
GRANT UPDATE ("source_url", "updated_at") ON TABLE "channel_avatars" TO spa_gateway;
--> statement-breakpoint
GRANT SELECT ON TABLE "channel_avatars" TO spa_app;
--> statement-breakpoint
GRANT INSERT ("tenant_id", "id", "channel_account_id", "kind", "external_id", "source_url") ON TABLE "channel_avatars" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("source_url", "storage_key", "mime_type", "status", "attempts", "last_error", "next_attempt_at", "fetched_at", "updated_at") ON TABLE "channel_avatars" TO spa_app;
