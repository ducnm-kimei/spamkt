-- S2-05b; erd.md §2.1, §10, decisions 8, 9, 17, 18, 20; US-INB-01…03, -06.
-- CLAUDE.md invariants 1, 4, 5, 8; tenant-data and zalo-channel skills.
-- Generated-format SQL, then hand-edited; no drizzle snapshot was generated.
-- PUBLIC/spa_platform/spa_relay get nothing.
-- Rollback (one transaction, as spa_migrator):
-- BEGIN;
-- CREATE OR REPLACE FUNCTION tenant_partitioned_tables() RETURNS regclass[] LANGUAGE sql STABLE
-- SET search_path TO pg_catalog, pg_temp AS 'SELECT ARRAY[''public.channel_events_raw''::regclass]';
-- REVOKE ALL ON FUNCTION tenant_partitioned_tables() FROM PUBLIC;
-- DROP TABLE message_keys; DROP TABLE messages;
-- COMMIT;
--> statement-breakpoint
CREATE TABLE "messages" (
 "id" uuid NOT NULL,
 "tenant_id" uuid NOT NULL,
 "sent_at" timestamp with time zone NOT NULL,
 "conversation_id" uuid NOT NULL,
 "channel_account_id" uuid NOT NULL,
 "direction" text NOT NULL,
 "origin" text NOT NULL,
 "msg_type" text NOT NULL,
 "content_kind" text NOT NULL,
 "text" text,
 "quote_msg_id" text,
 "sender_uid" text,
 "sender_name" text,
 "zalo_msg_id" text,
 "cli_msg_id" text,
 "external_message_id" uuid,
 "send_status" text,
 "send_error" text,
 "send_attempts" smallint DEFAULT 0 NOT NULL,
 "sent_by_user_id" uuid,
 "provider_ts" timestamp with time zone,
 "received_at" timestamp with time zone NOT NULL,
 "recalled_at" timestamp with time zone,
 "merged_into_id" uuid,
 "created_at" timestamp with time zone DEFAULT now() NOT NULL,
 "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
 CONSTRAINT "messages_pkey" PRIMARY KEY("tenant_id","id","sent_at"),
 CONSTRAINT "messages_direction" CHECK (direction IN ('inbound', 'outbound')),
 CONSTRAINT "messages_origin" CHECK (origin IN ('customer', 'other_device', 'staff', 'campaign')),
 CONSTRAINT "messages_content_kind" CHECK (content_kind IN ('text', 'sticker', 'photo', 'video', 'file', 'voice', 'unsupported')),
 CONSTRAINT "messages_send_status" CHECK (send_status IN ('queued', 'sent', 'failed', 'unknown')),
 CONSTRAINT "messages_send_error" CHECK (send_error IN ('not_connected', 'rate_limited', 'blocked', 'invalid_recipient', 'temporary', 'unknown', 'quote_unsupported', 'invalid_command', 'channel_removed')),
 CONSTRAINT "messages_direction_matches_origin" CHECK ((direction = 'inbound') = (origin = 'customer')),
 CONSTRAINT "messages_msg_type_length" CHECK (char_length(msg_type) BETWEEN 1 AND 2000),
 CONSTRAINT "messages_text_length" CHECK (char_length(text) <= 20000),
 CONSTRAINT "messages_send_text_length" CHECK (origin NOT IN ('staff', 'campaign') OR char_length(text) <= 4000),
 CONSTRAINT "messages_quote_msg_id_length" CHECK (char_length(quote_msg_id) BETWEEN 1 AND 128),
 CONSTRAINT "messages_sender_uid_length" CHECK (char_length(sender_uid) BETWEEN 1 AND 128),
 CONSTRAINT "messages_zalo_msg_id_length" CHECK (char_length(zalo_msg_id) BETWEEN 1 AND 128),
 CONSTRAINT "messages_cli_msg_id_length" CHECK (char_length(cli_msg_id) BETWEEN 1 AND 128),
 CONSTRAINT "messages_sender_name_length" CHECK (char_length(sender_name) BETWEEN 1 AND 2000),
 CONSTRAINT "messages_provider_has_zalo_id" CHECK (origin NOT IN ('customer', 'other_device') OR zalo_msg_id IS NOT NULL),
 CONSTRAINT "messages_external_id_matches_origin" CHECK ((origin IN ('staff', 'campaign')) = (external_message_id IS NOT NULL)),
 CONSTRAINT "messages_send_status_matches_external" CHECK ((external_message_id IS NULL) = (send_status IS NULL)),
 CONSTRAINT "messages_send_error_outbound" CHECK (send_error IS NULL OR external_message_id IS NOT NULL),
 CONSTRAINT "messages_send_attempts" CHECK (send_attempts >= 0),
 CONSTRAINT "messages_staff_has_user" CHECK ((origin = 'staff') = (sent_by_user_id IS NOT NULL)),
 CONSTRAINT "messages_merge_other_device" CHECK (merged_into_id IS NULL OR (origin = 'other_device' AND merged_into_id <> id)),
 CONSTRAINT "messages_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE no action ON UPDATE no action,
 CONSTRAINT "messages_channel_account_fk" FOREIGN KEY ("tenant_id","channel_account_id") REFERENCES "public"."channel_accounts"("tenant_id","id") ON DELETE no action ON UPDATE no action,
 CONSTRAINT "messages_sent_by_user_fk" FOREIGN KEY ("tenant_id","sent_by_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action
) PARTITION BY RANGE ("sent_at");
--> statement-breakpoint
CREATE TABLE "message_keys" (
 "id" uuid NOT NULL,
 "tenant_id" uuid NOT NULL,
 "channel_account_id" uuid NOT NULL,
 "kind" text NOT NULL,
 "conversation_id" uuid,
 "key" text NOT NULL,
 "message_id" uuid,
 "message_sent_at" timestamp with time zone,
 "pending_recall_at" timestamp with time zone,
 "created_at" timestamp with time zone DEFAULT now() NOT NULL,
 "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
 CONSTRAINT "message_keys_pkey" PRIMARY KEY("id"),
 CONSTRAINT "message_keys_key" UNIQUE NULLS NOT DISTINCT("tenant_id","channel_account_id","kind","conversation_id","key"),
 CONSTRAINT "message_keys_kind" CHECK (kind IN ('zalo_msg_id', 'external_message_id', 'cli_msg_id')),
 CONSTRAINT "message_keys_conversation_for_cli" CHECK ((kind = 'cli_msg_id') = (conversation_id IS NOT NULL)),
 CONSTRAINT "message_keys_key_length" CHECK (char_length(key) BETWEEN 1 AND 128),
 CONSTRAINT "message_keys_external_id_uuid" CHECK (kind <> 'external_message_id' OR key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
 CONSTRAINT "message_keys_target_pair" CHECK ((message_id IS NULL) = (message_sent_at IS NULL)),
 CONSTRAINT "message_keys_target_or_recall" CHECK (message_id IS NOT NULL OR pending_recall_at IS NOT NULL),
 CONSTRAINT "message_keys_channel_account_fk" FOREIGN KEY ("tenant_id","channel_account_id") REFERENCES "public"."channel_accounts"("tenant_id","id") ON DELETE no action ON UPDATE no action,
 CONSTRAINT "message_keys_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE no action ON UPDATE no action,
 CONSTRAINT "message_keys_message_fk" FOREIGN KEY ("tenant_id","message_id","message_sent_at") REFERENCES "public"."messages"("tenant_id","id","sent_at") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "message_keys" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX "messages_conversation_recent_idx" ON "messages" USING btree ("tenant_id","conversation_id","sent_at" DESC,"id" DESC) WHERE "messages"."merged_into_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "messages_queued_idx" ON "messages" USING btree ("tenant_id","conversation_id","sent_at") WHERE "messages"."send_status" = 'queued';
--> statement-breakpoint
CREATE INDEX "message_keys_message_idx" ON "message_keys" USING btree ("tenant_id","message_id");
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "messages" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "message_keys" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
-- ===== Hand-written below.
--> statement-breakpoint
ALTER TABLE "messages" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "messages" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "messages" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("cli_msg_id","merged_into_id","provider_ts","recalled_at","send_attempts","send_error","send_status","updated_at","zalo_msg_id") ON TABLE "messages" TO spa_app;
--> statement-breakpoint
ALTER TABLE "message_keys" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "message_keys" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "message_keys" TO spa_app;
--> statement-breakpoint
GRANT UPDATE ("message_id","message_sent_at","pending_recall_at","updated_at") ON TABLE "message_keys" TO spa_app;
--> statement-breakpoint
CREATE TRIGGER "recalled_final" BEFORE UPDATE OF "recalled_at" ON "public"."messages"
 FOR EACH ROW EXECUTE FUNCTION "public"."keep_once_set"('recalled_at');
--> statement-breakpoint
CREATE TRIGGER "merged_final" BEFORE UPDATE OF "merged_into_id" ON "public"."messages"
 FOR EACH ROW EXECUTE FUNCTION "public"."keep_once_set"('merged_into_id');
--> statement-breakpoint
CREATE TRIGGER "pending_recall_final" BEFORE UPDATE OF "pending_recall_at" ON "public"."message_keys"
 FOR EACH ROW EXECUTE FUNCTION "public"."keep_once_set"('pending_recall_at');
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."messages"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE TRIGGER "no_truncate" BEFORE TRUNCATE ON "public"."message_keys"
 FOR EACH STATEMENT EXECUTE FUNCTION "public"."refuse_truncate"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "tenant_partitioned_tables"() RETURNS regclass[] LANGUAGE sql STABLE
 SET search_path TO pg_catalog, pg_temp AS $$
 SELECT ARRAY['public.channel_events_raw'::regclass, 'public.messages'::regclass]
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "tenant_partitioned_tables"() FROM PUBLIC;
--> statement-breakpoint
SELECT "tenant_partitions_ensure"('public.messages');
