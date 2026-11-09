-- S3-05a; erd.md §2.1, §7 decision 25, §12; CLAUDE.md invariants 1, 7; tenant-data and
-- db-migration skills. Hand-written, no snapshot (as 0030-0047).
-- push_subscriptions: one row per device endpoint in a tenant. The endpoint (a URL carrying the
-- right to push to the device) and the p256dh/auth keys are stored only as platform/crypto
-- envelopes (_enc, AAD bound to tenant_id + id); endpoint_bidx = blindIndex('push_endpoint', ...)
-- is the immutable upsert key (no UPDATE grant). The (session, user) composite FK keeps a device
-- bound to the session that registered it: deleting the session removes its subscriptions.
-- user_notification_settings: no row = defaults; quiet hours are wall-clock times in the fixed
-- zone Asia/Ho_Chi_Minh (no zone column); no DELETE. The tenant privacy mode is the
-- tenants.settings key push.privacyMode (zod, S3-14), not a column.
-- Safe in one transaction: new tables, indexes, triggers and GRANTs, plus one UNIQUE constraint on
-- the small user_sessions table (its (tenant_id, id) is already unique, so it cannot fail);
-- reuse the existing refuse_truncate().
-- Rollback: BEGIN; DROP TABLE "user_notification_settings"; DROP TABLE "push_subscriptions";
-- ALTER TABLE "user_sessions" DROP CONSTRAINT "user_sessions_tenant_id_id_user_id_key"; COMMIT;
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_tenant_id_id_user_id_key" UNIQUE("tenant_id","id","user_id");
--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"device_label" text,
	"endpoint_enc" bytea NOT NULL,
	"p256dh_enc" bytea NOT NULL,
	"auth_enc" bytea NOT NULL,
	"key_version" integer NOT NULL,
	"endpoint_bidx" bytea NOT NULL,
	"last_success_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_subscriptions_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "push_subscriptions_endpoint_key" UNIQUE("tenant_id","endpoint_bidx"),
	CONSTRAINT "push_subscriptions_platform" CHECK ("platform" IN ('android','ios','desktop','other')),
	CONSTRAINT "push_subscriptions_device_label_length" CHECK (char_length("device_label") BETWEEN 1 AND 60),
	CONSTRAINT "push_subscriptions_endpoint_envelope" CHECK (octet_length("endpoint_enc") BETWEEN 33 AND 16416),
	CONSTRAINT "push_subscriptions_p256dh_envelope" CHECK (octet_length("p256dh_enc") BETWEEN 33 AND 16416),
	CONSTRAINT "push_subscriptions_auth_envelope" CHECK (octet_length("auth_enc") BETWEEN 33 AND 16416),
	CONSTRAINT "push_subscriptions_endpoint_bidx_length" CHECK (octet_length("endpoint_bidx") = 32),
	CONSTRAINT "push_subscriptions_key_version_positive" CHECK ("key_version" >= 1),
	CONSTRAINT "push_subscriptions_failure_count_nonnegative" CHECK ("failure_count" >= 0),
	CONSTRAINT "push_subscriptions_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "push_subscriptions_session_fk" FOREIGN KEY ("tenant_id","session_id","user_id") REFERENCES "public"."user_sessions"("tenant_id","id","user_id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "push_subscriptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "push_subscriptions_user_idx" ON "push_subscriptions" USING btree ("tenant_id", "user_id");
--> statement-breakpoint
CREATE INDEX "push_subscriptions_session_idx" ON "push_subscriptions" USING btree ("tenant_id", "session_id");
--> statement-breakpoint
CREATE TABLE "user_notification_settings" (
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"push_enabled" boolean DEFAULT true NOT NULL,
	"kinds_disabled" text[] DEFAULT '{}'::text[] NOT NULL,
	"quiet_enabled" boolean DEFAULT false NOT NULL,
	"quiet_start" time,
	"quiet_end" time,
	"quiet_mode" text DEFAULT 'custom' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_notification_settings_pkey" PRIMARY KEY("tenant_id","user_id"),
	CONSTRAINT "user_notification_settings_kinds_disabled" CHECK ("kinds_disabled" <@ ARRAY['message','queue','mention','assigned','sla']::text[]),
	CONSTRAINT "user_notification_settings_quiet_window" CHECK (NOT "quiet_enabled" OR ("quiet_start" IS NOT NULL AND "quiet_end" IS NOT NULL AND "quiet_start" <> "quiet_end")),
	CONSTRAINT "user_notification_settings_quiet_mode" CHECK ("quiet_mode" IN ('custom','shift')),
	CONSTRAINT "user_notification_settings_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "user_notification_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- ===== Hand-written below. FORCE applies to the owner too.
CREATE POLICY "tenant_isolation" ON "push_subscriptions" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "push_subscriptions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "push_subscriptions" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "push_subscriptions" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("auth_enc", "device_label", "endpoint_enc", "failure_count", "key_version", "last_failure_at", "last_success_at", "p256dh_enc", "platform", "session_id", "updated_at", "user_id") ON TABLE "push_subscriptions" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."push_subscriptions" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "user_notification_settings" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "user_notification_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "user_notification_settings" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "user_notification_settings" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("kinds_disabled", "push_enabled", "quiet_enabled", "quiet_end", "quiet_mode", "quiet_start", "updated_at") ON TABLE "user_notification_settings" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."user_notification_settings" FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
